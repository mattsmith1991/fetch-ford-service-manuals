import {
  AxiosAdapter,
  AxiosInstance,
  AxiosResponse,
  InternalAxiosRequestConfig,
} from "axios";
import { existsSync, readdirSync, readFileSync } from "fs";
import { mkdir, writeFile } from "fs/promises";
import { join, resolve } from "path";
import { Readable } from "stream";

/**
 * Record and replay for the PTS downloader.
 *
 * A build with PTS_RECORD_DIR set writes every downloader response to a new
 * folder under that path. A later run can load one build folder as the axios
 * adapter, so the live code path runs without PTS or a subscription.
 *
 * Only the HTTP calls made by src/client are recorded. The browser page is
 * replaced by a test double during replay, so page HTML and SVG rendering
 * are not checked.
 */

export interface RecordedExchange {
  method: string;
  url: string;
  status: number;
  contentType: string;
  bodyFile: string;
  requestBody: string;
  recordedAt: number;
}

export interface RecordingMeta {
  title: string;
  workshop: boolean;
  wiring: boolean;
  testConnection: boolean;
  params: unknown;
  createdAt: string;
}

export interface Recording {
  dir: string;
  byKey: Map<string, RecordedExchange[]>;
  total: number;
}

const ENTRY_DIR = "entries";
const META_FILE = "meta.json";
const MAX_KEY_BODY = 4096;

let sequence = 0;

/** A path from the environment is relative to the folder the app runs in. */
export function resolveRecordingDir(dir: string): string {
  return resolve(process.cwd(), dir);
}

export function recordingDirFromEnv(): string | null {
  const value = process.env.PTS_RECORD_DIR;
  return value ? resolveRecordingDir(value) : null;
}

let activeRecordingDir: string | null = null;

/** Make a new folder for one build under the base recording folder. */
export async function createRecordingFolder(baseDir: string): Promise<string> {
  const base = resolveRecordingDir(baseDir);
  await mkdir(base, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");

  for (let suffix = 0; ; suffix++) {
    const dir = join(base, suffix ? `${stamp}-${suffix}` : stamp);
    try {
      await mkdir(dir);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") continue;
      throw error;
    }
    await mkdir(join(dir, ENTRY_DIR), { recursive: true });
    return dir;
  }
}

/** Send the responses of the current build to this folder, or to none. */
export function setRecordingFolder(dir: string | null): void {
  activeRecordingDir = dir;
}

/**
 * The replay key ignores query order and empty values, so a recorded URL
 * still matches when the app builds it in a different order.
 */
function normalizedUrl(value: string): string {
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    return value;
  }

  const pairs = Array.from(parsed.searchParams.entries())
    .filter(([, item]) => item !== "")
    .sort(([a], [b]) => a.localeCompare(b));

  parsed.search = "";
  for (const [key, item] of pairs) parsed.searchParams.append(key, item);
  return parsed.toString();
}

/**
 * A response is identified by its method, URL and request body. Many PTS
 * workshop pages use one URL, and only the form body tells them apart. The
 * body is cut to the same limit a recording keeps, so both sides match.
 */
export function exchangeKey(
  method: string,
  url: string,
  requestBody?: string
): string {
  const key = `${(method || "get").toUpperCase()} ${normalizedUrl(url)}`;
  const body = (requestBody || "").slice(0, MAX_KEY_BODY);
  return body ? `${key} ${body}` : key;
}

/** The request body as text, before it becomes part of a replay key. */
export function requestBodyText(data: unknown): string {
  if (typeof data === "string") return data;
  if (Buffer.isBuffer(data)) return data.toString("utf8");
  if (data instanceof URLSearchParams) return data.toString();
  if (data === undefined || data === null) return "";
  try {
    return JSON.stringify(data);
  } catch {
    return "";
  }
}

/** The full URL axios will call, including its params. */
function requestUrl(config: InternalAxiosRequestConfig): string {
  const base = config.baseURL || "https://pts.invalid";
  const url = new URL(config.url || "", base);
  const params = config.params as Record<string, unknown> | undefined;

  if (params && typeof params === "object") {
    for (const [key, value] of Object.entries(params)) {
      if (value === undefined || value === null) continue;
      if (Array.isArray(value)) {
        for (const item of value) url.searchParams.append(key, String(item));
      } else {
        url.searchParams.set(key, String(value));
      }
    }
  }

  return url.toString();
}

export interface ExchangeInput {
  method: string;
  url: string;
  status: number;
  contentType: string;
  body: Buffer | string;
  requestBody?: string;
}

/** Write one response in the same format the recorder uses (also used by tests). */
export async function appendExchange(
  dir: string,
  exchange: ExchangeInput
): Promise<string> {
  const entryDir = join(resolveRecordingDir(dir), ENTRY_DIR);
  await mkdir(entryDir, { recursive: true });

  const seq = `${String(Date.now()).padStart(14, "0")}-${String(
    sequence++
  ).padStart(5, "0")}`;
  const bodyFile = `${seq}.body`;
  const body = Buffer.isBuffer(exchange.body)
    ? exchange.body
    : Buffer.from(exchange.body);

  await writeFile(join(entryDir, bodyFile), body);

  const entry: RecordedExchange = {
    method: (exchange.method || "get").toUpperCase(),
    url: exchange.url,
    status: exchange.status,
    contentType: exchange.contentType,
    bodyFile,
    requestBody: (exchange.requestBody || "").slice(0, 4096),
    recordedAt: Date.now(),
  };
  await writeFile(
    join(entryDir, `${seq}.json`),
    JSON.stringify(entry, null, 2)
  );
  return bodyFile;
}

export function loadRecording(dir: string): Recording {
  const entryDir = join(resolveRecordingDir(dir), ENTRY_DIR);
  const byKey = new Map<string, RecordedExchange[]>();
  let names: string[] = [];

  try {
    names = readdirSync(entryDir)
      .filter((name) => name.endsWith(".json"))
      .sort();
  } catch {
    names = [];
  }

  for (const name of names) {
    try {
      const entry = JSON.parse(
        readFileSync(join(entryDir, name), "utf8")
      ) as RecordedExchange;
      if (!entry || !entry.bodyFile) continue;
      const key = exchangeKey(entry.method, entry.url, entry.requestBody);
      const list = byKey.get(key) || [];
      list.push(entry);
      byKey.set(key, list);
    } catch {
      // One broken entry must not stop the rest of the recording.
    }
  }

  return { dir: resolveRecordingDir(dir), byKey, total: names.length };
}

/**
 * Serve each response once, in the recorded order. The body identifies the
 * response; the sequence only orders requests that share one key.
 */
export function createReplayAdapter(recording: Recording): AxiosAdapter {
  const cursors = new Map<string, number>();

  const adapter = async (
    config: InternalAxiosRequestConfig
  ): Promise<AxiosResponse> => {
    const url = requestUrl(config);
    const key = exchangeKey(
      config.method || "get",
      url,
      requestBodyText(config.data)
    );
    const list = recording.byKey.get(key) || [];
    const index = cursors.get(key) || 0;

    if (index >= list.length) {
      throw new Error(
        `No recorded PTS response for ${key}. Record a build with PTS_RECORD_DIR, then use that folder.`
      );
    }

    cursors.set(key, index + 1);
    const entry = list[index];
    const body = readFileSync(join(recording.dir, ENTRY_DIR, entry.bodyFile));
    const headers: Record<string, string> = {};
    if (entry.contentType) headers["content-type"] = entry.contentType;

    return {
      data:
        config.responseType === "stream"
          ? Readable.from(body)
          : body.toString("utf8"),
      status: entry.status || 200,
      statusText: "OK",
      headers,
      config,
      request: { path: url },
    };
  };

  return adapter as AxiosAdapter;
}

export function installReplay(client: AxiosInstance, dir: string): Recording {
  const recording = loadRecording(dir);
  client.defaults.adapter = createReplayAdapter(recording);
  return recording;
}

export function installRecorder(client: AxiosInstance, dir: string): void {
  const baseDir = resolveRecordingDir(dir);
  // A caller that never starts a build folder (the CLI) still gets one.
  let fallback: Promise<string> | null = null;

  client.interceptors.response.use(async (response) => {
    try {
      let folder = activeRecordingDir;
      if (!folder) {
        fallback ??= createRecordingFolder(baseDir);
        folder = await fallback;
      }
      await saveResponse(folder, response);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.warn(`Could not write the PTS recording: ${message}`);
    }
    return response;
  });
}

async function saveResponse(
  dir: string,
  response: AxiosResponse
): Promise<void> {
  const config = response.config as InternalAxiosRequestConfig;
  let body: Buffer;

  if (config.responseType === "stream") {
    body = await readAll(response.data);
    // The downloader still needs a stream after the recording reads it.
    response.data = Readable.from(body);
  } else if (Buffer.isBuffer(response.data)) {
    body = response.data;
  } else if (typeof response.data === "string") {
    body = Buffer.from(response.data);
  } else {
    body = Buffer.from(JSON.stringify(response.data ?? null));
  }

  await appendExchange(dir, {
    method: config.method || "get",
    url: requestUrl(config),
    status: response.status,
    contentType: String((response.headers as any)?.["content-type"] || ""),
    body,
    requestBody: requestBodyText(config.data),
  });
}

async function readAll(stream: any): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks);
}

/** Save what a real build used, so a replay can use the same parameters. */
export async function writeRecordingMeta(
  dir: string,
  meta: RecordingMeta
): Promise<void> {
  const recordingDir = resolveRecordingDir(dir);
  await mkdir(recordingDir, { recursive: true });
  await writeFile(join(recordingDir, META_FILE), JSON.stringify(meta, null, 2));
}

export function readRecordingMeta(dir: string): RecordingMeta | null {
  const file = join(resolveRecordingDir(dir), META_FILE);
  if (!existsSync(file)) return null;
  try {
    return JSON.parse(readFileSync(file, "utf8")) as RecordingMeta;
  } catch {
    return null;
  }
}
