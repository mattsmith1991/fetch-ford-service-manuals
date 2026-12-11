import { strict as assert } from "assert";
import { createServer } from "http";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "fs/promises";
import { AddressInfo } from "net";
import { tmpdir } from "os";
import { join } from "path";
import axios from "axios";
import { PDFDocument } from "pdf-lib";
import { stringify } from "qs";
import type { Browser } from "playwright";
import client from "../src/client";
import {
  appendExchange,
  createRecordingFolder,
  installRecorder,
  installReplay,
  readRecordingMeta,
  setRecordingFolder,
} from "../src/recordings";
import {
  BuildOptions,
  BuildRuntime,
  Reporter,
  runBuild,
} from "../server/build";
import { ManualParams, sanitizeParams } from "../server/parseRequest";

/**
 * Runs the live PTS build path against recorded responses, so `npm test`
 * needs no subscription, cookies or Chromium.
 *
 * Use PTS_REPLAY_DIR to run against a real recording made with
 * PTS_RECORD_DIR. Without it, the test builds a PTS-shaped sample recording
 * in a temporary folder.
 */

const PTS = "https://www.fordservicecontent.com";
const PTS_DEALER = "https://www.fordservicecontent.dealerconnection.com";
const PTS_BASE = "https://www.fordtechservice.dealerconnection.com";
const ENVIRONMENT = "prod_1_3_362022";
const TEST_COOKIES =
  "AKA_A2=a; ASP.NET_SessionId=b; bm_mi=c; bm_sv=d; Ford.TSO.PTSSuite=e; " +
  "PERSISTENT=f; PREFERENCES=g; TPS%2DMEMBERSHIP=h; TPS%2DPERM=i";

const TOC_HTML = `<!doctype html><html><body>
<div id="imgCollapseTreeDiv"></div>
<div id="wsm-tree" style="display:none"><ul class="tree">
  <li><a data-for="DOC-1">General Information</a></li>
  <li><span>Engine</span><ul>
    <li><a data-for="DOC-2">Engine Removal</a></li>
  </ul></li>
</ul></div></body></html>`;

const PAGE_HTML =
  "<html><body><div><table><tbody><tr><td>nav</td><td>content</td></tr></tbody></table></div></body></html>";

const SVG = `<svg xmlns="http://www.w3.org/2000/svg">
<g id="Header"><text>Power Distribution</text></g>
<rect width="100" height="50" fill="none" stroke="black"/>
</svg>`;

const WIRING_TOC = [
  {
    Type: "Page",
    Number: "10",
    Maintitle: "Power",
    Page: "1",
    Title: "Power Distribution",
    Filename: "power",
  },
  {
    Type: "BasicPage",
    Number: "20",
    Maintitle: "Basic",
    Page: "1",
    Title: "Specifications",
    Filename: "specs",
  },
  {
    Type: "Connectors",
    Number: "30",
    Maintitle: "Connector Views",
    Page: "1",
    Title: "Connector Views",
    Filename: "connectors",
  },
  {
    Type: "LocIndex",
    Number: "40",
    Maintitle: "Locations",
    Page: "1",
    Title: "Connector Locations",
    Filename: "locations",
  },
];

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

function urlWith(base: string, query: { [key: string]: string }): string {
  const url = new URL(base);
  for (const [key, value] of Object.entries(query)) {
    url.searchParams.set(key, value);
  }
  return url.toString();
}

/** The form body the workshop downloader sends for a page or the tree. */
function formBody(params: object): string {
  return stringify({
    fromPageBase: "https://www.fordtechservice.dealerconnection.com",
    isMobile: "no",
    usertype: "Retailer",
    ...params,
  });
}

async function onePagePdf(): Promise<Buffer> {
  const doc = await PDFDocument.create();
  doc.addPage();
  return Buffer.from(await doc.save());
}

/**
 * The browser is not installed in every test environment, so the replay uses
 * this page. It makes a one-page PDF for every print, and pretends the
 * connection check signed in to PTS.
 */
function fakeRuntime(pdf: Buffer): BuildRuntime {
  const page: any = {
    currentUrl: "about:blank",
    async goto(url: string) {
      this.currentUrl = url;
      return null;
    },
    url() {
      return this.currentUrl;
    },
    async route() {
      // no request interception in replay
    },
    async setContent() {
      // the recorded HTML is not rendered here
    },
    async evaluate() {
      return undefined;
    },
    async pdf(options: { path: string }) {
      await writeFile(options.path, pdf);
    },
    async waitForSelector() {
      return null;
    },
    async waitForLoadState() {
      return undefined;
    },
    async waitForTimeout() {
      return undefined;
    },
    async close() {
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
    async close() {
      return undefined;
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

/** Write a small PTS-shaped recording: two workshop pages and wiring. */
async function writeSampleRecording(
  dir: string,
  params: ManualParams,
  pdf: Buffer
): Promise<void> {
  const ws = params.workshop;
  const wiring = params.wiring;
  const fromPageBase = PTS_BASE;

  const workshopUrl = urlWith(
    `${PTS}/Ford_Content/PublicationRuntimeRefreshPTS//publication/${ENVIRONMENT}/TreeAndCover/workshop/33/~WS8B/${ws.vehicleId}`,
    { bookTitle: ws.bookTitle, WiringBookTitle: ws.WiringBookTitle }
  );
  await appendExchange(dir, {
    method: "POST",
    url: workshopUrl,
    status: 200,
    contentType: "text/html",
    body: TOC_HTML,
    requestBody: formBody({
      ...ws,
      CategoryDescription: "GSIXML",
      category: "33",
    }),
  });

  for (const docId of ["DOC-1", "DOC-2"]) {
    await appendExchange(dir, {
      method: "POST",
      url: `${PTS}/Ford_Content/PublicationRuntimeRefreshPTS//publication/Proc?environment=${ENVIRONMENT}`,
      status: 200,
      contentType: "text/html",
      body: PAGE_HTML,
      requestBody: formBody({ ...ws, searchNumber: docId }),
    });
  }

  const wiringTocUrl = urlWith(
    `${PTS}/Ford_Content/PublicationRuntimeRefreshPTS//wiring/TableofContent`,
    {
      environment: wiring.environment,
      book: ws.WiringBookCode,
      bookType: wiring.bookType,
      contentmarket: ws.contentmarket,
      contentlanguage: ws.contentlanguage,
      languageCode: ws.languageOdysseyCode,
      fromPageBase,
    }
  );
  await appendExchange(dir, {
    method: "GET",
    url: wiringTocUrl,
    status: 200,
    contentType: "application/json",
    body: JSON.stringify(WIRING_TOC),
  });

  const pageListBase = `${PTS}/Ford_Content/PublicationRuntimeRefreshPTS//wiring/PageList`;
  const pageListQuery = {
    environment: wiring.environment,
    book: ws.WiringBookCode,
    bookType: wiring.bookType,
    contentmarket: ws.contentmarket,
    contentlanguage: ws.contentlanguage,
    languageCode: ws.languageOdysseyCode,
    vehicleId: ws.vehicleId,
    country: ws.country,
    fromPageBase,
  };

  await appendExchange(dir, {
    method: "GET",
    url: urlWith(pageListBase, {
      ...pageListQuery,
      cell: "10",
      title: "Power Distribution",
      page: "1",
    }),
    status: 200,
    contentType: "application/json",
    body: JSON.stringify(["1"]),
  });

  await appendExchange(dir, {
    method: "GET",
    url: `${PTS_DEALER}/ford_content/PublicationRuntimeRefreshPTS/wiring/svg/${
      wiring.environment
    }/${ws.vehicleId}/~W${ws.WiringBookCode}/${
      ws.languageOdysseyCode
    }/svg/10/0/1.svg?fromPageBase=${encodeURIComponent(fromPageBase)}`,
    status: 200,
    contentType: "image/svg+xml",
    body: SVG,
  });

  await appendExchange(dir, {
    method: "GET",
    url: urlWith(pageListBase, {
      ...pageListQuery,
      cell: "20",
      title: "Specifications",
      page: "1",
    }),
    status: 200,
    contentType: "application/json",
    body: JSON.stringify([{ Value: "1", Text: "BP-1" }]),
  });

  await appendExchange(dir, {
    method: "GET",
    url: `${PTS}/Ford_Content/pubs/content/~W${ws.WiringBookCode}/~MUS~LEN/BP-1.pdf`,
    status: 200,
    contentType: "application/pdf",
    body: pdf,
  });

  await appendExchange(dir, {
    method: "GET",
    url: urlWith(
      `${PTS}/Ford_Content/PublicationRuntimeRefreshPTS//wiring/GetConnectorList`,
      {
        environment: wiring.environment,
        book: ws.WiringBookCode,
        bookType: wiring.bookType,
        contentmarket: ws.contentmarket,
        contentlanguage: ws.contentlanguage,
        languageCode: ws.languageOdysseyCode,
        vehicleId: ws.vehicleId,
        country: ws.country,
        fromPageBase,
      }
    ),
    status: 200,
    contentType: "application/json",
    body: JSON.stringify([
      {
        Name: "C1147",
        qual: null,
        Desc: "Body control module",
        FaceView: "C1147_1",
      },
    ]),
  });

  const locIndexBase = `${PTS}/Ford_Content/PublicationRuntimeRefreshPTS//wiring/GetComponentType`;
  const locIndexQuery = {
    environment: wiring.environment,
    book: ws.WiringBookCode,
    bookType: wiring.bookType,
    cell: "40",
    languageCode: ws.languageOdysseyCode,
    fromPageBase,
  };
  for (const componentType of [
    "COMPONENT",
    "CONNECTOR",
    "SPLICE",
    "GROUND",
    "HARNESS",
  ]) {
    await appendExchange(dir, {
      method: "GET",
      url: urlWith(locIndexBase, { ...locIndexQuery, componentType }),
      status: 200,
      contentType: "application/json",
      body: JSON.stringify(
        componentType === "COMPONENT"
          ? [
              {
                Conn: null,
                Item: "C1147",
                From: "C1147",
                Fromitem: "C1147",
                GridRef: "A1",
                LocationDesc: "Behind the glove box",
                Page: 1,
                Qual: "",
              },
            ]
          : []
      ),
    });
  }
}

/** Read the build inputs the recorder saved, as the PTS_REPLAY_DIR run does. */
function replayFromEnv(): {
  recordingDir: string;
  params: ManualParams;
  options: BuildOptions;
} {
  const dir = process.env.PTS_REPLAY_DIR;
  assert.ok(dir, "PTS_REPLAY_DIR is not set");

  const meta = readRecordingMeta(dir);
  assert.ok(
    meta,
    "PTS_REPLAY_DIR has no meta.json. Record a build with PTS_RECORD_DIR first."
  );

  const params = sanitizeParams(meta.params);
  return {
    recordingDir: dir,
    params,
    options: {
      cookies: TEST_COOKIES,
      params,
      workshop: meta.workshop,
      wiring: meta.wiring,
      testConnection: meta.testConnection,
      title: meta.title || "Replay Check",
    },
  };
}

/** The build folders a PTS_RECORD_DIR run made, oldest first. */
async function recordingFolders(baseDir: string): Promise<string[]> {
  const entries = await readdir(baseDir, { withFileTypes: true });
  return entries
    .filter((entry) => entry.isDirectory())
    .map((entry) => join(baseDir, entry.name))
    .sort();
}

async function main() {
  const projectDir = process.cwd();
  const root = await mkdtemp(join(tmpdir(), "pts-replay-"));
  const jobDir = join(root, "job");
  await mkdir(jobDir, { recursive: true });

  const logs: string[] = [];
  const reporter: Reporter = {
    log(level, message) {
      logs.push(`${level}: ${message}`);
    },
    progress() {
      // progress is checked by the PDF result
    },
  };

  try {
    const pdf = await onePagePdf();
    const external = process.env.PTS_REPLAY_DIR;
    let recordingDir = join(root, "recording");
    let params = sampleParams();
    let options: BuildOptions = {
      cookies: TEST_COOKIES,
      params,
      workshop: true,
      wiring: true,
      testConnection: true,
      title: "Replay Check",
    };

    if (external) {
      const replay = replayFromEnv();
      recordingDir = replay.recordingDir;
      params = replay.params;
      options = replay.options;
    } else {
      await writeSampleRecording(recordingDir, params, pdf);
    }

    const recording = installReplay(client, recordingDir);
    assert.ok(recording.total > 0, "the PTS recording is empty");

    const out = await runBuild(reporter, jobDir, options, fakeRuntime(pdf));

    const merged = await PDFDocument.load(
      await readFile(join(jobDir, "manual.pdf"))
    );
    assert.equal(
      merged.getPageCount(),
      out.pages,
      "the merged PDF on disk has the wrong page count"
    );
    assert.ok(out.pages > 2, "the replayed build produced no content");
    assert.ok(
      logs.some((line) => line === `info: Merged PDF has ${out.pages} pages.`),
      "the build did not merge the pages"
    );

    let wiringFiles: string[] = [];
    if (external) {
      // A real recording has real page counts and titles. Check the shape,
      // not the sample values.
      assert.ok(recording.total > 0, "the PTS recording is empty");
    } else {
      assert.equal(out.failedPages, 0, "the live path skipped a page");
      assert.equal(out.pages, 7, "the merged PDF has the wrong page count");
      assert.match(out.filename, /Replay Check\.pdf$/);

      const toc = JSON.parse(await readFile(join(jobDir, "toc.json"), "utf8"));
      assert.ok(toc["General Information"], "the workshop tree lost a page");
      assert.ok(
        toc.Engine["Engine Removal"],
        "the nested workshop tree lost a page"
      );

      wiringFiles = await readdir(join(jobDir, "Wiring", "Power Distribution"));
      assert.ok(
        wiringFiles.includes("1 Power Distribution.pdf"),
        "the wiring page PDF is missing"
      );

      const connectorFiles = await readdir(
        join(jobDir, "Wiring", "Connector Views")
      );
      assert.ok(
        connectorFiles.includes("Body control module - C1147.pdf"),
        "the connector PDF is missing"
      );
      assert.ok(
        connectorFiles.includes("Connectors.csv"),
        "the connector location list is missing"
      );

      assert.ok(
        logs.some((line) => line === "info: Found 2 workshop pages."),
        "the build did not read the workshop tree"
      );
    }

    /* --------- a recorded build keeps its inputs for replay ---------- */

    const savedRecordDir = process.env.PTS_RECORD_DIR;
    const savedReplayDir = process.env.PTS_REPLAY_DIR;
    const metaDir = join(root, "meta");
    const recordedTitle = "Meta Round Trip";
    const secondTitle = "Second Build";
    let firstFolder = "";
    let firstEntries = 0;

    try {
      process.env.PTS_RECORD_DIR = metaDir;
      // The app installs this at startup when PTS_RECORD_DIR is set.
      installRecorder(client, metaDir);

      // Fresh cursors: each build reads the same recording again.
      installReplay(client, recordingDir);
      const firstOut = await runBuild(
        reporter,
        join(root, "meta-job-1"),
        { ...options, title: recordedTitle },
        fakeRuntime(pdf)
      );
      assert.ok(
        firstOut.pages > 2,
        "the first recorded build produced no content"
      );

      const firstFolders = await recordingFolders(metaDir);
      assert.equal(
        firstFolders.length,
        1,
        "the first build did not make its own recording folder"
      );
      firstFolder = firstFolders[0];
      firstEntries = (await readdir(join(firstFolder, "entries"))).length;
      assert.ok(firstEntries > 0, "the recording folder has no entries");

      installReplay(client, recordingDir);
      const secondOut = await runBuild(
        reporter,
        join(root, "meta-job-2"),
        { ...options, title: secondTitle },
        fakeRuntime(pdf)
      );
      assert.ok(
        secondOut.pages > 2,
        "the second recorded build produced no content"
      );
    } finally {
      if (savedRecordDir === undefined) delete process.env.PTS_RECORD_DIR;
      else process.env.PTS_RECORD_DIR = savedRecordDir;
    }

    const folders = await recordingFolders(metaDir);
    assert.equal(
      folders.length,
      2,
      "the second build did not get its own recording folder"
    );
    assert.equal(folders[0], firstFolder, "the first recording folder changed");
    assert.notEqual(folders[0], folders[1], "both builds used one folder");
    assert.equal(
      (await readdir(join(folders[0], "entries"))).length,
      firstEntries,
      "the second build appended to the first recording"
    );

    const firstMeta = readRecordingMeta(folders[0]);
    assert.ok(firstMeta, "the first recording folder has no meta.json");
    const secondMeta = readRecordingMeta(folders[1]);
    assert.ok(secondMeta, "the second recording folder has no meta.json");
    assert.equal(
      firstMeta.title,
      recordedTitle,
      "the first recording lost its title"
    );
    assert.equal(
      secondMeta.title,
      secondTitle,
      "the second recording lost its title"
    );
    assert.equal(
      firstMeta.workshop,
      options.workshop,
      "meta.json lost the workshop option"
    );
    assert.equal(
      firstMeta.wiring,
      options.wiring,
      "meta.json lost the wiring option"
    );
    assert.equal(
      firstMeta.testConnection,
      options.testConnection,
      "meta.json lost the connection option"
    );
    assert.deepEqual(firstMeta.params, params, "meta.json lost a parameter");

    try {
      process.env.PTS_REPLAY_DIR = folders[0];
      const replay = replayFromEnv();
      assert.equal(
        replay.options.title,
        recordedTitle,
        "the replay lost the title"
      );
      assert.equal(
        replay.options.workshop,
        options.workshop,
        "the replay lost the workshop option"
      );
      assert.equal(
        replay.options.wiring,
        options.wiring,
        "the replay lost the wiring option"
      );
      assert.equal(
        replay.options.testConnection,
        options.testConnection,
        "the replay lost the connection option"
      );
      assert.deepEqual(replay.params, params, "the replay changed a parameter");
      console.log(
        "PTS RECORDING META OK (title, params and options round-trip)"
      );
    } finally {
      if (savedReplayDir === undefined) delete process.env.PTS_REPLAY_DIR;
      else process.env.PTS_REPLAY_DIR = savedReplayDir;
    }

    /* ---------------- recorder hook: record, then replay ---------------- */

    const recordDir = join(root, "recorded");
    let calls = 0;
    const local = createServer((req, res) => {
      calls++;
      const chunks: Buffer[] = [];
      req.on("data", (chunk) => chunks.push(Buffer.from(chunk)));
      req.on("end", () => {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            ok: true,
            path: req.url,
            body: Buffer.concat(chunks).toString("utf8"),
          })
        );
      });
    });
    await new Promise<void>((resolve) => local.listen(0, "127.0.0.1", resolve));
    const port = (local.address() as AddressInfo).port;
    const url = `http://127.0.0.1:${port}/api/check?book=WSLL`;
    const procUrl = `http://127.0.0.1:${port}/api/Proc`;

    const recorder = axios.create();
    installRecorder(recorder, recordDir);
    const recordedFolder = await createRecordingFolder(recordDir);
    setRecordingFolder(recordedFolder);
    const recorded = await recorder.get(url);
    assert.equal(recorded.data.ok, true, "the recorder lost the response");
    await recorder.post(procUrl, "searchNumber=DOC-1");
    await recorder.post(procUrl, "searchNumber=DOC-2");
    setRecordingFolder(null);
    await new Promise<void>((resolve) => local.close(() => resolve()));

    const replayer = axios.create();
    installReplay(replayer, recordedFolder);
    const replayed = await replayer.get(url);
    assert.deepEqual(
      replayed.data,
      { ok: true, path: "/api/check?book=WSLL", body: "" },
      "the replay did not return the recorded response"
    );

    // The second page is requested first. A URL-only key returns the first
    // page here, so this checks that a skipped page cannot shift the rest.
    const replayedSecond = await replayer.post(procUrl, "searchNumber=DOC-2");
    assert.equal(
      replayedSecond.data.body,
      "searchNumber=DOC-2",
      "the replay served the wrong POST body"
    );
    const replayedFirst = await replayer.post(procUrl, "searchNumber=DOC-1");
    assert.equal(
      replayedFirst.data.body,
      "searchNumber=DOC-1",
      "the replay served the wrong POST body"
    );
    assert.equal(calls, 3, "the replay made a network call");

    /* -------- the recorder still gives the build a PDF stream -------- */

    const streamServer = createServer((req, res) => {
      res.writeHead(200, { "content-type": "application/pdf" });
      res.end(pdf);
    });
    await new Promise<void>((resolve) =>
      streamServer.listen(0, "127.0.0.1", resolve)
    );
    const streamPort = (streamServer.address() as AddressInfo).port;
    const streamUrl = `http://127.0.0.1:${streamPort}/page.pdf`;

    const streamRecorder = axios.create();
    installRecorder(streamRecorder, recordDir);
    const streamFolder = await createRecordingFolder(recordDir);
    assert.notEqual(
      streamFolder,
      recordedFolder,
      "two recordings used one folder"
    );
    setRecordingFolder(streamFolder);
    const streamed = await streamRecorder.get(streamUrl, {
      responseType: "stream",
    });
    const streamChunks: Buffer[] = [];
    for await (const chunk of streamed.data) {
      streamChunks.push(Buffer.from(chunk));
    }
    assert.ok(
      Buffer.concat(streamChunks).equals(pdf),
      "the recorder broke the PDF stream"
    );
    setRecordingFolder(null);
    await new Promise<void>((resolve) => streamServer.close(() => resolve()));

    const streamReplay = axios.create();
    installReplay(streamReplay, streamFolder);
    const replayedStream = await streamReplay.get(streamUrl, {
      responseType: "stream",
    });
    const replayChunks: Buffer[] = [];
    for await (const chunk of replayedStream.data) {
      replayChunks.push(Buffer.from(chunk));
    }
    assert.ok(
      Buffer.concat(replayChunks).equals(pdf),
      "the replay broke the PDF stream"
    );

    console.log(
      `PTS REPLAY OK (${recording.total} responses, ${out.pages} pages` +
        (external
          ? ", real recording)"
          : `, ${wiringFiles.length} wiring files)`)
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
