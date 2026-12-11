import axios from "axios";
import { lookup } from "dns/promises";
import { isIP } from "net";
import { rm, stat, writeFile } from "fs/promises";
import { basename, join } from "path";
import { PDFDocument } from "pdf-lib";

import { sanitizeName } from "../src/utils";
import type { Reporter } from "./build";
import type { BuildOutput } from "./jobs";
import { MAX_PAGES, overPageLimit } from "./limits";

/** The largest free PDF the app will pull. */
const MAX_BYTES = 120 * 1024 * 1024;
const MAX_REDIRECTS = 3;
const DOWNLOAD_TIMEOUT_MS = 60000;

export interface FreeManualOptions {
  /** Tests use a local server. Never set this from the HTTP route. */
  allowPrivateHosts?: boolean;
}

function badUrl(message: string): Error {
  return new Error(message);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function errorStatus(error: unknown): number | null {
  const response = (error as { response?: { status?: unknown } } | null)
    ?.response;
  return response && typeof response.status === "number"
    ? response.status
    : null;
}

function errorCode(error: unknown): string {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === "string" ? code : "";
}

function privateIpv4(address: string): boolean {
  const parts = address.split(".").map(Number);
  if (
    parts.length !== 4 ||
    parts.some((part) => !Number.isInteger(part) || part < 0 || part > 255)
  ) {
    return true;
  }

  const [a, b] = parts;
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && (b === 0 || b === 168)) return true;
  if (a === 198 && (b === 18 || b === 19 || b === 51)) return true;
  if (a === 203 && b === 0) return true;
  return a >= 224;
}

function privateIpv6(address: string): boolean {
  const value = address.toLowerCase();
  if (value === "::" || value === "::1") return true;
  // IPv4-mapped and IPv4-compatible forms can hide a private IPv4 address.
  if (value.startsWith("::")) return true;
  if (value.startsWith("fc") || value.startsWith("fd")) return true;
  if (
    value.startsWith("fe8") ||
    value.startsWith("fe9") ||
    value.startsWith("fea") ||
    value.startsWith("feb")
  ) {
    return true;
  }
  if (
    value.startsWith("ff") ||
    value.startsWith("2001:db8") ||
    value.startsWith("2002:") ||
    value.startsWith("64:ff9b:")
  ) {
    return true;
  }
  return false;
}

/** Only public http(s) links are allowed, so the server cannot be probed. */
async function publicUrl(
  raw: string,
  options: FreeManualOptions
): Promise<URL> {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw badUrl(
      "That is not a valid link. Paste the full PDF link, starting with https://."
    );
  }

  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw badUrl("The link must start with http:// or https://.");
  }
  if (url.username || url.password) {
    throw badUrl("The link must not include a user name or password.");
  }
  if (options.allowPrivateHosts) return url;

  const host = url.hostname
    .replace(/^\[|\]$/g, "")
    .replace(/\.$/, "")
    .toLowerCase();
  if (
    !host ||
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host.endsWith(".local")
  ) {
    throw badUrl("The link must use a public web address.");
  }

  let addresses: string[];
  if (isIP(host)) {
    addresses = [host];
  } else {
    try {
      addresses = (await lookup(host, { all: true })).map(
        (address) => address.address
      );
    } catch {
      throw badUrl("Could not find that web address. Check the link.");
    }
  }

  if (!addresses.length) {
    throw badUrl("Could not find that web address. Check the link.");
  }
  for (const address of addresses) {
    const family = isIP(address);
    if (
      (family === 4 && privateIpv4(address)) ||
      (family === 6 && privateIpv6(address))
    ) {
      throw badUrl(
        "The link points to a local or private address. Use a public link."
      );
    }
  }

  return url;
}

function downloadError(error: unknown): Error {
  const status = errorStatus(error);
  if (status === 401 || status === 403) {
    return badUrl(
      `The site refused the download (HTTP ${status}). It may block server downloads. ` +
        "Open the link in your browser and use a direct link that works, or choose another free source."
    );
  }
  if (status === 404) {
    return badUrl("The link returned 404. Check the URL.");
  }
  if (status) {
    return badUrl(`The link returned HTTP ${status}. Check the URL.`);
  }
  if (errorCode(error) === "ECONNABORTED") {
    return badUrl(
      "The download took too long. Try again or use a smaller PDF."
    );
  }
  if (errorCode(error) === "ERR_FR_MAX_CONTENT_LENGTH_EXCEEDED") {
    return badUrl(
      `The PDF is larger than ${Math.floor(MAX_BYTES / 1024 / 1024)} MB.`
    );
  }
  return badUrl(`Could not download the PDF: ${errorMessage(error)}`);
}

async function fetchPdf(url: URL, options: FreeManualOptions): Promise<Buffer> {
  let current = url;

  for (let redirects = 0; redirects <= MAX_REDIRECTS; redirects++) {
    let response;
    try {
      response = await axios.get(current.toString(), {
        responseType: "arraybuffer",
        maxRedirects: 0,
        timeout: DOWNLOAD_TIMEOUT_MS,
        maxContentLength: MAX_BYTES,
        maxBodyLength: MAX_BYTES,
        validateStatus: (status) => status >= 200 && status < 400,
        headers: {
          "User-Agent": "Ford Manual Studio/2.0",
          Accept: "application/pdf,*/*",
        },
      });
    } catch (error) {
      throw downloadError(error);
    }

    if (response.status >= 300 && response.status < 400) {
      const location = String(response.headers.location || "");
      if (!location) {
        throw badUrl("The link redirected without a new address.");
      }
      current = await publicUrl(new URL(location, current).toString(), options);
      continue;
    }

    if (response.status !== 200) {
      throw badUrl(`The link returned HTTP ${response.status}. Check the URL.`);
    }

    const data = Buffer.from(response.data);
    if (data.length > MAX_BYTES) {
      throw badUrl(
        `The PDF is larger than ${Math.floor(MAX_BYTES / 1024 / 1024)} MB.`
      );
    }
    if (!data.subarray(0, 1024).includes(Buffer.from("%PDF-"))) {
      throw badUrl("That link is not a PDF. Copy the direct PDF link.");
    }
    return data;
  }

  throw badUrl("The link redirected too many times.");
}

function freeFileName(title: string, url: URL): string {
  let fromUrl = basename(url.pathname);
  try {
    fromUrl = decodeURIComponent(fromUrl);
  } catch {
    // Keep the encoded name.
  }
  const raw =
    String(title || "").trim() ||
    fromUrl.replace(/\.pdf$/i, "") ||
    "Free Vehicle Manual";
  const cleaned = sanitizeName(raw).replace(/\s+/g, " ").trim().slice(0, 90);
  return `${cleaned || "Free Vehicle Manual"}.pdf`;
}

/** Pull one public PDF and return it as the job's finished manual. */
export async function runFreeManual(
  reporter: Reporter,
  dir: string,
  rawUrl: string,
  title: string,
  options: FreeManualOptions = {}
): Promise<BuildOutput> {
  const startedAt = Date.now();
  reporter.progress("free", 0, 0, "Checking the free manual link...");

  const trimmed = String(rawUrl || "").trim();
  if (!trimmed) {
    throw badUrl("Paste a free manual PDF link first.");
  }

  const url = await publicUrl(trimmed, options);
  reporter.progress("free", 0, 1, "Downloading the free manual PDF...");
  reporter.log("info", `Downloading the PDF from ${url.hostname}...`);

  const data = await fetchPdf(url, options);
  const filePath = join(dir, "manual.pdf");
  await writeFile(filePath, data);

  reporter.progress("free", 1, 1, "Checking the PDF...");
  let pages: number;
  try {
    const doc = await PDFDocument.load(data, { ignoreEncryption: true });
    pages = doc.getPageCount();
  } catch {
    await rm(filePath, { force: true });
    throw badUrl("The file is not a readable PDF.");
  }

  if (pages < 1) {
    await rm(filePath, { force: true });
    throw badUrl("The PDF has no pages.");
  }
  if (pages > MAX_PAGES) {
    await rm(filePath, { force: true });
    throw overPageLimit(pages);
  }

  const info = await stat(filePath);
  const filename = freeFileName(title, url);
  reporter.log("info", `Free manual saved: ${pages} pages.`);
  reporter.progress("free", 1, 1, "Free manual ready.");

  return {
    filename,
    bytes: info.size,
    pages,
    filePath,
    durationMs: Date.now() - startedAt,
    failedPages: 0,
  };
}
