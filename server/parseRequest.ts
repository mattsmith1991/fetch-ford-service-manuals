/**
 * Parses a PTS request pasted from browser DevTools (cURL, raw URL or form
 * data) into the parameters the downloader needs, and normalizes cookies.
 */

export interface WorkshopParams {
  vehicleId: string;
  modelYear: string;
  channel: string;
  book: string;
  bookTitle: string;
  booktype: string;
  country: string;
  language: string;
  contentmarket: string;
  contentlanguage: string;
  languageOdysseyCode: string;
  searchNumber: string;
  Vid: string;
  byvin: string;
  marketGroup: string;
  WiringBookCode: string;
  WiringBookTitle: string;
}

export interface WiringParams {
  environment: string;
  bookType: string;
  languageCode: string;
}

export interface ManualParams {
  workshop: WorkshopParams;
  wiring: WiringParams;
  pre_2003: {
    alphabeticalIndexURL: string;
  };
}

export const DEFAULT_PARAMS: ManualParams = {
  workshop: {
    vehicleId: "",
    modelYear: "",
    channel: "9",
    book: "",
    bookTitle: "",
    booktype: "ody",
    country: "",
    language: "EN-US",
    contentmarket: "US",
    contentlanguage: "EN",
    languageOdysseyCode: "ENUSA",
    searchNumber: "0",
    Vid: "CZF",
    byvin: "NO",
    marketGroup: "NA",
    WiringBookCode: "",
    WiringBookTitle: "",
  },
  wiring: {
    environment: "",
    bookType: "svg",
    languageCode: "ENUSA",
  },
  pre_2003: {
    alphabeticalIndexURL: "",
  },
};

export const WORKSHOP_FIELDS: (keyof WorkshopParams)[] = [
  "vehicleId",
  "modelYear",
  "channel",
  "book",
  "bookTitle",
  "booktype",
  "country",
  "language",
  "contentmarket",
  "contentlanguage",
  "languageOdysseyCode",
  "searchNumber",
  "Vid",
  "byvin",
  "marketGroup",
  "WiringBookCode",
  "WiringBookTitle",
];

const WORKSHOP_KEY_MAP: { [lowerKey: string]: keyof WorkshopParams } = {
  vehicleid: "vehicleId",
  modelyear: "modelYear",
  channel: "channel",
  book: "book",
  booktitle: "bookTitle",
  booktype: "booktype",
  country: "country",
  language: "language",
  contentmarket: "contentmarket",
  contentlanguage: "contentlanguage",
  languageodysseycode: "languageOdysseyCode",
  searchnumber: "searchNumber",
  vid: "Vid",
  byvin: "byvin",
  marketgroup: "marketGroup",
  wiringbookcode: "WiringBookCode",
  wiringbooktitle: "WiringBookTitle",
};

export interface ParseSummary {
  year: string;
  model: string;
  vehicleId: string;
  book: string;
}

export interface ParseResult {
  ok: boolean;
  cookies: string | null;
  params: ManualParams;
  warnings: string[];
  summary: ParseSummary;
  error?: string;
}

export function normalizeCookies(raw: string): string {
  let value = String(raw || "")
    .replace(/\\\r?\n/g, " ")
    .replace(/\r?\n/g, " ")
    .trim();

  value = value.replace(/^cookie\s*:\s*/i, "").trim();

  if (
    (value.startsWith('"') && value.endsWith('"')) ||
    (value.startsWith("'") && value.endsWith("'"))
  ) {
    value = value.slice(1, -1);
  }

  return value
    .split(";")
    .map((part) => part.trim())
    .filter((part) => part.includes("="))
    .join("; ");
}

function emptySummary(): ParseSummary {
  return { year: "", model: "", vehicleId: "", book: "" };
}

function cloneDefaults(): ManualParams {
  return {
    workshop: { ...DEFAULT_PARAMS.workshop },
    wiring: { ...DEFAULT_PARAMS.wiring },
    pre_2003: { ...DEFAULT_PARAMS.pre_2003 },
  };
}

/** Turns unknown JSON into a full, string-only ManualParams object. */
export function sanitizeParams(input: any): ManualParams {
  const params = cloneDefaults();
  if (!input || typeof input !== "object") return params;

  const workshop = input.workshop;
  if (workshop && typeof workshop === "object") {
    for (const field of WORKSHOP_FIELDS) {
      const value = workshop[field];
      if (value !== undefined && value !== null) {
        params.workshop[field] = String(value).slice(0, 512);
      }
    }
  }

  const wiring = input.wiring;
  if (wiring && typeof wiring === "object") {
    for (const field of ["environment", "bookType", "languageCode"] as const) {
      const value = wiring[field];
      if (value !== undefined && value !== null) {
        params.wiring[field] = String(value).slice(0, 512);
      }
    }
  }

  const pre = input.pre_2003;
  if (pre && typeof pre === "object" && pre.alphabeticalIndexURL) {
    params.pre_2003.alphabeticalIndexURL = String(
      pre.alphabeticalIndexURL
    ).slice(0, 2000);
  }

  return params;
}

interface ParsedCurl {
  url?: string;
  headers: { [name: string]: string };
  body?: string;
  method?: string;
}

function tokenize(input: string): string[] {
  const source = input.replace(/\\\r?\n/g, " ");
  const tokens: string[] = [];
  let current = "";
  let quote: string | null = null;
  let started = false;

  for (let i = 0; i < source.length; i++) {
    const char = source[i];

    if (quote) {
      if (char === "\\" && quote === '"' && i + 1 < source.length) {
        current += source[++i];
      } else if (char === quote) {
        quote = null;
      } else {
        current += char;
      }
      continue;
    }

    if (char === "'" || char === '"') {
      quote = char;
      started = true;
      continue;
    }

    if (char === "$" && source[i + 1] === "'") {
      quote = "'";
      i++;
      started = true;
      continue;
    }

    if (/\s/.test(char)) {
      if (started || current) {
        tokens.push(current);
        current = "";
        started = false;
      }
      continue;
    }

    current += char;
    started = true;
  }

  if (started || current) tokens.push(current);
  return tokens;
}

function parseCurl(text: string): ParsedCurl {
  const result: ParsedCurl = { headers: {} };
  if (!/^\s*curl\b/i.test(text)) return result;

  const tokens = tokenize(text);
  const headerFlags = new Set(["-H", "--header"]);
  const bodyFlags = new Set([
    "-d",
    "--data",
    "--data-raw",
    "--data-binary",
    "--data-urlencode",
  ]);
  const methodFlags = new Set(["-X", "--request"]);

  for (let i = 1; i < tokens.length; i++) {
    const token = tokens[i];

    if (headerFlags.has(token) && i + 1 < tokens.length) {
      const header = tokens[++i];
      const separator = header.indexOf(":");
      if (separator > 0) {
        const name = header.slice(0, separator).trim();
        const value = header.slice(separator + 1).trim();
        result.headers[name] = value;
        result.headers[name.toLowerCase()] = value;
      }
      continue;
    }

    if (bodyFlags.has(token) && i + 1 < tokens.length) {
      result.body = tokens[++i];
      continue;
    }

    if (methodFlags.has(token) && i + 1 < tokens.length) {
      result.method = tokens[++i].toUpperCase();
      continue;
    }

    if (token === "--url" && i + 1 < tokens.length) {
      result.url = tokens[++i];
      continue;
    }

    if (!result.url && /^https?:\/\//i.test(token)) {
      result.url = token;
    }
  }

  return result;
}

function findUrl(text: string): string | undefined {
  const match = text.match(/https?:\/\/[^\s'"<>\\]+/);
  return match ? match[0] : undefined;
}

function safeUrl(value: string): URL | null {
  try {
    return new URL(value);
  } catch {
    return null;
  }
}

function extractFormBody(text: string): string | undefined {
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (
      /^[A-Za-z_][\w.]*=[^\s&]*(?:&[A-Za-z_][\w.]*=[^\s&]*)+$/.test(trimmed)
    ) {
      return trimmed;
    }
  }

  if (/^\s*\{[\s\S]*\}\s*$/.test(text)) {
    try {
      const json = JSON.parse(text);
      return new URLSearchParams(
        Object.entries(json).map(([key, value]) => [key, String(value)])
      ).toString();
    } catch {
      // not JSON
    }
  }

  // DevTools "Form Data" grid: one "key: value" pair per line
  const pairs: string[] = [];
  for (const line of text.split(/\r?\n/)) {
    const match = line.trim().match(/^([A-Za-z_][\w.]{1,40})\s*[:=]\s*(.*)$/);
    if (match && match[2].trim()) {
      pairs.push(
        `${encodeURIComponent(match[1])}=${encodeURIComponent(match[2].trim())}`
      );
    }
  }
  return pairs.length >= 2 ? pairs.join("&") : undefined;
}

export function parseRequestText(input: string): ParseResult {
  const text = String(input || "").trim();
  const params = cloneDefaults();
  const warnings: string[] = [];

  if (!text) {
    return {
      ok: false,
      error: "Paste the PTS request text first.",
      cookies: null,
      params,
      warnings,
      summary: emptySummary(),
    };
  }

  const curl = parseCurl(text);
  let url = curl.url || findUrl(text);
  let body = curl.body || extractFormBody(text);

  let cookies: string | null = null;
  for (const [name, value] of Object.entries(curl.headers)) {
    if (name.toLowerCase() === "cookie") {
      cookies = normalizeCookies(value);
      break;
    }
  }
  if (!cookies) {
    const cookieLine = text.match(/^cookie\s*:\s*(.+)$/im);
    if (cookieLine) cookies = normalizeCookies(cookieLine[1]);
  }

  if (!url) {
    return {
      ok: false,
      error:
        "Could not find a PTS URL in the pasted text. Copy the request as cURL from DevTools.",
      cookies,
      params,
      warnings,
      summary: emptySummary(),
    };
  }

  const parsedUrl = safeUrl(url);
  const query: { [key: string]: string } = {};
  if (parsedUrl) {
    parsedUrl.searchParams.forEach((value, key) => {
      query[key] = value;
    });
  }

  const data: { [key: string]: string } = {};
  if (body) {
    body.split("&").forEach((part) => {
      const separator = part.indexOf("=");
      if (separator > 0) {
        const key = decodeURIComponent(
          part.slice(0, separator).replace(/\+/g, " ")
        );
        const value = decodeURIComponent(
          part.slice(separator + 1).replace(/\+/g, " ")
        );
        data[key] = value;
      }
    });
  }

  const urlPath = parsedUrl ? parsedUrl.pathname.toLowerCase() : "";
  const isWiring =
    urlPath.includes("/wiring/") ||
    "environment" in data ||
    "bookType" in data ||
    "languageCode" in data;

  const lookup: { [key: string]: string } = { ...query, ...data };
  let applied = 0;

  for (const [key, raw] of Object.entries(lookup)) {
    const value = String(raw || "").trim();
    if (!value) continue;

    const lower = key.toLowerCase();

    if (isWiring) {
      if (lower === "book") {
        params.workshop.WiringBookCode = value;
        applied++;
        continue;
      }
      if (lower === "booktitle") {
        params.workshop.WiringBookTitle = value;
        applied++;
        continue;
      }
      if (lower === "environment") {
        params.wiring.environment = value;
        applied++;
        continue;
      }
      if (lower === "booktype") {
        params.wiring.bookType = value;
        applied++;
        continue;
      }
      if (lower === "languagecode") {
        params.wiring.languageCode = value;
        applied++;
        continue;
      }
    }

    const field = WORKSHOP_KEY_MAP[lower];
    if (field) {
      params.workshop[field] = value;
      applied++;
    }
  }

  // vehicleId can also come from the TreeAndCover URL itself
  if (!params.workshop.vehicleId && parsedUrl) {
    const match = parsedUrl.pathname.match(/~WS[A-Z0-9]*\/(\d{2,})\/?$/i);
    if (match) {
      params.workshop.vehicleId = match[1];
      applied++;
    }
  }

  if (
    !params.wiring.languageCode ||
    params.wiring.languageCode === DEFAULT_PARAMS.wiring.languageCode
  ) {
    if (params.workshop.languageOdysseyCode) {
      params.wiring.languageCode = params.workshop.languageOdysseyCode;
    }
  }

  if (!cookies) {
    warnings.push("No cookies found. Paste your PTS cookie string in step 1.");
  }
  if (isWiring) {
    warnings.push(
      "This looks like a wiring request. Vehicle details (year, book) come from the Workshop request."
    );
  }
  if (!params.workshop.modelYear) {
    warnings.push(
      "Model year is missing. Fill it in below so the app picks the right downloader."
    );
  }
  if (!params.workshop.WiringBookCode || !params.wiring.environment) {
    warnings.push(
      "Wiring details are incomplete. Wiring diagrams may fail to download."
    );
  }
  if (
    params.workshop.modelYear &&
    parseInt(params.workshop.modelYear, 10) < 2003
  ) {
    warnings.push(
      "This is a pre-2003 vehicle. Set the alphabetical index URL under advanced parameters."
    );
  }

  const summary: ParseSummary = {
    year: params.workshop.modelYear,
    model: params.workshop.bookTitle,
    vehicleId: params.workshop.vehicleId,
    book: params.workshop.book,
  };

  if (!applied) {
    return {
      ok: false,
      error: "No vehicle parameters were found in the pasted text.",
      cookies,
      params,
      warnings,
      summary,
    };
  }

  return { ok: true, cookies, params, warnings, summary };
}

export function validateJob(
  params: ManualParams,
  options: { workshop: boolean; wiring: boolean }
): string[] {
  const errors: string[] = [];
  const workshop = params.workshop;

  if (!options.workshop && !options.wiring) {
    errors.push(
      "Select at least one part to download: workshop manual or wiring diagrams."
    );
  }

  const yearKnown = /^\d{4}$/.test(workshop.modelYear);
  if (!yearKnown) {
    errors.push("Model year must be 4 digits, for example 2022.");
  }
  const isModern = yearKnown && parseInt(workshop.modelYear, 10) >= 2003;

  if (options.workshop) {
    if (isModern) {
      if (!workshop.vehicleId) errors.push("Vehicle ID is missing.");
      if (!workshop.book) errors.push("Book code is missing.");
      if (!workshop.bookTitle) errors.push("Book title is missing.");
    } else if (
      yearKnown &&
      !/^https?:\/\//i.test(params.pre_2003.alphabeticalIndexURL)
    ) {
      errors.push(
        "For a pre-2003 vehicle, paste the alphabetical index URL under advanced parameters."
      );
    }
  }

  if (options.wiring) {
    if (!workshop.vehicleId)
      errors.push("Vehicle ID is missing for the wiring diagrams.");
    if (!workshop.WiringBookCode)
      errors.push("Wiring book code is missing (WiringBookCode).");
    if (!params.wiring.environment)
      errors.push("Wiring environment is missing (wiring.environment).");
  }

  return errors;
}

export function describeManual(params: ManualParams): string {
  const year = params.workshop.modelYear || "Vehicle";
  const title =
    params.workshop.bookTitle || params.workshop.book || "Service manual";
  if (title.toLowerCase().includes(String(year).toLowerCase()))
    return `${title} Service Manual`;
  return `${year} ${title} Service Manual`;
}
