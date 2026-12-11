import { Browser, BrowserContext, Page, chromium } from "playwright";
import { mkdir, rm, stat, writeFile } from "fs/promises";
import { existsSync } from "fs";
import { join } from "path";

import client from "../src/client";
import transformCookieString from "../src/transformCookieString";
import fetchTreeAndCover, {
  FetchTreeAndCoverParams,
} from "../src/workshop/fetchTreeAndCover";
import fetchManualPage from "../src/workshop/fetchManualPage";
import fetchPre2003AlphabeticalIndex from "../src/pre-2003/fetchAlphabeticalIndex";
import fetchTableOfContents, {
  WiringFetchParams,
} from "../src/wiring/fetchTableOfContents";
import saveEntireWiring from "../src/wiring/saveEntireWiring";
import saveStream, { sanitizeName } from "../src/utils";
import {
  createRecordingFolder,
  recordingDirFromEnv,
  setRecordingFolder,
  writeRecordingMeta,
} from "../src/recordings";
import {
  ENV_HEADLESS_BROWSER,
  ENV_USE_PROXY,
  SEC_CH_UA,
  USER_AGENT,
} from "../src/constants";
import {
  countInputPages,
  createSampleSections,
  mergeManualPdfs,
  PdfInput,
} from "./pdf";
import {
  ManualParams,
  describeManual,
  normalizeCookies,
  sanitizeParams,
  validateJob,
} from "./parseRequest";
import type { BuildOutput, LogLevel } from "./jobs";

export interface Reporter {
  log(level: LogLevel, message: string): void;
  progress(stage: string, done: number, total: number, message: string): void;
}

export interface BuildOptions {
  cookies: string;
  params: ManualParams;
  workshop: boolean;
  wiring: boolean;
  testConnection: boolean;
  title: string;
}

interface TransformedCookie {
  name: string;
  value: string;
  domain: string;
  path: string;
  sameSite: "None";
  secure: boolean;
}

const HEADLESS = ENV_HEADLESS_BROWSER;

/** The most pages one manual may hold. `/api/status` reports this cap. */
export const MAX_PAGES = 8000;

function overPageLimit(pages: number): Error {
  return new Error(
    `This manual needs ${pages} pages. The limit is ${MAX_PAGES} pages. ` +
      "Build a smaller book, or split the workshop manual and the wiring diagrams."
  );
}

/** The browser is replaced in the replay test, so this seam is test-only. */
export interface BuildRuntime {
  launchBrowser: () => Promise<Browser>;
  requiresChromium: boolean;
}

const productionRuntime: BuildRuntime = {
  launchBrowser: () => launchBrowser(),
  requiresChromium: true,
};

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function truncate(value: string, length: number): string {
  return value.length > length ? `${value.slice(0, length - 1)}...` : value;
}

function fileNameFor(title: string): string {
  const cleaned = sanitizeName(title).replace(/\s+/g, " ").trim().slice(0, 90);
  return `${cleaned || "Ford Service Manual"}.pdf`;
}

export function chromiumStatus(): { ready: boolean; hint: string } {
  const hint =
    "Chromium is not installed. Run `npx playwright install chromium` in the project, then reload.";
  try {
    const path = chromium.executablePath();
    if (path && existsSync(path)) return { ready: true, hint: "" };
  } catch {
    // executablePath throws when the browser is not installed
  }
  return { ready: false, hint };
}

function launchBrowser(): Promise<Browser> {
  return chromium.launch({
    args: ["--disable-web-security"],
    headless: HEADLESS,
    proxy: ENV_USE_PROXY ? { server: "localhost:8888" } : undefined,
  });
}

async function prepareContext(
  browser: Browser,
  cookies: TransformedCookie[],
  params: ManualParams
): Promise<BrowserContext> {
  const language = params.workshop.contentlanguage || "EN";
  const market = params.workshop.contentmarket || "US";

  const context = await browser.newContext({
    userAgent: USER_AGENT,
    extraHTTPHeaders: {
      "sec-ch-ua": SEC_CH_UA,
      "accept-language": `${language.toLowerCase()}-${market},${language.toLowerCase()};q=0.9`,
    },
  });

  // Mask sec-ch-ua on every non-file route so PTS does not see HeadlessChrome.
  await context.route(
    (url) => url.protocol !== "file:",
    async (route) => {
      const headers = await route.request().allHeaders();
      headers["sec-ch-ua"] = SEC_CH_UA;
      await route.continue({ headers });
    }
  );

  await context.addCookies(cookies);
  return context;
}

export async function testPtsConnection(
  rawCookies: string
): Promise<{ ok: boolean; message: string }> {
  const cookies = normalizeCookies(rawCookies);
  if (!cookies) {
    return { ok: false, message: "Paste your PTS cookie string first." };
  }

  const status = chromiumStatus();
  if (!status.ready) return { ok: false, message: status.hint };

  const { transformedCookies } = transformCookieString(cookies);
  let browser: Browser | null = null;

  try {
    browser = await launchBrowser();
    const context = await prepareContext(
      browser,
      transformedCookies,
      sanitizeParams({})
    );
    const page = await context.newPage();
    await page.goto("https://www.fordtechservice.dealerconnection.com", {
      waitUntil: "load",
      timeout: 45000,
    });

    const current = page.url();
    if (current.includes("subscriptionExpired")) {
      return {
        ok: false,
        message:
          "Your PTS subscription has expired. Renew it to download manuals, or build the sample manual.",
      };
    }
    if (
      !current.startsWith("https://www.fordtechservice.dealerconnection.com")
    ) {
      return {
        ok: false,
        message:
          "PTS did not accept these cookies. Collect them again and try once more.",
      };
    }

    return { ok: true, message: "Signed in to PTS. Your cookies are valid." };
  } catch (error) {
    return {
      ok: false,
      message: `Could not reach PTS: ${errorMessage(error)}`,
    };
  } finally {
    if (browser) await browser.close().catch(() => undefined);
  }
}

interface TocLeaf {
  title: string;
  docId: string;
}

function flattenToc(tree: any, path: string[] = []): TocLeaf[] {
  const leaves: TocLeaf[] = [];
  if (!tree || typeof tree !== "object") return leaves;

  for (const [name, value] of Object.entries(tree)) {
    if (typeof value === "string") {
      leaves.push({
        title: truncate([...path, name].filter(Boolean).join(" - "), 180),
        docId: value,
      });
    } else {
      leaves.push(...flattenToc(value, [...path, name]));
    }
  }

  return leaves;
}

async function withRetry<T>(task: () => Promise<T>, attempts = 2): Promise<T> {
  let lastError: unknown;
  for (let attempt = 0; attempt < attempts; attempt++) {
    try {
      return await task();
    } catch (error) {
      lastError = error;
    }
  }
  throw lastError;
}

async function downloadModernWorkshop(
  reporter: Reporter,
  dir: string,
  params: ManualParams,
  page: Page,
  inputs: PdfInput[]
): Promise<number> {
  reporter.progress(
    "catalog",
    0,
    0,
    "Fetching the workshop table of contents..."
  );

  const tocParams: FetchTreeAndCoverParams = {
    ...params.workshop,
    CategoryDescription: "GSIXML",
    category: "33",
  };
  const { tableOfContents, pageHTML } = await fetchTreeAndCover(tocParams);

  await writeFile(
    join(dir, "toc.json"),
    JSON.stringify(tableOfContents, null, 2)
  );
  await writeFile(join(dir, "cover.html"), pageHTML);

  const leaves = flattenToc(tableOfContents);
  if (!leaves.length) {
    throw new Error(
      "The workshop table of contents is empty. Check the vehicle parameters and try again."
    );
  }

  const total = leaves.length;
  if (inputs.length + total > MAX_PAGES) {
    throw overPageLimit(inputs.length + total);
  }
  reporter.log("info", `Found ${total} workshop pages.`);

  let failed = 0;
  for (let index = 0; index < total; index++) {
    const leaf = leaves[index];
    reporter.progress(
      "pages",
      index,
      total,
      `${index + 1} of ${total}: ${truncate(leaf.title, 80)}`
    );

    const filePath = join(
      dir,
      "pages",
      `workshop-${String(index + 1).padStart(4, "0")}.pdf`
    );

    try {
      await withRetry(async () => {
        if (/^https?:\/\//i.test(leaf.docId) && /\.pdf$/i.test(leaf.docId)) {
          const response = await client({
            url: leaf.docId,
            responseType: "stream",
          });
          await saveStream(response.data, filePath);
          return;
        }

        const html = await fetchManualPage({
          ...params.workshop,
          searchNumber: leaf.docId,
        });
        await page.setContent(html, { waitUntil: "load" });
        await page.evaluate(
          'document.querySelectorAll("body > div > table > tbody > tr > td:nth-child(2)").forEach(e => e.remove())'
        );
        await page.pdf({ path: filePath });
      });

      inputs.push({ path: filePath, title: leaf.title });
    } catch (error) {
      failed++;
      reporter.log("error", `Skipped "${leaf.title}": ${errorMessage(error)}`);
    }
  }

  reporter.progress("pages", total, total, "Workshop manual downloaded.");
  return failed;
}

async function downloadPre2003Workshop(
  reporter: Reporter,
  dir: string,
  params: ManualParams,
  rawCookies: string,
  page: Page,
  inputs: PdfInput[]
): Promise<number> {
  reporter.progress(
    "catalog",
    0,
    0,
    "Fetching the pre-2003 alphabetical index..."
  );

  const { documentList, pageHTML, modifiedHTML } =
    await fetchPre2003AlphabeticalIndex(
      params.pre_2003.alphabeticalIndexURL,
      rawCookies
    );

  await writeFile(join(dir, "AAA_Table_Of_Contents.html"), modifiedHTML);
  await writeFile(join(dir, "AA_originalTableOfContents.html"), pageHTML);
  await writeFile(
    join(dir, "AA_alphabeticalIndex.json"),
    JSON.stringify(documentList, null, 2)
  );

  const documents = documentList.filter((document) =>
    /\.html?$/i.test(document.href)
  );

  if (!documents.length) {
    throw new Error(
      "The alphabetical index has no documents. Check the alphabetical index URL."
    );
  }

  const total = documents.length;
  if (inputs.length + total > MAX_PAGES) {
    throw overPageLimit(inputs.length + total);
  }
  reporter.log("info", `Found ${total} workshop documents.`);

  let failed = 0;
  for (let index = 0; index < total; index++) {
    const document = documents[index];
    reporter.progress(
      "pages",
      index,
      total,
      `${index + 1} of ${total}: ${truncate(document.title, 80)}`
    );

    const filePath = join(
      dir,
      "pages",
      `workshop-${String(index + 1).padStart(4, "0")}.pdf`
    );

    try {
      await withRetry(async () => {
        const target = new URL(
          document.href,
          "https://www.fordservicecontent.com"
        ).toString();
        await page.goto(target, { waitUntil: "load", timeout: 60000 });
        await page.pdf({ path: filePath });
      });

      inputs.push({ path: filePath, title: document.title });
    } catch (error) {
      failed++;
      reporter.log(
        "error",
        `Skipped "${document.title}": ${errorMessage(error)}`
      );
    }
  }

  reporter.progress("pages", total, total, "Workshop manual downloaded.");
  return failed;
}

async function downloadWiring(
  reporter: Reporter,
  dir: string,
  params: ManualParams,
  page: Page,
  inputs: PdfInput[]
): Promise<void> {
  reporter.progress("wiring", 0, 0, "Fetching the wiring table of contents...");

  const wiringParams: WiringFetchParams = {
    ...params.wiring,
    book: params.workshop.WiringBookCode,
    contentlanguage: params.workshop.contentlanguage,
    contentmarket: params.workshop.contentmarket,
    languageCode: params.workshop.languageOdysseyCode,
  };

  const toc = await fetchTableOfContents(wiringParams);
  if (!Array.isArray(toc) || !toc.length) {
    throw new Error(
      "The wiring table of contents is empty. Check the wiring parameters and try again."
    );
  }

  const saved = await saveEntireWiring(
    dir,
    params.workshop,
    wiringParams,
    toc,
    page,
    (done, total, label) => reporter.progress("wiring", done, total, label)
  );

  for (const item of saved) {
    inputs.push({ path: item.path, title: item.title });
  }

  reporter.log("info", `Saved ${saved.length} wiring PDFs.`);
}

async function finishBook(
  reporter: Reporter,
  dir: string,
  params: ManualParams,
  options: BuildOptions,
  inputs: PdfInput[],
  startedAt: number,
  failedPages: number
): Promise<BuildOutput> {
  if (!inputs.length) {
    throw new Error(
      "Nothing was downloaded, so there is no PDF to merge. Check the parameters and try again."
    );
  }

  // A TOC entry is not a page: one entry can make many pages, and some make
  // none. Count the real pages before the merge, so the cap is never guessed.
  const realPages = await countInputPages(inputs);
  if (realPages > MAX_PAGES) {
    throw overPageLimit(realPages);
  }

  reporter.progress(
    "merge",
    0,
    0,
    `Merging ${inputs.length} documents into one PDF...`
  );

  const title = (options.title || "").trim() || describeManual(params);
  const subject = [params.workshop.modelYear, params.workshop.bookTitle]
    .filter(Boolean)
    .join(" ");
  const scope = [
    options.workshop ? "Workshop Manual" : "",
    options.wiring ? "Wiring Diagrams" : "",
  ]
    .filter(Boolean)
    .join(" and ");

  const outPath = join(dir, "manual.pdf");
  const { pages } = await mergeManualPdfs(inputs, outPath, {
    title,
    subtitle: [subject, scope].filter(Boolean).join(" - "),
    note: "Downloaded for personal use. Ford service manual content is copyright Ford Motor Company. Do not share this file.",
  });

  if (pages > MAX_PAGES) {
    // Do not keep a manual that is over the cap.
    await rm(outPath, { force: true });
    throw overPageLimit(pages);
  }

  const info = await stat(outPath);
  reporter.log("info", `Merged PDF has ${pages} pages.`);

  return {
    filename: fileNameFor(title),
    bytes: info.size,
    pages,
    filePath: outPath,
    durationMs: Date.now() - startedAt,
    failedPages,
  };
}

async function buildBook(
  reporter: Reporter,
  dir: string,
  options: BuildOptions,
  runtime: BuildRuntime = productionRuntime
): Promise<BuildOutput> {
  const startedAt = Date.now();
  const params = sanitizeParams(options.params);
  const cookies = normalizeCookies(options.cookies);

  if (!cookies) {
    throw new Error(
      "Paste your PTS cookies in step 1, or build the sample manual instead."
    );
  }

  const problems = validateJob(params, {
    workshop: options.workshop,
    wiring: options.wiring,
  });
  if (problems.length) throw new Error(problems.join(" "));

  if (runtime.requiresChromium) {
    const status = chromiumStatus();
    if (!status.ready) throw new Error(status.hint);
  }

  const recordBase = recordingDirFromEnv();
  if (recordBase) {
    // One folder per build, so a later build never changes an old recording.
    const recordDir = await createRecordingFolder(recordBase);
    setRecordingFolder(recordDir);
    // No cookies or headers: only what the replay test needs.
    await writeRecordingMeta(recordDir, {
      title: options.title,
      workshop: options.workshop,
      wiring: options.wiring,
      testConnection: options.testConnection,
      params,
      createdAt: new Date().toISOString(),
    });
    reporter.log("info", `Saving PTS responses in ${recordDir}`);
  }

  await mkdir(join(dir, "pages"), { recursive: true });

  const { transformedCookies, processedCookieString } =
    transformCookieString(cookies);
  client.defaults.headers.Cookie = processedCookieString;

  reporter.progress("connect", 0, 0, "Opening a headless browser...");

  const browser = await runtime.launchBrowser();
  const inputs: PdfInput[] = [];
  let failedPages = 0;

  try {
    const context = await prepareContext(browser, transformedCookies, params);
    const page = await context.newPage();
    await page.route("FordEcat.jpg", (route) => route.abort());

    if (options.testConnection) {
      reporter.progress("connect", 0, 0, "Checking your PTS session...");
      try {
        const current = await page.goto(
          "https://www.fordtechservice.dealerconnection.com",
          { waitUntil: "load", timeout: 45000 }
        );
        void current;
      } catch (error) {
        throw new Error(
          `Could not reach PTS to check the session: ${errorMessage(
            error
          )}. Build the sample manual to try the app, or collect fresh cookies.`
        );
      }

      const currentUrl = page.url();
      if (currentUrl.includes("subscriptionExpired")) {
        throw new Error(
          "Your PTS subscription has expired. Renew it, or turn off the connection test under advanced parameters."
        );
      }
      if (
        !currentUrl.startsWith(
          "https://www.fordtechservice.dealerconnection.com"
        )
      ) {
        throw new Error(
          "PTS did not accept these cookies. Collect them again and try once more."
        );
      }
      reporter.log("info", "Signed in to PTS.");
    }

    if (options.workshop) {
      const year = parseInt(params.workshop.modelYear, 10);
      if (year >= 2003) {
        failedPages += await downloadModernWorkshop(
          reporter,
          dir,
          params,
          page,
          inputs
        );
      } else {
        failedPages += await downloadPre2003Workshop(
          reporter,
          dir,
          params,
          cookies,
          page,
          inputs
        );
      }
    }

    if (options.wiring) {
      await downloadWiring(reporter, dir, params, page, inputs);
    }
  } finally {
    await browser.close().catch(() => undefined);
  }

  return finishBook(
    reporter,
    dir,
    params,
    options,
    inputs,
    startedAt,
    failedPages
  );
}

/** One build, with its own recording folder when PTS_RECORD_DIR is set. */
export async function runBuild(
  reporter: Reporter,
  dir: string,
  options: BuildOptions,
  runtime: BuildRuntime = productionRuntime
): Promise<BuildOutput> {
  try {
    return await buildBook(reporter, dir, options, runtime);
  } finally {
    setRecordingFolder(null);
  }
}

export async function runDemo(
  reporter: Reporter,
  dir: string,
  title: string
): Promise<BuildOutput> {
  const startedAt = Date.now();
  const params = sanitizeParams({});
  const options: BuildOptions = {
    cookies: "",
    params,
    workshop: true,
    wiring: true,
    testConnection: false,
    title: title || "Sample Ford Service Manual",
  };
  const pagesDir = join(dir, "pages");
  await mkdir(pagesDir, { recursive: true });

  reporter.progress("connect", 0, 0, "Preparing the sample manual...");
  await new Promise((resolve) => setTimeout(resolve, 300));

  reporter.progress("catalog", 0, 0, "Writing sample sections...");
  const inputs = await createSampleSections(pagesDir, (done, total, label) => {
    reporter.progress("pages", done, total, label);
  });

  reporter.log("info", "Sample sections are ready.");

  return finishBook(reporter, dir, params, options, inputs, startedAt, 0);
}
