# Ford Manual Studio

A web app that pulls the full Ford service manual for your vehicle and saves it
as **one PDF** — with a cover, a table of contents and page numbers.

It is a friendly front end for the
[fetch-ford-service-manuals](https://github.com/iamtheyammer/fetch-ford-service-manuals)
engine: a Node server downloads every workshop page and every wiring diagram
through a headless browser, then merges them with `pdf-lib`.

> These manuals are copyrighted by Ford. Use them for your own vehicle and do
> not share them.

## Quick start

Requirements: Node 18 or newer, and a Ford PTS subscription for live manuals.

```bash
npm install
npx playwright install chromium   # the PDF engine
npm start                         # http://localhost:3000
```

Open <http://localhost:3000>.

Click **Build a sample manual** to try the full flow without a subscription.
The sample uses made-up content and shows you exactly what the merged PDF looks
like: cover, contents, workshop pages and landscape wiring pages.

## Build a real manual

1. **Connect to PTS.** Sign in to PTS and open the *Wiring* tab for your
   vehicle. Open DevTools, go to *Network* and reload the page. Open the
   `TableofContent` request, then open *Headers* › *Request Headers* and copy
   the value of `Cookie`. Paste only the value in step 1; do not include
   `Cookie:`.
2. **Auto-fill from PTS.** In DevTools, right-click the
   `TreeAndCover/workshop/...` request and choose *Copy → Copy as cURL*. Paste it
   in step 1b and press **Fill vehicle details**. The app reads the vehicle ID,
   year, book codes, wiring codes and title from the request.
   - Prefer to type the values? Open **Manual parameters (advanced)** and fill
     the workshop, wiring and pre-2003 fields.
3. **Choose your manual.** Set the title, then pick the workshop manual, the
   wiring diagrams, or both.
4. **Build.** The build log streams live. Each page is printed to PDF, then
   everything is merged. A large manual can take 15 minutes or more. You can
   reload the page: the app reconnects to the running build. A server restart
   stops the build, and the app shows it as stopped. The address keeps the build
   id (`?job=…`), so you can copy the link and open the same finished build on
   another device on the same server. The link keeps working after the build
   leaves memory, as long as the job folder stays in `.jobs`.
5. **Download PDF.** One file, ready to read offline.

### Free manual from a link

Have a direct PDF link to a free manual? Paste it in **Free manual PDF link**
in step 2. The app downloads that PDF and saves it as one file. It does not
need PTS cookies, and the workshop and wiring choices are ignored while the
link is set. The PDF is saved as it is; the app does not add a cover or
contents to it.

Use only a manual you have the right to download. Ford publishes free owner's
manuals at <https://www.ford.com/support/owner-manuals-details/>.

Some sites block server downloads. If the link returns HTTP 403, open it in
your browser and use a direct link that works, or choose another free source.
The PDF must be 120 MB or smaller and have 8000 pages or fewer.

### Vehicles made before 2003

Pre-2003 manuals have no tree. The app uses the alphabetical index instead:

1. In PTS, right-click *Alphabetical Index* and copy the link address.
2. Put the URL in **Advanced → Pre-2003 → Alphabetical index URL**.
3. Set the model year to the real year, then build.

### Wiring environment

The wiring environment comes from the wiring `TableOfContents` request. If the
wiring download fails, paste that request as cURL too, or set
`wiring.environment` by hand under advanced parameters.

## What you get

- `Workshop pages` in the original PTS order, with their section names.
- `Wiring diagrams` in landscape, including connector views.
- A merged PDF: cover, contents where each row is a clickable link to its
  section, a bookmark for every section (the PDF outline), page numbers, and a
  footer on text pages.
- A free manual from a link is saved as it is, with no cover or contents added.
- Failed pages are listed in the build log and skipped, so one bad request does
  not throw away the whole download.

Files stay in `.jobs/<job id>/` until you delete them. The download route reads
the saved PDF from that folder, so a copied link still works after 25 newer
builds or a server restart. Cookies are only kept in memory for the build and
are never written to disk.

One manual can have at most 8000 pages, the `maxPages` value in `/api/status`.
The build stops a known catalogue that is already over the cap, counts the real
pages before it merges, and removes a merged PDF that is still too large. For a
bigger book, build the workshop manual and the wiring diagrams separately.

## API

The UI uses a small JSON API, so you can script it too:

| Method | Path | Purpose |
| --- | --- | --- |
| `GET` | `/api/status` | Engine status and the page limit |
| `POST` | `/api/connection/test` | `{cookies}` — check the PTS session |
| `POST` | `/api/request/parse` | `{text}` — read a pasted cURL or form body |
| `POST` | `/api/jobs` | Start a PTS build, or pull a free PDF with `freePdfUrl` |
| `GET` | `/api/jobs/:id` | Job snapshot |
| `GET` | `/api/jobs/:id/events` | Server-Sent Events progress stream |
| `GET` | `/api/jobs/:id/download` | The merged PDF |
| `POST` | `/api/demo` | Build the sample manual |

## CLI (unchanged)

The original command-line tool is still there:

```bash
npm run cli -- -c templates/params.json -s templates/cookieString.txt -o ./manuals
```

See the old instructions in the repo history for how to collect
`templates/params.json` and `templates/cookieString.txt`.

## Troubleshooting

- **"Chromium is not installed"** — run `npx playwright install chromium`, then
  restart the app. The sample manual does not use a browser, so it still works.
- **"PTS did not accept these cookies"** — collect the cookies again. Use Chrome
  or Chromium; in Firefox, turn on *Raw* before you copy.
- **"The workshop table of contents is empty"** — the vehicle parameters are
  wrong or the subscription has expired. Test the connection first.
- **A build is over the page limit or runs out of memory** — one manual can
  have 8000 pages. Build the workshop manual and the wiring diagrams
  separately.
- **"The site refused the download (HTTP 403)"** — the site blocks server
  downloads. Open the link in your browser, or use another direct PDF link.

## Development

```bash
npm run typecheck   # TypeScript, strict
npm test            # PDF bookmarks, saved-PDF downloads, replayed live build
npm run format      # Prettier
```

- `server/index.ts` — HTTP server, JSON API, SSE.
- `server/build.ts` — browser session, downloads, merge orchestration.
- `server/pdf.ts` — cover, contents, page numbers, merge, sample content.
- `server/parseRequest.ts` — cURL/form parsing and parameter validation.
- `src/` — the original PTS downloader (workshop, wiring, pre-2003).
- `app/` — static frontend (no build step).

### Replay the live PTS path

`npm test` runs the live build path against recorded PTS responses. It needs
no subscription, cookies or Chromium. The test builds a small PTS-shaped sample
recording.

To check a real build, record one session, then replay it:

```bash
PTS_RECORD_DIR=.recordings/f150 npm start
# Build a manual, then stop the server.
PTS_REPLAY_DIR=.recordings/f150/<build folder> npm test
```

Each build writes a new folder under `PTS_RECORD_DIR`, so a later build never
changes an older recording. The build log shows the folder path. A recording
holds the manual text and the build parameters, but no cookies. `.recordings/`
is ignored by git. Keep a recording private. Each response is keyed by method,
URL and request body, so a skipped page cannot shift the others. The replay
replaces the browser, so page rendering is not checked.

MIT licensed.
