import {
  isBasicPage,
  isConnectors,
  isLocIndex,
  isPage,
  WiringFetchParams,
  WiringTableOfContentsEntry,
} from "./fetchTableOfContents";
import { mkdir, writeFile } from "fs/promises";
import { basename, join } from "path";
import { Page } from "playwright";
import { FetchManualPageParams } from "../workshop/fetchManualPage";
import savePage, { WiringFetchPageParams } from "./savePage";
import saveConnector from "./saveConnector";
import { saveLocIndex } from "./saveLocIndex";

export interface SavedWiringPage {
  path: string;
  title: string;
}

export default async function saveEntireWiring(
  path: string,
  fetchManualParams: FetchManualPageParams,
  fetchWiringParams: WiringFetchParams,
  toc: WiringTableOfContentsEntry[],
  browserPage: Page,
  onProgress?: (done: number, total: number, label: string) => void
): Promise<SavedWiringPage[]> {
  const saved: SavedWiringPage[] = [];
  const wiringPath = join(path, "Wiring");
  try {
    await mkdir(wiringPath);
  } catch (e: any) {
    if (e.code !== "EEXIST") {
      throw e;
    }
  }

  // so that it doesn't create a Connector Views folder if the book is basic
  let connectorPath = wiringPath;
  if (fetchWiringParams.bookType !== "basic") {
    try {
      connectorPath = join(wiringPath, "Connector Views");
      await mkdir(connectorPath);
    } catch (e: any) {
      if (e.code !== "EEXIST") {
        throw e;
      }
    }
  }

  await writeFile(join(wiringPath, "toc.json"), JSON.stringify(toc, null, 2));

  for (let i = 0; i < toc.length; i++) {
    const doc = toc[i];
    onProgress?.(i, toc.length, `Wiring: ${doc.Title}`);

    const sanitizedTitle = doc.Title.replace(/\//g, "-");

    // Create a folder for each section in the TOC
    const sectionPath = join(wiringPath, sanitizedTitle);
    try {
      await mkdir(sectionPath);
    } catch (e: any) {
      if (e.code !== "EEXIST") {
        throw e;
      }
    }

    const wiringFetchParams: WiringFetchPageParams = {
      ...fetchWiringParams,
      vehicleId: fetchManualParams.vehicleId,
      country: fetchManualParams.country,
    };

    if (isPage(doc) || isBasicPage(doc)) {
      const pdfs = await savePage(
        wiringFetchParams,
        doc,
        browserPage,
        sectionPath
      );
      pdfs.forEach((pdf) =>
        saved.push({
          path: pdf,
          title: `${sanitizedTitle} - ${basename(pdf, ".pdf")}`,
        })
      );
    } else if (isConnectors(doc)) {
      const pdfs = await saveConnector(
        wiringFetchParams,
        doc,
        browserPage,
        connectorPath
      );
      pdfs.forEach((pdf) =>
        saved.push({
          path: pdf,
          title: `Connector Views - ${basename(pdf, ".pdf")}`,
        })
      );
    } else if (isLocIndex(doc)) {
      await saveLocIndex(wiringFetchParams, doc, connectorPath);
    } else {
      console.error(`Unrecognized wiring page type ${doc.Type}`, doc);
    }
  }

  return saved;
}
