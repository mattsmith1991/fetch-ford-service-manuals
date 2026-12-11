import { createServer, IncomingMessage, ServerResponse } from "http";
import { createReadStream, existsSync } from "fs";
import { readFile, stat } from "fs/promises";
import { join } from "path";

import {
  Job,
  JobLog,
  JobSnapshot,
  createJob,
  jobs,
  loadStoredJob,
  restoreJobs,
  startJob,
  storedPdf,
} from "./jobs";
import {
  MAX_PAGES,
  chromiumStatus,
  runBuild,
  runDemo,
  testPtsConnection,
} from "./build";
import { runFreeManual } from "./freeManual";
import { parseRequestText, sanitizeParams, validateJob } from "./parseRequest";

const PORT = parseInt(process.env.PORT || "3000", 10);
const HOST = process.env.HOST || "0.0.0.0";
const APP_DIR = join(process.cwd(), "app");

const STATIC_FILES: { [path: string]: string } = {
  "/": "index.html",
  "/index.html": "index.html",
  "/styles.css": "styles.css",
  "/app.js": "app.js",
};

const CONTENT_TYPES: { [extension: string]: string } = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".svg": "image/svg+xml",
};

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(payload),
    "Cache-Control": "no-store",
  });
  res.end(payload);
}

async function readJson(req: IncomingMessage): Promise<any> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;

    req.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > 2 * 1024 * 1024) {
        reject(new Error("Request body is too large."));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });

    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf-8").trim();
      if (!raw) {
        resolve({});
        return;
      }
      try {
        resolve(JSON.parse(raw));
      } catch {
        reject(new Error("Request body is not valid JSON."));
      }
    });

    req.on("error", reject);
  });
}

async function serveStatic(
  path: string,
  res: ServerResponse
): Promise<boolean> {
  const fileName = STATIC_FILES[path];
  if (!fileName) return false;

  try {
    const body = await readFile(join(APP_DIR, fileName));
    const extension = fileName.slice(fileName.lastIndexOf("."));
    res.writeHead(200, {
      "Content-Type": CONTENT_TYPES[extension] || "application/octet-stream",
      "Content-Length": body.length,
      // Always revalidate so an update to the app files shows up on reload.
      "Cache-Control": fileName === "index.html" ? "no-store" : "no-cache",
    });
    res.end(body);
    return true;
  } catch {
    sendJson(res, 404, {
      error: `The app file ${fileName} is missing. Reinstall the app files and restart.`,
    });
    return true;
  }
}

function streamJobEvents(
  req: IncomingMessage,
  res: ServerResponse,
  job: Job
): void {
  res.writeHead(200, {
    "Content-Type": "text/event-stream; charset=utf-8",
    "Cache-Control": "no-cache, no-transform",
    Connection: "keep-alive",
    "X-Accel-Buffering": "no",
  });

  const write = (event: string, data: unknown): void => {
    if (res.writableEnded) return;
    res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  };

  const onProgress = (snapshot: JobSnapshot): void =>
    write("progress", snapshot);
  const onLog = (log: JobLog): void => write("log", log);
  const onDone = (snapshot: JobSnapshot): void => {
    write("done", snapshot);
    cleanup();
    res.end();
  };

  const heartbeat = setInterval(() => {
    if (!res.writableEnded) res.write(": ping\n\n");
  }, 15000);

  function cleanup(): void {
    clearInterval(heartbeat);
    job.events.off("progress", onProgress);
    job.events.off("log", onLog);
    job.events.off("done", onDone);
  }

  job.events.on("progress", onProgress);
  job.events.on("log", onLog);
  job.events.on("done", onDone);
  req.on("close", cleanup);

  write("progress", job.snapshot());

  if (job.state === "done" || job.state === "error") {
    write("done", job.snapshot());
    cleanup();
    res.end();
  }
}

async function streamPdf(
  res: ServerResponse,
  filePath: string,
  fileName: string
): Promise<void> {
  const asciiName = fileName.replace(/[^\x20-\x7E]/g, "_").replace(/"/g, "'");

  try {
    const info = await stat(filePath);
    res.writeHead(200, {
      "Content-Type": "application/pdf",
      "Content-Length": info.size,
      "Content-Disposition": `attachment; filename="${asciiName}"; filename*=UTF-8''${encodeURIComponent(
        fileName
      )}`,
      "Cache-Control": "no-store",
    });
    createReadStream(filePath).pipe(res);
  } catch {
    sendJson(res, 404, {
      error: "This PDF is no longer available. Build the manual again.",
    });
  }
}

/** A job in memory, or one read back from its folder when it left memory. */
async function findJob(id: string): Promise<Job | null> {
  return jobs.get(id) || (await loadStoredJob(id));
}

export const server = createServer(async (req, res) => {
  const startedAt = Date.now();
  const url = new URL(
    req.url || "/",
    `http://${req.headers.host || "localhost"}`
  );
  const path = url.pathname;
  const method = req.method || "GET";

  try {
    if (method === "GET" && (await serveStatic(path, res))) {
      return;
    }

    if (method === "GET" && path === "/favicon.ico") {
      res.writeHead(204).end();
      return;
    }

    if (method === "GET" && path === "/api/status") {
      const status = chromiumStatus();
      return sendJson(res, 200, {
        app: "Ford Manual Studio",
        version: "2.0.0",
        playwrightReady: status.ready,
        chromiumHint: status.hint,
        maxPages: MAX_PAGES,
      });
    }

    if (method === "POST" && path === "/api/connection/test") {
      const body = await readJson(req);
      const result = await testPtsConnection(String(body.cookies || ""));
      return sendJson(res, 200, result);
    }

    if (method === "POST" && path === "/api/request/parse") {
      const body = await readJson(req);
      const result = parseRequestText(String(body.text || ""));
      return sendJson(res, 200, result);
    }

    if (method === "POST" && path === "/api/jobs") {
      const body = await readJson(req);
      const freePdfUrl = String(body.freePdfUrl || "")
        .trim()
        .slice(0, 2048);
      if (freePdfUrl) {
        const job = await createJob();
        const title = String(body.options?.title || "").slice(0, 200);
        startJob(job, (current) =>
          runFreeManual(current, current.dir, freePdfUrl, title)
        );
        return sendJson(res, 200, { jobId: job.id });
      }

      const cookies = String(body.cookies || "");
      if (!cookies.trim()) {
        return sendJson(res, 400, {
          error:
            "Paste your PTS cookies in step 1, or build the sample manual instead.",
        });
      }

      const params = sanitizeParams(body.params);
      const options = {
        workshop: body.options?.workshop !== false,
        wiring: body.options?.wiring === true,
        testConnection: body.options?.testConnection !== false,
        title: String(body.options?.title || "").slice(0, 200),
      };

      const problems = validateJob(params, options);
      if (problems.length) {
        return sendJson(res, 400, { error: problems[0], details: problems });
      }

      const job = await createJob();
      startJob(job, (current) =>
        runBuild(current, current.dir, { cookies, params, ...options })
      );
      return sendJson(res, 200, { jobId: job.id });
    }

    if (method === "POST" && path === "/api/demo") {
      const body = await readJson(req).catch(() => ({}));
      const title = String(body.title || "Sample Ford Service Manual").slice(
        0,
        200
      );
      const job = await createJob();
      startJob(job, (current) => runDemo(current, current.dir, title));
      return sendJson(res, 200, { jobId: job.id });
    }

    const jobMatch = path.match(
      /^\/api\/jobs\/([A-Za-z0-9-]+)(\/events|\/download)?$/
    );
    if (jobMatch) {
      const job = await findJob(jobMatch[1]);

      if (jobMatch[2] === "/download" && method === "GET") {
        // The build may be gone from memory, but its PDF can still be on disk.
        if (job && job.result && job.filePath && existsSync(job.filePath)) {
          return streamPdf(res, job.filePath, job.result.filename);
        }
        // A running build also keeps page PDFs in its folder, so look for a
        // finished PDF there only when no live build holds the id.
        if (!job || job.state === "done") {
          const pdf = await storedPdf(jobMatch[1]);
          if (pdf) return streamPdf(res, pdf.filePath, pdf.filename);
        }
        return sendJson(res, 404, {
          error: "This PDF is no longer available. Build the manual again.",
        });
      }

      if (!job) {
        return sendJson(res, 404, {
          error: "Job not found. Start a new build.",
        });
      }

      if (jobMatch[2] === "/events" && method === "GET") {
        return streamJobEvents(req, res, job);
      }

      if (method === "GET") {
        return sendJson(res, 200, job.snapshot());
      }
    }

    sendJson(res, 404, { error: "Not found." });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (!res.headersSent) {
      sendJson(res, 500, { error: message });
    } else {
      res.end();
    }
  } finally {
    if (method !== "GET" || path.startsWith("/api/")) {
      const elapsed = Date.now() - startedAt;
      if (elapsed > 1500) {
        console.log(`[slow] ${method} ${path} took ${elapsed}ms`);
      }
    }
  }
});

// Bring back finished and interrupted jobs from the job folders, so a reload
// or a restart does not lose the build.
export async function start(): Promise<void> {
  await restoreJobs();
  server.listen(PORT, HOST, () => {
    console.log(`Ford Manual Studio is running at http://localhost:${PORT}`);
    const status = chromiumStatus();
    if (!status.ready) {
      console.warn(status.hint);
    }
  });
}

// Importing the server (for a test) must not open the port.
if (require.main === module) {
  void start();
}
