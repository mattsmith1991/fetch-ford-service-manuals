import { EventEmitter } from "events";
import { randomUUID } from "crypto";
import { mkdir } from "fs/promises";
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

const MAX_LOGS = 500;
const MAX_JOBS = 25;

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
  }

  progress(stage: string, done: number, total: number, message: string): void {
    this.stage = stage;
    this.done = Number.isFinite(done) ? Math.max(0, done) : 0;
    this.total = Number.isFinite(total) ? Math.max(0, total) : 0;
    if (message) this.message = message;
    this.events.emit("progress", this.snapshot());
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
    this.events.emit("progress", this.snapshot());
    this.events.emit("done", this.snapshot());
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

export function startJob(
  job: Job,
  task: (job: Job) => Promise<BuildOutput>
): void {
  job.state = "queued";
  job.stage = "queued";
  job.message = "Waiting to start...";
  job.events.emit("progress", job.snapshot());

  void enqueue(async () => {
    job.state = "running";
    job.stage = "starting";
    job.message = "Starting...";
    job.events.emit("progress", job.snapshot());
    try {
      const output = await task(job);
      job.complete(output);
    } catch (error) {
      job.fail(error);
    }
  });
}
