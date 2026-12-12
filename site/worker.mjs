import catalog from "./catalog.mjs";

const READER_BASE = "https://r.jina.ai/";
const PDF_LINK =
  /https?:\/\/(?:www\.)?fordservicecontent\.com\/[^\s)"'<>]+\.pdf/gi;
const CACHE_LIMIT = 100;

const cache = new Map();

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function json(body, status, headers) {
  return new Response(JSON.stringify(body), {
    status: status || 200,
    headers: Object.assign(
      {
        "Content-Type": "application/json; charset=utf-8",
        "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff",
      },
      headers || {}
    ),
  });
}

async function readJson(request) {
  const text = await request.text();
  if (text.length > 4096) {
    throw new HttpError(413, "Request body is too large.");
  }
  if (!text.trim()) return {};
  try {
    return JSON.parse(text);
  } catch {
    throw new HttpError(400, "Request body is not valid JSON.");
  }
}

/** The model and year list from Ford's public owner-manual library. */
function ownerManualModels() {
  return catalog.models.map((model) => ({
    name: model.name,
    years: model.years.map((entry) => entry.year),
  }));
}

/** The exact Ford page for one model and year, or null when Ford has none. */
function findCatalogEntry(year, model) {
  const found = catalog.models.find((entry) => entry.name === model);
  if (!found) return null;
  return found.years.find((entry) => entry.year === year) || null;
}

function pdfLinks(text) {
  const links = [];
  for (const match of text.matchAll(PDF_LINK)) {
    const url = match[0].replace(/[.,;]+$/, "");
    if (!links.includes(url)) links.push(url);
  }
  return links;
}

/**
 * Pick the owner's manual PDF from a Ford owner-manual page. The page has an
 * Owner's Manual section, then warranty and other guides. Use the first PDF in
 * that section; fall back to a filename that looks like an owner's manual.
 */
function parseOwnerManualPage(text) {
  const heading = /^##\s+Owner[’']s Manual\s*$/m.exec(text);
  if (heading) {
    const rest = text.slice(heading.index + heading[0].length);
    const next = /^##\s+/m.exec(rest);
    const section = next ? rest.slice(0, next.index) : rest;
    const links = pdfLinks(section).filter((url) => !isBadPdf(url));
    const good = links.find((url) => isGoodPdf(url));
    if (good) return good;
    if (links.length) return links[0];
  }

  return pdfLinks(text).find((url) => isGoodPdf(url) && !isBadPdf(url)) || null;
}

function readerError(status) {
  if (status === 429 || status >= 500) {
    return new HttpError(
      502,
      "The free manual lookup is busy. Wait a minute, then try again."
    );
  }
  if (status === 401 || status === 403) {
    return new HttpError(
      502,
      "The free manual lookup was refused. Try again later."
    );
  }
  if (status === 404) {
    return new HttpError(
      502,
      "Ford has no owner-manual page for that year and vehicle. Try another year."
    );
  }
  return new HttpError(
    502,
    "The free manual lookup returned HTTP " + status + ". Try again."
  );
}

/** Clean a PDF URL from HTML or JSON escaping. */
function cleanPdfUrl(raw) {
  return raw.replace(/\\\//g, "/").replace(/&amp;/g, "&");
}

function isBadPdf(url) {
  const name = url.split("/").pop() || "";
  return /supplement|warranty|quick|tire|safety|roadside|maintenance|natural.?gas|ngn|rq\d|consumer|mfm|user.?guide/i.test(
    name
  );
}

function isGoodPdf(url) {
  return /owner.?manual|owners.?manual|_om_|-om-|og\d|\d{2}[a-z]{2,5}om\d/i.test(
    url
  );
}

/** The Ford owner's manual PDF from the page HTML. */
function parseOwnerManualHtml(html) {
  const anchors = [];
  for (const match of html.matchAll(/<a\b[^>]*>/gi)) {
    const tag = match[0];
    const hrefMatch = /href=["']([^"']+\.pdf[^"']*)["']/i.exec(tag);
    if (!hrefMatch) continue;
    const ariaMatch = /aria-label=["']([^"']*)["']/i.exec(tag);
    const textMatch = />([^<]*)</.exec(
      html.slice(match.index + tag.length, match.index + tag.length + 300)
    );
    anchors.push({
      href: cleanPdfUrl(hrefMatch[1]),
      label:
        (ariaMatch ? ariaMatch[1] : "") + " " + (textMatch ? textMatch[1] : ""),
    });
  }

  const isOwner = (label) =>
    /owner[’']s manual/i.test(label) &&
    !/supplement|warranty|quick|tire|safety|roadside|maintenance|guide/i.test(
      label
    );
  const owner =
    anchors.find(
      (anchor) =>
        isOwner(anchor.label) &&
        isGoodPdf(anchor.href) &&
        !isBadPdf(anchor.href)
    ) ||
    anchors.find((anchor) => isOwner(anchor.label) && !isBadPdf(anchor.href));
  if (owner) return owner.href;

  const byFile = anchors.find(
    (anchor) => isGoodPdf(anchor.href) && !isBadPdf(anchor.href)
  );
  if (byFile) return byFile.href;

  // The raw page may hold the links in a JSON payload, not in <a> tags.
  // Prefer the "Owner's Manual Printing N" label, then any owner label.
  const pdfPattern =
    /https?:\\?\/\\?\/(?:www\.)?fordservicecontent\.com\\?\/[^"'<>\s]+?\.pdf/gi;
  const labels = Array.from(
    html.matchAll(/Owner[’']s Manual(?: Printing)?/gi)
  );
  const ordered = labels
    .filter((match) => /Printing/i.test(match[0]))
    .concat(labels.filter((match) => !/Printing/i.test(match[0])));
  for (const match of ordered) {
    const window = html.slice(match.index, match.index + 8000);
    const pdfs = Array.from(window.matchAll(pdfPattern)).map((entry) =>
      cleanPdfUrl(entry[0])
    );
    const good = pdfs.find((url) => isGoodPdf(url) && !isBadPdf(url));
    if (good) return good;
  }

  const all = Array.from(html.matchAll(pdfPattern)).map((match) =>
    cleanPdfUrl(match[0])
  );
  return all.find((url) => isGoodPdf(url) && !isBadPdf(url)) || null;
}

/** Read Ford's public page and return its owner's manual. */
async function findOwnerManual(year, model, env) {
  const entry = findCatalogEntry(year, model);
  if (!entry) {
    throw new HttpError(400, "Pick a model year and vehicle from the list.");
  }

  const key = year + ":" + model;
  const cached = cache.get(key);
  if (cached) return cached;

  const pageUrl = "https://www.ford.com" + entry.url;

  // Ford's public page has the PDF links in its HTML. Cloudflare can read it
  // directly, so try that first. This avoids the shared reader limit.
  let url = null;
  for (let attempt = 0; attempt < 2 && !url; attempt++) {
    if (attempt > 0) {
      await new Promise((resolve) => setTimeout(resolve, 700));
    }
    try {
      const page = await fetch(pageUrl, {
        headers: {
          "User-Agent":
            "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36",
          Accept:
            "text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8",
          "Accept-Language": "en-US,en;q=0.9",
        },
        redirect: "follow",
      });
      if (page.ok) {
        url = parseOwnerManualHtml(await page.text());
      }
    } catch {
      /* try again, then fall back to Jina Reader */
    }
  }

  // Fallback: Jina Reader. Recent Ford pages load the manual list with
  // JavaScript, so the direct HTML can be only an app shell with no PDF.
  // The reader renders the page and finds the link.
  if (!url) {
    const readerUrl = READER_BASE + pageUrl;
    const headers = {
      Accept: "text/plain",
      "X-Return-Format": "markdown",
      "X-Timeout": "30",
      "User-Agent": "Ford Free Manual Finder/1.0",
    };
    if (env && env.JINA_API_KEY) {
      headers.Authorization = "Bearer " + env.JINA_API_KEY;
    }

    let response;
    try {
      response = await fetch(readerUrl, { headers, redirect: "follow" });
      // Anonymous Jina calls are limited per shared Cloudflare address. One
      // short retry can clear a burst; a key avoids the shared limit entirely.
      if (
        (response.status === 429 || response.status >= 500) &&
        !headers.Authorization
      ) {
        await new Promise((resolve) => setTimeout(resolve, 1500));
        response = await fetch(readerUrl, { headers, redirect: "follow" });
      }
    } catch {
      throw new HttpError(
        502,
        "Could not read Ford's owner-manual page. Try again."
      );
    }

    if (!response.ok) {
      throw readerError(response.status);
    }

    url = parseOwnerManualPage(await response.text());
  }

  if (!url) {
    throw new HttpError(
      502,
      "Ford has no free owner's manual PDF for that year and vehicle. Try another year, or open Ford's page and paste a direct link."
    );
  }

  const result = { url, title: year + " Ford " + model + " Owner's Manual" };
  cache.set(key, result);
  if (cache.size > CACHE_LIMIT) {
    const oldest = cache.keys().next().value;
    if (oldest) cache.delete(oldest);
  }
  return result;
}

async function findRoute(request, env) {
  try {
    const body = await readJson(request);
    const year = String(body.year || "")
      .trim()
      .slice(0, 8);
    const model = String(body.model || "")
      .trim()
      .slice(0, 80);
    if (!findCatalogEntry(year, model)) {
      return json({ error: "Pick a model year and vehicle from the list." }, 400);
    }
    return json(await findOwnerManual(year, model, env), 200);
  } catch (error) {
    const status = error instanceof HttpError ? error.status : 500;
    const message =
      error instanceof Error ? error.message : "The lookup failed.";
    return json({ error: message }, status);
  }
}

async function assetResponse(request, env) {
  const response = await env.ASSETS.fetch(request);
  const headers = new Headers(response.headers);
  headers.set("X-Content-Type-Options", "nosniff");
  headers.set("Referrer-Policy", "strict-origin-when-cross-origin");
  headers.set("X-Frame-Options", "DENY");
  headers.set(
    "Content-Security-Policy",
    "default-src 'self'; img-src 'self' data:; style-src 'self'; script-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'self'; frame-src https://www.allcarmanuals.com https://lemon-manuals.la https://carmanualshub.com; frame-ancestors 'none'"
  );
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (url.pathname === "/api/free-manual/models" && request.method === "GET") {
      return json({ models: ownerManualModels() }, 200, {
        "Cache-Control": "public, max-age=3600",
      });
    }

    if (url.pathname === "/api/free-manual/find" && request.method === "POST") {
      return findRoute(request, env);
    }

    if (url.pathname === "/api/status" && request.method === "GET") {
      return json({ app: "Ford Free Manual Finder", version: "1.0.0", maxPages: 8000 });
    }

    if (url.pathname.startsWith("/api/")) {
      return json({ error: "Not found." }, 404);
    }

    return assetResponse(request, env);
  },
};
