import { strict as assert } from "assert";
import { existsSync } from "fs";
import { createServer } from "http";
import { mkdir, mkdtemp, readFile, rm, stat } from "fs/promises";
import { AddressInfo } from "net";
import { tmpdir } from "os";
import { join } from "path";
import { PDFDocument } from "pdf-lib";
import type { Reporter } from "../server/build";
import { runFreeManual } from "../server/freeManual";

/**
 * Checks the free manual link path: a real PDF is saved with its pages, a
 * non-PDF link is refused, and a private address is never fetched.
 * Run with `npm test`.
 */

async function samplePdf(pages: number): Promise<Buffer> {
  const doc = await PDFDocument.create();
  for (let index = 0; index < pages; index++) doc.addPage();
  return Buffer.from(await doc.save());
}

async function main() {
  const projectDir = process.cwd();
  const root = await mkdtemp(join(tmpdir(), "free-manual-"));
  const pdf = await samplePdf(2);
  const logs: string[] = [];
  const reporter: Reporter = {
    log(level, message) {
      logs.push(`${level}: ${message}`);
    },
    progress() {
      // progress is checked by the saved PDF
    },
  };

  const server = createServer((req, res) => {
    if (req.url === "/manual.pdf") {
      res.writeHead(200, {
        "content-type": "application/pdf",
        "content-length": pdf.length,
      });
      res.end(pdf);
      return;
    }
    if (req.url === "/not-a-pdf") {
      res.writeHead(200, { "content-type": "text/html" });
      res.end("<html><body>Not a PDF</body></html>");
      return;
    }
    res.writeHead(404).end("Not found");
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  const base = `http://127.0.0.1:${port}`;

  try {
    const jobDir = join(root, "job");
    await mkdir(jobDir, { recursive: true });
    const out = await runFreeManual(
      reporter,
      jobDir,
      `${base}/manual.pdf`,
      "Free Test Manual",
      { allowPrivateHosts: true }
    );

    assert.equal(out.pages, 2, "the free PDF page count is wrong");
    assert.match(
      out.filename,
      /Free Test Manual\.pdf$/,
      "the free PDF filename is wrong"
    );
    assert.equal(
      (await stat(out.filePath)).size,
      pdf.length,
      "the saved PDF has the wrong size"
    );
    const saved = await PDFDocument.load(await readFile(out.filePath));
    assert.equal(saved.getPageCount(), 2, "the saved PDF has the wrong pages");
    assert.ok(
      logs.some((line) => line.includes("Free manual saved: 2 pages.")),
      "the free download did not log its page count"
    );

    const htmlDir = join(root, "html-job");
    await mkdir(htmlDir, { recursive: true });
    let htmlError: Error | null = null;
    try {
      await runFreeManual(reporter, htmlDir, `${base}/not-a-pdf`, "Bad PDF", {
        allowPrivateHosts: true,
      });
    } catch (caught) {
      htmlError = caught instanceof Error ? caught : new Error(String(caught));
    }
    assert.ok(htmlError, "a non-PDF link did not fail");
    assert.match(
      htmlError.message,
      /not a PDF/,
      "a non-PDF link gave the wrong error"
    );
    assert.equal(
      existsSync(join(htmlDir, "manual.pdf")),
      false,
      "a non-PDF file was kept"
    );

    const privateDir = join(root, "private-job");
    await mkdir(privateDir, { recursive: true });
    let privateError: Error | null = null;
    try {
      await runFreeManual(
        reporter,
        privateDir,
        `${base}/manual.pdf`,
        "Private PDF"
      );
    } catch (caught) {
      privateError =
        caught instanceof Error ? caught : new Error(String(caught));
    }
    assert.ok(privateError, "a private link did not fail");
    assert.match(
      privateError.message,
      /local or private/,
      "a private link gave the wrong error"
    );
    assert.equal(
      existsSync(join(privateDir, "manual.pdf")),
      false,
      "a private link wrote a file"
    );

    let mappedError: Error | null = null;
    try {
      await runFreeManual(
        reporter,
        join(root, "mapped-job"),
        `http://[::ffff:127.0.0.1]:${port}/manual.pdf`,
        "Mapped PDF"
      );
    } catch (caught) {
      mappedError =
        caught instanceof Error ? caught : new Error(String(caught));
    }
    assert.ok(mappedError, "an IPv4-mapped private link did not fail");
    assert.match(
      mappedError.message,
      /local or private/,
      "an IPv4-mapped private link gave the wrong error"
    );

    let schemeError: Error | null = null;
    try {
      await runFreeManual(
        reporter,
        join(root, "scheme-job"),
        "file:///tmp/manual.pdf",
        "Scheme"
      );
    } catch (caught) {
      schemeError =
        caught instanceof Error ? caught : new Error(String(caught));
    }
    assert.ok(schemeError, "a file link did not fail");
    assert.match(
      schemeError.message,
      /http:\/\/ or https:\/\//,
      "a file link gave the wrong error"
    );

    console.log(
      "FREE MANUAL OK (2 pages pulled from a link, private link refused)"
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
