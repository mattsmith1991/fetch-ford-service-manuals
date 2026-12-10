import { strict as assert } from "assert";
import { mkdtempSync } from "fs";
import { readFile } from "fs/promises";
import { tmpdir } from "os";
import { join } from "path";
import {
  PDFArray,
  PDFDict,
  PDFDocument,
  PDFHexString,
  PDFName,
  PDFRef,
} from "pdf-lib";
import { createSampleSections, mergeManualPdfs } from "../server/pdf";

/**
 * Guards the merged PDF: every section must keep its bookmark and its
 * clickable contents row. Run with `npm test`.
 */

const EXPECTED = [
  { title: "100-00 General Information", page: 3 },
  { title: "303-01 Engine", page: 5 },
  { title: "Wiring Diagrams", page: 7 },
];
const SAMPLE_PAGES = 8;
const MARGIN = 56;
const ROW_HEIGHT = 14;

function pageNumberOf(pageRefs: string[], ref: PDFRef, what: string): number {
  const index = pageRefs.indexOf(ref.toString());
  assert.notEqual(
    index,
    -1,
    `${what} points at a page that is not in the document`
  );
  return index + 1;
}

function destinationOf(dict: PDFDict, what: string) {
  const dest = dict.lookup(PDFName.of("Dest"), PDFArray);
  const target = dest.get(0);
  assert.ok(target instanceof PDFRef, `${what} has no page in its destination`);
  const fit = dest.get(1);
  assert.equal(
    fit?.toString(),
    "/Fit",
    `${what} does not use the /Fit destination`
  );
  return target as PDFRef;
}

async function main() {
  const dir = mkdtempSync(join(tmpdir(), "pdf-outline-"));
  const inputs = await createSampleSections(dir);
  const outPath = join(dir, "merged.pdf");
  const { pages } = await mergeManualPdfs(inputs, outPath, {
    title: "Outline Check",
  });

  const doc = await PDFDocument.load(await readFile(outPath));
  const pageRefs = doc.getPages().map((page) => page.ref.toString());

  assert.equal(pages, SAMPLE_PAGES, "merge did not report every page");
  assert.equal(
    doc.getPageCount(),
    SAMPLE_PAGES,
    "merged PDF has the wrong page count"
  );

  /* ------------------------------- bookmarks ------------------------------ */

  assert.equal(
    doc.catalog.get(PDFName.of("PageMode"))?.toString(),
    "/UseOutlines",
    "the reader does not open with the bookmark panel"
  );

  const root = doc.catalog.lookup(PDFName.of("Outlines"), PDFDict);
  assert.equal(
    root.get(PDFName.of("Count"))?.toString(),
    String(EXPECTED.length),
    "outline count does not match the section count"
  );

  const bookmarks: { title: string; page: number; ref: PDFRef }[] = [];
  let node: PDFDict | undefined = root.lookup(PDFName.of("First"), PDFDict);
  let guard = 0;
  while (node) {
    assert.ok(guard++ < 200, "outline chain is too long; it may loop");
    const title = node.lookup(PDFName.of("Title"), PDFHexString).decodeText();
    const target = destinationOf(node, `bookmark "${title}"`);
    bookmarks.push({
      title,
      page: pageNumberOf(pageRefs, target, `bookmark "${title}"`),
      ref: target,
    });
    const next = node.get(PDFName.of("Next"));
    node = next ? doc.context.lookup(next, PDFDict) : undefined;
  }

  assert.equal(bookmarks.length, EXPECTED.length, "wrong number of bookmarks");
  const firstRef = root.get(PDFName.of("First"))?.toString();
  const lastRef = root.get(PDFName.of("Last"))?.toString();
  assert.ok(firstRef && lastRef, "outline has no First/Last entry");

  EXPECTED.forEach((expected, index) => {
    const bookmark = bookmarks[index];
    assert.equal(
      bookmark.title,
      expected.title,
      `bookmark ${index + 1} has the wrong title`
    );
    assert.equal(
      bookmark.page,
      expected.page,
      `bookmark "${expected.title}" goes to the wrong page`
    );
  });

  /* ---------------------------- contents links ---------------------------- */

  const tocPage = doc.getPage(1);
  const tocPageNumber = 2;
  const tocHeight = tocPage.getSize().height;
  const tocWidth = tocPage.getSize().width;
  const annots = tocPage.node.Annots();
  const annotRefs = annots ? annots.asArray() : [];

  const links = annotRefs.map((ref) => {
    const annot = doc.context.lookup(ref, PDFDict);
    assert.equal(
      annot.get(PDFName.of("Subtype"))?.toString(),
      "/Link",
      "a contents annotation is not a link"
    );
    const target = destinationOf(annot, "contents row");
    const rect = annot.lookup(PDFName.of("Rect"), PDFArray);
    const box = [0, 1, 2, 3].map((i) => Number(rect.get(i)?.toString()));
    return { page: pageNumberOf(pageRefs, target, "contents row"), box };
  });

  assert.equal(
    links.length,
    EXPECTED.length,
    "wrong number of clickable contents rows"
  );

  links.forEach((link, index) => {
    const expected = EXPECTED[index];
    assert.equal(
      link.page,
      expected.page,
      `contents row ${index + 1} goes to the wrong page`
    );
    assert.equal(
      link.page,
      bookmarks[index].page,
      `contents row ${index + 1} and its bookmark go to different pages`
    );

    const [left, bottom, right, top] = link.box;
    assert.ok(
      Math.abs(left - MARGIN) < 0.5,
      `contents row ${index + 1} does not start at the margin`
    );
    assert.ok(
      Math.abs(right - (tocWidth - MARGIN)) < 0.5,
      `contents row ${index + 1} does not reach the right margin`
    );
    assert.ok(
      Math.abs(top - bottom - ROW_HEIGHT) < 0.5,
      `contents row ${index + 1} is not ${ROW_HEIGHT} pt high`
    );
    assert.ok(
      top <= tocHeight && bottom >= 0,
      `contents row ${index + 1} is outside the contents page`
    );
  });

  for (let index = 1; index < links.length; index++) {
    assert.ok(
      links[index].box[3] < links[index - 1].box[1],
      `contents rows ${index} and ${index + 1} overlap`
    );
  }

  const coverLinks = doc.getPage(0).node.Annots();
  assert.equal(
    coverLinks ? coverLinks.size() : 0,
    0,
    "the cover page should not have links"
  );

  console.log(
    `PDF OUTLINE AND CONTENTS LINKS OK (${pages} pages, ${bookmarks.length} bookmarks, ${links.length} links)`
  );
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
