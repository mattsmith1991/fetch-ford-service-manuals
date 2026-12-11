import { strict as assert } from "assert";
import { existsSync } from "fs";
import { mkdir, mkdtemp, readdir, rm } from "fs/promises";
import { tmpdir } from "os";
import { join } from "path";
import { PDFDocument } from "pdf-lib";
import { stringify } from "qs";
import type { Browser } from "playwright";
import client from "../src/client";
import { appendExchange, installReplay } from "../src/recordings";
import {
  BuildOptions,
  BuildRuntime,
  MAX_PAGES,
  Reporter,
  runBuild,
} from "../server/build";
import { ManualParams, sanitizeParams } from "../server/parseRequest";

/**
 * Checks that a manual cannot run past the page limit that /api/status
 * reports. The workshop tree has one page more than the cap, so the build
 * must stop before it downloads a page. A wiring entry can make many pages,
 * so the second build checks the real page count before the merge.
 * Run with `npm test`.
 */

const PTS = "https://www.fordservicecontent.com";
const PAGE_BASE = "https://www.fordtechservice.dealerconnection.com";
const ENVIRONMENT = "prod_1_3_362022";
const TEST_COOKIES =
  "AKA_A2=a; ASP.NET_SessionId=b; bm_mi=c; bm_sv=d; Ford.TSO.PTSSuite=e; " +
  "PERSISTENT=f; PREFERENCES=g; TPS%2DMEMBERSHIP=h; TPS%2DPERM=i";

function sampleParams(): ManualParams {
  return sanitizeParams({
    workshop: {
      vehicleId: "12345",
      modelYear: "2022",
      book: "WSLL",
      bookTitle: "F-150",
      booktype: "ody",
      country: "US",
      WiringBookCode: "WSL",
      WiringBookTitle: "F-150 Wiring",
    },
    wiring: {
      environment: ENVIRONMENT,
      bookType: "svg",
      languageCode: "ENUSA",
    },
  });
}

/** A workshop tree with `count` leaves, shaped like the PTS page. */
function bigToc(count: number): string {
  let items = "";
  for (let index = 1; index <= count; index++) {
    items += `<li><a data-for="DOC-${index}">Page ${index}</a></li>`;
  }
  return `<!doctype html><html><body>
<div id="imgCollapseTreeDiv"></div>
<div id="wsm-tree" style="display:none"><ul class="tree">${items}</ul></div>
</body></html>`;
}

/** The form body the workshop downloader sends for the tree. */
function formBody(params: object): string {
  return stringify({
    fromPageBase: PAGE_BASE,
    isMobile: "no",
    usertype: "Retailer",
    ...params,
  });
}

function urlWith(base: string, query: { [key: string]: string }): string {
  const url = new URL(base);
  for (const [key, value] of Object.entries(query)) {
    url.searchParams.set(key, value);
  }
  return url.toString();
}

/** One PDF with `count` blank pages. */
async function manyPagePdf(count: number): Promise<Buffer> {
  const doc = await PDFDocument.create();
  for (let index = 0; index < count; index++) doc.addPage();
  return Buffer.from(await doc.save());
}

/** The build starts a browser before it reads the tree, so give it a fake. */
function fakeRuntime(): BuildRuntime {
  const page: any = {
    async route() {
      return undefined;
    },
    async goto() {
      return null;
    },
    url() {
      return "about:blank";
    },
    async setContent() {
      return undefined;
    },
    async evaluate() {
      return undefined;
    },
    async pdf() {
      return undefined;
    },
  };

  const context: any = {
    async route() {
      return undefined;
    },
    async addCookies() {
      return undefined;
    },
    async newPage() {
      return page;
    },
  };

  const browser: any = {
    async newContext() {
      return context;
    },
    async close() {
      return undefined;
    },
  };

  return {
    requiresChromium: false,
    async launchBrowser() {
      return browser as Browser;
    },
  };
}

async function main() {
  const projectDir = process.cwd();
  const root = await mkdtemp(join(tmpdir(), "pts-page-limit-"));
  const jobDir = join(root, "job");
  await mkdir(jobDir, { recursive: true });

  const reporter: Reporter = {
    log() {
      // the failure message carries the result
    },
    progress() {
      // no progress to check
    },
  };

  try {
    const params = sampleParams();
    const ws = params.workshop;
    const recordingDir = join(root, "recording");
    const tocUrl = new URL(
      `${PTS}/Ford_Content/PublicationRuntimeRefreshPTS//publication/${ENVIRONMENT}/TreeAndCover/workshop/33/~WS8B/${ws.vehicleId}`
    );
    tocUrl.searchParams.set("bookTitle", ws.bookTitle);
    tocUrl.searchParams.set("WiringBookTitle", ws.WiringBookTitle);

    await appendExchange(recordingDir, {
      method: "POST",
      url: tocUrl.toString(),
      status: 200,
      contentType: "text/html",
      body: bigToc(MAX_PAGES + 1),
      requestBody: formBody({
        ...ws,
        CategoryDescription: "GSIXML",
        category: "33",
      }),
    });
    installReplay(client, recordingDir);

    const options: BuildOptions = {
      cookies: TEST_COOKIES,
      params,
      workshop: true,
      wiring: false,
      testConnection: false,
      title: "Page Limit Check",
    };

    let error: Error | null = null;
    try {
      await runBuild(reporter, jobDir, options, fakeRuntime());
    } catch (caught) {
      error = caught instanceof Error ? caught : new Error(String(caught));
    }

    assert.ok(error, "the build did not stop at the page limit");
    assert.match(
      error.message,
      new RegExp(`${MAX_PAGES} pages`),
      `the page limit error does not name the cap: ${error.message}`
    );
    assert.match(
      error.message,
      /limit/,
      "the page limit error does not name the limit"
    );

    const saved = (await readdir(join(jobDir, "pages"))).filter((name) =>
      name.endsWith(".pdf")
    );
    assert.equal(saved.length, 0, "the build downloaded pages over the limit");
    assert.equal(
      existsSync(join(jobDir, "manual.pdf")),
      false,
      "the build left a PDF over the limit"
    );

    console.log(
      `PAGE LIMIT OK (${MAX_PAGES + 1} pages refused before download)`
    );

    /* ---- many TOC entries, one real page source, so count pages ---- */

    const wiring = params.wiring;
    const wiringRecording = join(root, "wiring-recording");
    const realPages = MAX_PAGES + 1;
    const bigPdf = await manyPagePdf(realPages);
    // More entries than the cap, but they make no PDFs. Only the BasicPage
    // makes a PDF, and that PDF makes many real pages, so the entry count
    // must not decide the cap.
    const skippedEntries = Array.from(
      { length: MAX_PAGES + 1 },
      (_, index) => ({
        Type: "Skip",
        Number: String(1000 + index),
        Maintitle: "Skip",
        Page: "1",
        Title: `Skip ${index + 1}`,
        Filename: `skip-${index + 1}`,
      })
    );
    const wiringTocUrl = urlWith(
      `${PTS}/Ford_Content/PublicationRuntimeRefreshPTS//wiring/TableofContent`,
      {
        environment: wiring.environment,
        book: ws.WiringBookCode,
        bookType: wiring.bookType,
        contentmarket: ws.contentmarket,
        contentlanguage: ws.contentlanguage,
        languageCode: ws.languageOdysseyCode,
        fromPageBase: PAGE_BASE,
      }
    );
    const pageListUrl = urlWith(
      `${PTS}/Ford_Content/PublicationRuntimeRefreshPTS//wiring/PageList`,
      {
        environment: wiring.environment,
        book: ws.WiringBookCode,
        bookType: wiring.bookType,
        contentmarket: ws.contentmarket,
        contentlanguage: ws.contentlanguage,
        languageCode: ws.languageOdysseyCode,
        vehicleId: ws.vehicleId,
        country: ws.country,
        fromPageBase: PAGE_BASE,
        cell: "20",
        title: "Specifications",
        page: "1",
      }
    );
    const basicPageUrl = `${PTS}/Ford_Content/pubs/content/~W${ws.WiringBookCode}/~MUS~LEN/BP-1.pdf`;

    await appendExchange(wiringRecording, {
      method: "GET",
      url: wiringTocUrl,
      status: 200,
      contentType: "application/json",
      body: JSON.stringify([
        ...skippedEntries,
        {
          Type: "BasicPage",
          Number: "20",
          Maintitle: "Basic",
          Page: "1",
          Title: "Specifications",
          Filename: "specs",
        },
      ]),
    });
    await appendExchange(wiringRecording, {
      method: "GET",
      url: pageListUrl,
      status: 200,
      contentType: "application/json",
      body: JSON.stringify([{ Value: "1", Text: "BP-1" }]),
    });
    await appendExchange(wiringRecording, {
      method: "GET",
      url: basicPageUrl,
      status: 200,
      contentType: "application/pdf",
      body: bigPdf,
    });
    installReplay(client, wiringRecording);

    const wiringJobDir = join(root, "wiring-job");
    await mkdir(wiringJobDir, { recursive: true });
    const wiringOptions: BuildOptions = {
      cookies: TEST_COOKIES,
      params,
      workshop: false,
      wiring: true,
      testConnection: false,
      title: "Wiring Page Limit Check",
    };

    let wiringError: Error | null = null;
    // Each skipped entry logs an error. Keep the test output short.
    const originalConsoleError = console.error;
    console.error = () => undefined;
    try {
      await runBuild(reporter, wiringJobDir, wiringOptions, fakeRuntime());
    } catch (caught) {
      wiringError =
        caught instanceof Error ? caught : new Error(String(caught));
    } finally {
      console.error = originalConsoleError;
    }

    assert.ok(wiringError, "the build did not stop at the wiring page limit");
    assert.match(
      wiringError.message,
      new RegExp(`${realPages} pages`),
      `the wiring page limit error does not name the real page count: ${wiringError.message}`
    );
    assert.match(
      wiringError.message,
      /limit/,
      "the wiring page limit error does not name the limit"
    );
    assert.equal(
      existsSync(join(wiringJobDir, "Wiring", "Specifications", "BP-1.pdf")),
      true,
      "the wiring page was not saved"
    );
    assert.equal(
      existsSync(join(wiringJobDir, "manual.pdf")),
      false,
      "the build left a merged PDF over the limit"
    );

    console.log(
      `WIRING PAGE LIMIT OK (${skippedEntries.length + 1} TOC entries, ` +
        `${realPages} real pages refused before merge)`
    );
  } finally {
    process.chdir(projectDir);
    await rm(root, { recursive: true, force: true });
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
