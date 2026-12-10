import { EventEmitter } from "events";
import { randomUUID } from "crypto";
import { existsSync } from "fs";
import { mkdir, readFile, readdir, rename, writeFile } from "fs/promises";
import { join } from "path";

export type JobState = "queued" | "running" | "done" | "error";
export type LogLevel = "info" | "warn" | "error";

export interface JobLog {
  at: number;
  level: LogLevel;
  message: string;
}

export interface JobResult {
  filename: string;
  bytes: number;
  pages: number;
  downloadUrl: string;
  durationMs: number;
  failedPages: number;
}

export interface JobSnapshot {
  id: string;
  state: JobState;
  stage: string;
  message: string;
  done: number;
  total: number;
  logs: JobLog[];
  result: JobResult | null;
  error: string | null;
}

export interface BuildOutput {
  filename: string;
  bytes: number;
  pages: number;
  filePath: string;
  durationMs: number;
  failedPages: number;
}

/** A job snapshot on disk, so a restart does not lose the job list. */
interface StoredJob extends JobSnapshot {
  filePath: string | null;
  savedAt: number;
}

const MAX_LOGS = 500;
const MAX_JOBS = 25;
const SAVE_INTERVAL_MS = 800;
const JOB_FILE = "job.json";
const JOB_ID = /^[A-Za-z0-9-]{8,}$/;

function text(value: unknown, fallback: string): string {
  return typeof value === "string" ? value : fallback;
}

function count(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value)
    ? Math.max(0, value)
    : 0;
}

function isState(value: unknown): value is JobState {
  return (
    value === "queued" ||
    value === "running" ||
    value === "done" ||
    value === "error"
  );
}

function isLog(value: unknown): value is JobLog {
  const entry = value as JobLog | null;
  return (
    !!entry &&
    typeof entry === "object" &&
    (entry.level === "info" ||
      entry.level === "warn" ||
      entry.level === "error") &&
    typeof entry.message === "string"
  );
}

export class Job {
  readonly id: string;
  readonly dir: string;
  readonly events = new EventEmitter();
  state: JobState = "queued";
  stage = "queued";
  message = "Waiting to start...";
  done = 0;
  total = 0;
  logs: JobLog[] = [];
  result: JobResult | null = null;
  error: string | null = null;
  filePath: string | null = null;

  private saveTimer: ReturnType<typeof setTimeout> | null = null;
  private writeChain: Promise<void> = Promise.resolve();

  constructor(id: string, dir: string) {
    this.id = id;
    this.dir = dir;
    this.events.setMaxListeners(64);
  }

  snapshot(): JobSnapshot {
    return {
      id: this.id,
      state: this.state,
      stage: this.stage,
      message: this.message,
      done: this.done,
      total: this.total,
      logs: this.logs,
      result: this.result,
      error: this.error,
    };
  }

  log(level: LogLevel, message: string): void {
    const entry: JobLog = {
      at: Date.now(),
      level,
      message: String(message).slice(0, 2000),
    };
    this.logs.push(entry);
    if (this.logs.length > MAX_LOGS) {
      this.logs.splice(0, this.logs.length - MAX_LOGS);
    }
    this.events.emit("log", entry);
    this.persist();
  }

  progress(stage: string, done: number, total: number, message: string): void {
    this.stage = stage;
    this.done = Number.isFinite(done) ? Math.max(0, done) : 0;
    this.total = Number.isFinite(total) ? Math.max(0, total) : 0;
    if (message) this.message = message;
    this.events.emit("progress", this.snapshot());
    this.persist();
  }

  complete(output: BuildOutput): void {
    this.state = "done";
    this.stage = "done";
    this.message = "Your PDF is ready.";
    this.error = null;
    this.filePath = output.filePath;
    this.result = {
      filename: output.filename,
      bytes: output.bytes,
      pages: output.pages,
      downloadUrl: `/api/jobs/${this.id}/download`,
      durationMs: output.durationMs,
      failedPages: output.failedPages,
    };
    this.flush();
    this.events.emit("progress", this.snapshot());
    this.events.emit("done", this.snapshot());
  }

  fail(error: unknown): void {
    this.state = "error";
    this.stage = "error";
    this.message = "The build stopped with an error.";
    this.error =
      error instanceof Error ? error.message : String(error || "Unknown error");
    this.log("error", this.error);
    this.flush();
    this.events.emit("progress", this.snapshot());
    this.events.emit("done", this.snapshot());
  }

  /** Write the job state soon, without waiting for the disk. */
  persist(): void {
    if (this.saveTimer) return;
    this.saveTimer = setTimeout(() => {
      this.saveTimer = null;
      this.queueSave();
    }, SAVE_INTERVAL_MS);
    if (typeof this.saveTimer.unref === "function") this.saveTimer.unref();
  }

  /** Write the job state now. Used when a build finishes or fails. */
  flush(): void {
    if (this.saveTimer) {
      clearTimeout(this.saveTimer);
      this.saveTimer = null;
    }
    this.queueSave();
  }

  private queueSave(): void {
    const body: StoredJob = {
      ...this.snapshot(),
      filePath: this.filePath,
      savedAt: Date.now(),
    };
    const payload = JSON.stringify(body);
    // One write at a time, and swap the file in one step so a crash cannot
    // leave a half-written snapshot.
    this.writeChain = this.writeChain
      .then(async () => {
        const temp = join(this.dir, `${JOB_FILE}.tmp`);
        await writeFile(temp, payload);
        await rename(temp, join(this.dir, JOB_FILE));
      })
      .catch(() => {
        // A lost snapshot must not stop the build.
      });
  }
}

export const jobs = new Map<string, Job>();

let chain: Promise<unknown> = Promise.resolve();

function enqueue<T>(task: () => Promise<T>): Promise<T> {
  const run = chain.then(task, task);
  chain = run.then(
    () => undefined,
    () => undefined
  );
  return run;
}

function pruneJobs(): void {
  if (jobs.size <= MAX_JOBS) return;
  const finished = Array.from(jobs.values()).filter(
    (job) => job.state === "done" || job.state === "error"
  );
  while (jobs.size > MAX_JOBS && finished.length) {
    const oldest = finished.shift();
    if (oldest) jobs.delete(oldest.id);
  }
}

export async function createJob(): Promise<Job> {
  pruneJobs();
  const id = randomUUID();
  const dir = join(process.cwd(), ".jobs", id);
  await mkdir(dir, { recursive: true });
  const job = new Job(id, dir);
  jobs.set(id, job);
  return job;
}

function restoreOne(dir: string, id: string, data: StoredJob): Job {
  const job = new Job(id, dir);
  job.stage = text(data.stage, "queued");
  job.message = text(data.message, "");
  job.done = count(data.done);
  job.total = count(data.total);
  job.logs = Array.isArray(data.logs)
    ? data.logs.filter(isLog).slice(-MAX_LOGS)
    : [];
  job.error = typeof data.error === "string" ? data.error : null;
  job.filePath = typeof data.filePath === "string" ? data.filePath : null;
  job.result =
    data.result && typeof data.result === "object" ? data.result : null;

  const storedState = isState(data.state) ? data.state : "error";
  const fileThere = !!job.filePath && existsSync(job.filePath);

  if (storedState === "done" && job.result && fileThere) {
    job.state = "done";
    job.stage = "done";
    if (!job.message) job.message = "Your PDF is ready.";
    return job;
  }

  job.state = "error";
  job.stage = "error";
  job.result = null;

  if (storedState === "done") {
    job.error =
      "The PDF from this build is missing from disk. Build the manual again.";
  } else if (storedState === "error") {
    job.error = job.error || "The build stopped with an error.";
  } else {
    // The build ran in the old process, so it cannot continue.
    job.message = "The build stopped when the server restarted.";
    job.error =
      "The server restarted while this build was running, so it stopped. Start the build again; the pages already downloaded are in the job folder.";
    job.logs.push({ at: Date.now(), level: "error", message: job.error });
    job.logs = job.logs.slice(-MAX_LOGS);
  }

  return job;
}

/**
 * Read the saved jobs back into memory at startup. A build that was running
 * in the old process becomes an error, but its log and result stay visible.
 */
export async function restoreJobs(): Promise<void> {
  const root = join(process.cwd(), ".jobs");
  let entries;
  try {
    entries = await readdir(root, { withFileTypes: true });
  } catch {
    return;
  }

  const restored: { at: number; job: Job }[] = [];
  for (const entry of entries) {
    if (!entry.isDirectory() || !JOB_ID.test(entry.name)) continue;
    const dir = join(root, entry.name);
    let data: StoredJob;
    try {
      data = JSON.parse(await readFile(join(dir, JOB_FILE), "utf8"));
    } catch {
      continue;
    }
    if (!data || data.id !== entry.name) continue;
    restored.push({
      at: count(data.savedAt),
      job: restoreOne(dir, entry.name, data),
    });
  }

  restored.sort((a, b) => a.at - b.at);
  for (const item of restored.slice(-MAX_JOBS)) {
    jobs.set(item.job.id, item.job);
    item.job.flush();
  }
}

/**
 * Read one saved job back from its folder. Used by the API when a build has
 * left memory, so an old download link still works.
 */
export async function loadStoredJob(id: string): Promise<Job | null> {
  if (!JOB_ID.test(id)) return null;
  const cached = jobs.get(id);
  if (cached) return cached;

  const dir = join(process.cwd(), ".jobs", id);
  let data: StoredJob;
  try {
    data = JSON.parse(await readFile(join(dir, JOB_FILE), "utf8"));
  } catch {
    return null;
  }
  if (!data || data.id !== id) return null;

  pruneJobs();
  const job = restoreOne(dir, id, data);
  jobs.set(id, job);
  return job;
}

/** The PDF a job left in its folder, even when its snapshot is gone. */
export async function storedPdf(
  id: string
): Promise<{ filePath: string; filename: string } | null> {
  if (!JOB_ID.test(id)) return null;

  const dir = join(process.cwd(), ".jobs", id);
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return null;
  }

  const pdfs = entries
    .filter((entry) => entry.isFile() && /\.pdf$/i.test(entry.name))
    .map((entry) => entry.name)
    .sort();
  if (!pdfs.length) return null;

  const filename = pdfs.includes("manual.pdf") ? "manual.pdf" : pdfs[0];
  return { filePath: join(dir, filename), filename };
}

export function startJob(
  job: Job,
  task: (job: Job) => Promise<BuildOutput>
): void {
  job.state = "queued";
  job.stage = "queued";
  job.message = "Waiting to start...";
  job.flush();
  job.events.emit("progress", job.snapshot());

  void enqueue(async () => {
    job.state = "running";
    job.stage = "starting";
    job.message = "Starting...";
    job.flush();
    job.events.emit("progress", job.snapshot());
    try {
      const output = await task(job);
      job.complete(output);
    } catch (error) {
      job.fail(error);
    }
  });
}
