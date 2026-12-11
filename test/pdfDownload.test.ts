import { strict as assert } from "assert";
import { request } from "http";
import { mkdir, mkdtemp, rm, writeFile } from "fs/promises";
import { AddressInfo } from "net";
import { tmpdir } from "os";
import { join } from "path";
import { PDFDocument } from "pdf-lib";
import { Job, jobs } from "../server/jobs";
import { server } from "../server/index";
import { MAX_PAGES } from "../server/build";

/**
 * Guards the saved-PDF download fallback: an old job folder must still serve
 * its PDF when the job is not in memory, a running build must not serve its
 * page PDFs, and a missing job must give 404.
 * Run with `npm test`.
 */

const NOT_AVAILABLE =
  "This PDF is no longer available. Build the manual again.";

interface Response {
  status: number;
  type: string;
  body: Buffer;
}

async function samplePdf(): Promise<Buffer> {
  const doc = await PDFDocument.create();
  doc.addPage();
  return Buffer.from(await doc.save());
}

async function main() {
  const projectDir = process.cwd();
  const root = await mkdtemp(join(tmpdir(), "jobs-download-"));
  // The jobs folder is read from the working folder, so keep the test's
  // folders out of the real .jobs.
  process.chdir(root);

  const listening = new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  await listening;
  const port = (server.address() as AddressInfo).port;

  function get(path: string): Promise<Response> {
    return new Promise((resolve, reject) => {
      const req = request(
        { host: "127.0.0.1", port, path, method: "GET" },
        (res) => {
          const chunks: Buffer[] = [];
          res.on("data", (chunk: Buffer) => chunks.push(chunk));
          res.on("end", () =>
            resolve({
              status: res.statusCode || 0,
              type: String(res.headers["content-type"] || ""),
              body: Buffer.concat(chunks),
            })
          );
        }
      );
      req.on("error", reject);
      req.end();
    });
  }

  try {
    const manual = await samplePdf();
    const jobsDir = join(root, ".jobs");

    /* --------------------- status reports the page cap ------------------- */

    const status = await get("/api/status");
    assert.equal(status.status, 200, "the status route did not answer");
    assert.equal(
      JSON.parse(status.body.toString("utf8")).maxPages,
      MAX_PAGES,
      "the status page limit does not match the build"
    );

    /* ------------------- old job folder, not in memory ------------------- */

    const oldId = "11111111-1111-4111-8111-111111111111";
    const oldDir = join(jobsDir, oldId);
    const oldFile = join(oldDir, "manual.pdf");
    await mkdir(oldDir, { recursive: true });
    await writeFile(oldFile, manual);
    await writeFile(
      join(oldDir, "job.json"),
      JSON.stringify({
        id: oldId,
        state: "done",
        stage: "done",
        message: "Your PDF is ready.",
        done: 1,
        total: 1,
        logs: [],
        result: {
          filename: "manual.pdf",
          bytes: manual.length,
          pages: 1,
          downloadUrl: `/api/jobs/${oldId}/download`,
          durationMs: 10,
          failedPages: 0,
        },
        error: null,
        filePath: oldFile,
        savedAt: Date.now(),
      })
    );

    assert.equal(jobs.has(oldId), false, "the old job should not be in memory");

    const old = await get(`/api/jobs/${oldId}/download`);
    assert.equal(
      old.status,
      200,
      "an old job folder did not serve its saved PDF"
    );
    assert.match(
      old.type,
      /^application\/pdf/,
      "the old job download is not a PDF"
    );
    assert.ok(
      old.body.equals(manual),
      "the old job download has the wrong bytes"
    );

    // The folder can lose its job.json and keep the PDF; the link must work.
    const pdfOnlyId = "33333333-3333-4333-8333-333333333333";
    await mkdir(join(jobsDir, pdfOnlyId), { recursive: true });
    await writeFile(join(jobsDir, pdfOnlyId, "manual.pdf"), manual);
    assert.equal(jobs.has(pdfOnlyId), false, "the PDF-only job is in memory");

    const pdfOnly = await get(`/api/jobs/${pdfOnlyId}/download`);
    assert.equal(
      pdfOnly.status,
      200,
      "a job folder with only the PDF did not serve it"
    );
    assert.ok(
      pdfOnly.body.equals(manual),
      "the PDF-only folder download has the wrong bytes"
    );

    /* ----------------- running build holds page PDFs -------------------- */

    const runningId = "22222222-2222-4222-8222-222222222222";
    const runningDir = join(jobsDir, runningId);
    await mkdir(runningDir, { recursive: true });
    await writeFile(join(runningDir, "workshop-0001.pdf"), manual);
    const running = new Job(runningId, runningDir);
    running.state = "running";
    jobs.set(runningId, running);

    const during = await get(`/api/jobs/${runningId}/download`);
    assert.equal(
      during.status,
      404,
      "a running build served a page PDF as the manual"
    );
    assert.match(
      during.type,
      /^application\/json/,
      "a running build download is not an error"
    );
    assert.equal(
      JSON.parse(during.body.toString("utf8")).error,
      NOT_AVAILABLE,
      "a running build gave the wrong error"
    );
    jobs.delete(runningId);

    /* --------------------------- missing job ---------------------------- */

    const missingId = "deadbeef-0000-4000-8000-000000000000";
    assert.equal(jobs.has(missingId), false, "the missing job is in memory");

    const missing = await get(`/api/jobs/${missingId}/download`);
    assert.equal(missing.status, 404, "a missing job did not give 404");
    assert.equal(
      JSON.parse(missing.body.toString("utf8")).error,
      NOT_AVAILABLE,
      "a missing job gave the wrong error"
    );

    console.log(
      "PDF DOWNLOAD FALLBACK OK (status cap 8000, old folder 200, PDF only 200, running build 404, missing job 404)"
    );
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    process.chdir(projectDir);
    await rm(root, { recursive: true, force: true });
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
