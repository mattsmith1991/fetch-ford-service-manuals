import { readFile, writeFile } from "fs/promises";
import { join } from "path";
import {
  PDFDocument,
  PDFFont,
  PDFHexString,
  PDFName,
  PDFNumber,
  PDFPage,
  StandardFonts,
  rgb,
} from "pdf-lib";

const INK = rgb(0.08, 0.1, 0.12);
const MUTED = rgb(0.38, 0.43, 0.48);
const ACCENT = rgb(0.09, 0.31, 0.72);
const LINE = rgb(0.82, 0.85, 0.88);
const WHITE = rgb(1, 1, 1);
const A4_PORTRAIT: [number, number] = [595.28, 841.89];

export interface PdfInput {
  path: string;
  title: string;
}

export interface MergeMeta {
  title: string;
  subtitle?: string;
  note?: string;
}

/** Standard PDF fonts only support WinAnsi, so replace anything else. */
function safeText(value: string): string {
  return String(value || "")
    .replace(/[\u2018\u2019\u201A\u201B]/g, "'")
    .replace(/[\u201C\u201D\u201E\u201F]/g, '"')
    .replace(/[\u2013\u2014\u2212]/g, "-")
    .replace(/[\u2026]/g, "...")
    .replace(/[\u2022\u25CF]/g, "-")
    .replace(/[\u2192]/g, "->")
    .replace(/[\u2190]/g, "<-")
    .replace(/[\u00A0]/g, " ")
    .replace(/[\u0080-\u009F]/g, "-")
    .replace(/[^\x20-\x7E\xA1-\xFF]/g, "?")
    .replace(/\s+/g, " ")
    .trim();
}

function wrap(
  font: PDFFont,
  text: string,
  size: number,
  maxWidth: number
): string[] {
  const words = safeText(text).split(" ").filter(Boolean);
  const lines: string[] = [];
  let current = "";

  for (const word of words) {
    const next = current ? `${current} ${word}` : word;
    if (font.widthOfTextAtSize(next, size) <= maxWidth) {
      current = next;
    } else {
      if (current) lines.push(current);
      current = word;
    }
  }

  if (current) lines.push(current);
  return lines.length ? lines : [""];
}

function truncate(
  font: PDFFont,
  text: string,
  size: number,
  maxWidth: number
): string {
  let value = safeText(text);
  if (font.widthOfTextAtSize(value, size) <= maxWidth) return value;
  while (
    value.length > 3 &&
    font.widthOfTextAtSize(`${value}...`, size) > maxWidth
  ) {
    value = value.slice(0, -1);
  }
  return `${value.trim()}...`;
}

function drawParagraph(
  page: PDFPage,
  font: PDFFont,
  text: string,
  options: {
    x: number;
    y: number;
    size: number;
    maxWidth: number;
    lineHeight?: number;
    color?: ReturnType<typeof rgb>;
  }
): number {
  const { x, maxWidth, size } = options;
  const lineHeight = options.lineHeight ?? size * 1.5;
  let y = options.y;

  for (const line of wrap(font, text, size, maxWidth)) {
    page.drawText(line, { x, y, size, font, color: options.color ?? INK });
    y -= lineHeight;
  }

  return y;
}

async function drawCover(
  page: PDFPage,
  font: PDFFont,
  bold: PDFFont,
  meta: MergeMeta
): Promise<void> {
  const { width, height } = page.getSize();

  page.drawRectangle({
    x: 0,
    y: height - 12,
    width,
    height: 12,
    color: ACCENT,
  });
  page.drawText("FORD MANUAL STUDIO", {
    x: 56,
    y: height - 72,
    size: 10,
    font: bold,
    color: MUTED,
  });

  let y = height - 168;
  for (const line of wrap(bold, meta.title, 30, width - 112)) {
    page.drawText(line, { x: 56, y, size: 30, font: bold, color: INK });
    y -= 38;
  }

  if (meta.subtitle) {
    y -= 6;
    y = drawParagraph(page, font, meta.subtitle, {
      x: 56,
      y,
      size: 13,
      maxWidth: width - 112,
      color: MUTED,
    });
  }

  page.drawRectangle({
    x: 56,
    y: height / 2 + 40,
    width: 64,
    height: 3,
    color: ACCENT,
  });

  drawParagraph(
    page,
    font,
    meta.note ||
      "Downloaded for personal use. Ford service manual content is copyright Ford Motor Company.",
    {
      x: 56,
      y: height / 2 + 10,
      size: 9.5,
      maxWidth: width - 112,
      color: MUTED,
    }
  );

  page.drawText(`Generated ${new Date().toISOString().slice(0, 10)}`, {
    x: 56,
    y: 64,
    size: 9,
    font,
    color: MUTED,
  });
}

function drawContentsPage(
  page: PDFPage,
  font: PDFFont,
  bold: PDFFont,
  rows: { title: string; page: number | null; pageIndex: number | null }[],
  options: { first: boolean; pageLabel: string }
): { pageIndex: number; y: number }[] {
  const { width, height } = page.getSize();
  let y = height - 88;
  const links: { pageIndex: number; y: number }[] = [];

  if (options.first) {
    page.drawText("Contents", { x: 56, y, size: 22, font: bold, color: INK });
    y -= 22;
    page.drawText(options.pageLabel, {
      x: 56,
      y,
      size: 9.5,
      font,
      color: MUTED,
    });
    y -= 26;
    page.drawRectangle({
      x: 56,
      y,
      width: width - 112,
      height: 1,
      color: LINE,
    });
    y -= 26;
  }

  for (const row of rows) {
    const label = truncate(font, row.title, 9.5, width - 160);
    page.drawText(label, { x: 56, y, size: 9.5, font, color: INK });
    if (row.page !== null) {
      const number = String(row.page);
      const numberWidth = font.widthOfTextAtSize(number, 9.5);
      page.drawText(number, {
        x: width - 56 - numberWidth,
        y,
        size: 9.5,
        font,
        color: MUTED,
      });
    }
    if (row.pageIndex !== null) links.push({ pageIndex: row.pageIndex, y });
    y -= 16;
  }

  return links;
}

/** A link annotation that covers a whole contents row, so the row is clickable. */
function addContentsLink(
  doc: PDFDocument,
  page: PDFPage,
  link: { pageIndex: number; y: number }
): void {
  const context = doc.context;
  const { width } = page.getSize();
  const target = doc.getPage(link.pageIndex).ref;
  const annot = context.obj({
    Type: PDFName.of("Annot"),
    Subtype: PDFName.of("Link"),
    Rect: context.obj([
      PDFNumber.of(56),
      PDFNumber.of(link.y - 3),
      PDFNumber.of(width - 56),
      PDFNumber.of(link.y + 11),
    ]),
    Border: context.obj([PDFNumber.of(0), PDFNumber.of(0), PDFNumber.of(0)]),
    Dest: context.obj([target, PDFName.of("Fit")]),
  });
  page.node.addAnnot(context.register(annot));
}

/**
 * pdf-lib has no outline API, so write the /Outlines tree by hand.
 * Each section becomes a top-level bookmark that jumps to its first page.
 */
function addOutline(
  doc: PDFDocument,
  entries: { title: string; pageIndex: number }[]
): void {
  if (!entries.length) return;

  const context = doc.context;
  const rootRef = context.nextRef();
  const itemRefs = entries.map(() => context.nextRef());

  entries.forEach((entry, index) => {
    const pageRef = doc.getPage(entry.pageIndex).ref;
    const item = context.obj({
      Title: PDFHexString.fromText(safeText(entry.title)),
      Parent: rootRef,
      Dest: context.obj([pageRef, PDFName.of("Fit")]),
    });
    if (index > 0) item.set(PDFName.of("Prev"), itemRefs[index - 1]);
    if (index < entries.length - 1)
      item.set(PDFName.of("Next"), itemRefs[index + 1]);
    context.assign(itemRefs[index], item);
  });

  context.assign(
    rootRef,
    context.obj({
      Type: PDFName.of("Outlines"),
      First: itemRefs[0],
      Last: itemRefs[itemRefs.length - 1],
      Count: PDFNumber.of(entries.length),
    })
  );

  doc.catalog.set(PDFName.of("Outlines"), rootRef);
  doc.catalog.set(PDFName.of("PageMode"), PDFName.of("UseOutlines"));
}

export async function mergeManualPdfs(
  inputs: PdfInput[],
  outPath: string,
  meta: MergeMeta
): Promise<{ pages: number }> {
  const out = await PDFDocument.create();
  const font = await out.embedFont(StandardFonts.Helvetica);
  const bold = await out.embedFont(StandardFonts.HelveticaBold);

  const cover = out.addPage(A4_PORTRAIT);
  await drawCover(cover, font, bold, meta);

  const rowsPerPage = 44;
  const tocPages = Math.max(1, Math.ceil(inputs.length / rowsPerPage));
  for (let i = 0; i < tocPages; i++) {
    out.insertPage(1 + i, A4_PORTRAIT);
  }

  const contentStart = 1 + tocPages + 1;
  const startPages: (number | null)[] = [];
  let contentCount = 0;
  let skipped = 0;

  for (const input of inputs) {
    try {
      const bytes = await readFile(input.path);
      const source = await PDFDocument.load(bytes, { ignoreEncryption: true });
      const copied = await out.copyPages(source, source.getPageIndices());
      startPages.push(contentStart + contentCount);
      for (const page of copied) {
        out.addPage(page);
        contentCount++;
      }
    } catch {
      startPages.push(null);
      skipped++;
    }
  }

  for (let i = 0; i < tocPages; i++) {
    const rows = inputs
      .slice(i * rowsPerPage, (i + 1) * rowsPerPage)
      .map((input, index) => {
        const start = startPages[i * rowsPerPage + index] ?? null;
        return {
          title: input.title,
          page: start,
          pageIndex: start === null ? null : start - 1,
        };
      });

    const tocPage = out.getPage(1 + i);
    const links = drawContentsPage(tocPage, font, bold, rows, {
      first: i === 0,
      pageLabel: `${inputs.length} sections, ${contentCount} pages`,
    });
    for (const link of links) addContentsLink(out, tocPage, link);
  }

  const contentPages = out.getPages().slice(1 + tocPages);
  contentPages.forEach((page, index) => {
    const { width, height } = page.getSize();
    // wiring diagrams are landscape; keep them clean
    if (width > height) return;
    const pageNumber = String(index + 1);
    const labelWidth = font.widthOfTextAtSize(pageNumber, 8.5);
    page.drawText(pageNumber, {
      x: (width - labelWidth) / 2,
      y: 26,
      size: 8.5,
      font,
      color: MUTED,
    });
    page.drawText(truncate(font, meta.title, 7.5, width - 160), {
      x: 56,
      y: 26,
      size: 7.5,
      font,
      color: MUTED,
    });
  });

  addOutline(
    out,
    inputs.flatMap((input, index) => {
      const start = startPages[index];
      return start === null
        ? []
        : [{ title: input.title, pageIndex: start - 1 }];
    })
  );

  out.setTitle(safeText(meta.title));
  out.setAuthor("Ford Manual Studio");
  out.setCreator("Ford Manual Studio");
  out.setProducer("Ford Manual Studio");
  out.setCreationDate(new Date());

  await writeFile(outPath, await out.save());
  return { pages: out.getPageCount() + skipped * 0 };
}

/** Real pages in every input that can be read. A bad file adds no pages. */
export async function countInputPages(inputs: PdfInput[]): Promise<number> {
  let pages = 0;
  for (const input of inputs) {
    try {
      const bytes = await readFile(input.path);
      const source = await PDFDocument.load(bytes, { ignoreEncryption: true });
      pages += source.getPageCount();
    } catch {
      // mergeManualPdfs skips the same file, so it adds no pages.
    }
  }
  return pages;
}

/* ------------------------------- sample book ------------------------------ */

interface SampleSection {
  title: string;
  pages: SamplePage[];
}

interface SamplePage {
  heading: string;
  intro: string;
  body: string[];
  bullets?: string[];
  table?: { head: string[]; rows: string[][] };
  diagram?: boolean;
}

const SAMPLE_SECTIONS: SampleSection[] = [
  {
    title: "100-00 General Information",
    pages: [
      {
        heading: "About this manual",
        intro:
          "This sample shows how Ford Manual Studio turns a set of service manual pages into one bookmarked PDF.",
        body: [
          "Every page of the real manual is downloaded from Ford PTS, printed to PDF, then merged in order with a cover and a table of contents.",
          "The sample contains made-up text so you can try the download flow without a PTS subscription.",
        ],
        bullets: [
          "Workshop manual pages in their original order",
          "Wiring diagrams, connector views and connector locations",
          "One PDF with a cover, a contents list and page numbers",
        ],
      },
      {
        heading: "How to use this manual",
        intro: "Sections follow the Ford service manual numbering.",
        body: [
          "The first group of digits is the section group, for example 303 for engine systems. The second group is the section number.",
          "Use the contents page to jump to a section. Every entry shows the page in this PDF.",
        ],
        table: {
          head: ["Group", "Covers"],
          rows: [
            ["100-00", "General information"],
            ["303-01", "Engine"],
            ["Wiring", "Power distribution and grounds"],
          ],
        },
      },
    ],
  },
  {
    title: "303-01 Engine",
    pages: [
      {
        heading: "Engine specifications",
        intro: "Sample specifications for a twin-turbo V6.",
        body: [
          "Always check the specification for your exact engine and model year before you start work.",
        ],
        table: {
          head: ["Item", "Specification"],
          rows: [
            ["Displacement", "3.5 L"],
            ["Firing order", "1-4-2-5-3-6"],
            ["Oil capacity", "5.7 L"],
            ["Spark plug gap", "0.9 mm"],
          ],
        },
      },
      {
        heading: "Engine removal",
        intro: "Sample procedure. Use the real manual for your vehicle.",
        body: [
          "Disconnect the battery ground cable before you open the engine bay.",
          "Drain the cooling system into a clean container.",
          "Remove the intake air tube and the engine cover.",
          "Support the engine, then remove the engine mount nuts.",
        ],
        bullets: [
          "Use a lifting eye on both sides of the engine.",
          "Note the position of every hose before you remove it.",
          "Use new fasteners where the manual says so.",
        ],
      },
    ],
  },
  {
    title: "Wiring Diagrams",
    pages: [
      {
        heading: "Power distribution",
        intro: "Sample wiring diagram, drawn in landscape.",
        body: [
          "Battery power flows through the high-current fuses to the body control module and the fuse box.",
        ],
        diagram: true,
      },
      {
        heading: "Grounds",
        intro: "Sample ground points.",
        body: [
          "Ground points are shown with the grid reference used in the connector location views.",
        ],
        diagram: true,
      },
    ],
  },
];

function samplePage(doc: PDFDocument, title: string) {
  return doc.addPage(A4_PORTRAIT);
}

function pageHeader(
  page: PDFPage,
  font: PDFFont,
  bold: PDFFont,
  section: string,
  heading: string
): number {
  const { width, height } = page.getSize();
  page.drawRectangle({ x: 0, y: height - 8, width, height: 8, color: ACCENT });
  page.drawText("SAMPLE DOCUMENT", {
    x: 56,
    y: height - 52,
    size: 8.5,
    font: bold,
    color: MUTED,
  });
  page.drawText(safeText(section), {
    x: 56,
    y: height - 68,
    size: 8.5,
    font,
    color: MUTED,
  });
  let y = height - 120;
  for (const line of wrap(bold, heading, 22, width - 112)) {
    page.drawText(line, { x: 56, y, size: 22, font: bold, color: INK });
    y -= 28;
  }
  page.drawRectangle({ x: 56, y, width: width - 112, height: 1, color: LINE });
  return y - 28;
}

function drawBodyCopy(
  page: PDFPage,
  font: PDFFont,
  bold: PDFFont,
  sample: SamplePage,
  y: number
): void {
  const { width } = page.getSize();
  y = drawParagraph(page, font, sample.intro, {
    x: 56,
    y,
    size: 11.5,
    maxWidth: width - 112,
  });
  y -= 10;

  for (const paragraph of sample.body) {
    y = drawParagraph(page, font, paragraph, {
      x: 56,
      y,
      size: 10.5,
      maxWidth: width - 112,
    });
    y -= 8;
  }

  if (sample.bullets) {
    for (const bullet of sample.bullets) {
      page.drawCircle({ x: 62, y: y + 3.5, size: 1.6, color: ACCENT });
      y = drawParagraph(page, font, bullet, {
        x: 74,
        y,
        size: 10.5,
        maxWidth: width - 142,
      });
      y -= 4;
    }
  }

  if (sample.table) {
    const columns = sample.table.head.length;
    const columnWidth = (width - 112) / columns;
    y -= 8;
    sample.table.head.forEach((cell, index) => {
      page.drawText(truncate(bold, cell, 10, columnWidth - 12), {
        x: 56 + columnWidth * index,
        y,
        size: 10,
        font: bold,
        color: INK,
      });
    });
    y -= 14;
    page.drawRectangle({
      x: 56,
      y,
      width: width - 112,
      height: 1,
      color: LINE,
    });
    y -= 18;
    for (const row of sample.table.rows) {
      row.forEach((cell, index) => {
        page.drawText(truncate(font, cell, 9.5, columnWidth - 12), {
          x: 56 + columnWidth * index,
          y,
          size: 9.5,
          font,
          color: INK,
        });
      });
      y -= 18;
    }
  }
}

function drawDiagram(page: PDFPage, font: PDFFont, bold: PDFFont): void {
  const { width, height } = page.getSize();
  page.drawText("Power distribution - sample schematic", {
    x: 40,
    y: height - 48,
    size: 15,
    font: bold,
    color: INK,
  });

  const boxes = [
    { x: 60, y: 360, w: 130, h: 70, label: "Battery" },
    { x: 250, y: 360, w: 170, h: 70, label: "High current fuse box" },
    { x: 480, y: 360, w: 140, h: 70, label: "Body control module" },
    { x: 480, y: 210, w: 140, h: 70, label: "Fuse box" },
    { x: 250, y: 210, w: 170, h: 70, label: "Engine control module" },
    { x: 60, y: 210, w: 130, h: 70, label: "Ground G101" },
  ];

  for (const box of boxes) {
    page.drawRectangle({
      x: box.x,
      y: box.y,
      width: box.w,
      height: box.h,
      borderColor: INK,
      borderWidth: 1.2,
      color: rgb(0.97, 0.98, 0.99),
    });
    const lines = wrap(bold, box.label, 9.5, box.w - 16);
    let textY = box.y + box.h / 2 + (lines.length * 12) / 2 - 10;
    for (const line of lines) {
      page.drawText(line, {
        x: box.x + 8,
        y: textY,
        size: 9.5,
        font: bold,
        color: INK,
      });
      textY -= 12;
    }
  }

  const wires: [number, number, number, number, string][] = [
    [190, 395, 250, 395, "B+ 4.0"],
    [420, 395, 480, 395, "C1"],
    [550, 360, 550, 280, "C2"],
    [480, 245, 420, 245, "C3"],
    [250, 245, 190, 245, "GND"],
    [550, 210, 550, 140, "G101"],
  ];

  for (const [x1, y1, x2, y2, label] of wires) {
    page.drawLine({
      start: { x: x1, y: y1 },
      end: { x: x2, y: y2 },
      thickness: 1.6,
      color: ACCENT,
    });
    page.drawText(label, {
      x: (x1 + x2) / 2 - 8,
      y: (y1 + y2) / 2 + 4,
      size: 7.5,
      font,
      color: MUTED,
    });
  }

  page.drawText("Sample page. Real diagrams come from Ford PTS.", {
    x: 40,
    y: 48,
    size: 8.5,
    font,
    color: MUTED,
  });
}

export async function createSampleSections(
  pagesDir: string,
  onProgress?: (done: number, total: number, label: string) => void
): Promise<PdfInput[]> {
  const inputs: PdfInput[] = [];
  const total = SAMPLE_SECTIONS.reduce(
    (sum, section) => sum + section.pages.length,
    0
  );
  let done = 0;

  for (let s = 0; s < SAMPLE_SECTIONS.length; s++) {
    const section = SAMPLE_SECTIONS[s];
    const doc = await PDFDocument.create();
    const font = await doc.embedFont(StandardFonts.Helvetica);
    const bold = await doc.embedFont(StandardFonts.HelveticaBold);

    for (const sample of section.pages) {
      onProgress?.(done, total, `${section.title} - ${sample.heading}`);
      const page = sample.diagram
        ? doc.addPage([841.89, 595.28])
        : samplePage(doc, section.title);

      if (sample.diagram) {
        drawDiagram(page, font, bold);
      } else {
        const y = pageHeader(page, font, bold, section.title, sample.heading);
        drawBodyCopy(page, font, bold, sample, y);
        const { height, width } = page.getSize();
        page.drawRectangle({
          x: 56,
          y: 44,
          width: width - 112,
          height: 1,
          color: LINE,
        });
        page.drawText("Sample document generated by Ford Manual Studio", {
          x: 56,
          y: 30,
          size: 8,
          font,
          color: MUTED,
        });
        void height;
      }
      done++;
    }

    const path = join(pagesDir, `sample-${String(s + 1).padStart(2, "0")}.pdf`);
    await writeFile(path, await doc.save());
    inputs.push({ path, title: section.title });
  }

  return inputs;
}
