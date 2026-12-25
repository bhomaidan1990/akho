import { createRequire } from "node:module";
import path from "node:path";
import { runInNewContext } from "node:vm";

import {
  ContinueError,
  ContinueErrorReason,
} from "@continuedev/shared/util/errors";
import { getUriPathBasename } from "@continuedev/shared/util/uri";
import type {
  PDFDocumentProxy,
  PDFPageProxy,
} from "pdfjs-dist/legacy/build/pdf.mjs";

import type { ContextItem, ContinueConfig, IDE, ILLM } from "../..";
import { getModelByRole } from "../../config/util";
import { modelSupportsImages } from "../../llm/autodetect";
import { countTokensAsync } from "../../llm/countTokens";
import type { ResolvedPath } from "../../util/pathResolver";
import { escapeLiteralForRegex } from "../../util/regexValidator";
import { halfOfContextTokens } from "./readFileLimit";

export const MAX_PDF_BYTES = 100 * 1024 * 1024;
export const RENDERED_PAGES_PER_CALL = 3;
const RENDERED_PAGE_LONG_SIDE_PX = 1024;

export function seesImages(model: ILLM | null | undefined): model is ILLM {
  return (
    !!model &&
    modelSupportsImages(
      model.providerName,
      model.model,
      model.title,
      model.capabilities,
    )
  );
}

export function hasPdfExtension(filepath: string): boolean {
  return /\.pdf$/i.test(filepath);
}

function pdfjsAssetDir(): string {
  return process.env.NODE_ENV === "test"
    ? path.dirname(
        createRequire(path.join(process.cwd(), "package.json")).resolve(
          "pdfjs-dist/package.json",
        ),
      )
    : path.join(__dirname, "pdfjs");
}

async function loadPdfjs() {
  const [pdfjs, worker] = await Promise.all([
    import("pdfjs-dist/legacy/build/pdf.mjs"),
    // @ts-expect-error
    import("pdfjs-dist/legacy/build/pdf.worker.mjs"),
  ]);
  (globalThis as { pdfjsWorker?: unknown }).pdfjsWorker = worker;
  return pdfjs;
}

async function pageText(page: PDFPageProxy): Promise<string> {
  const { items } = await page.getTextContent();
  return items
    .map((item) => ("str" in item ? item.str + (item.hasEOL ? "\n" : "") : ""))
    .join("")
    .trim();
}

async function renderPageAsJpeg(page: PDFPageProxy): Promise<string> {
  const { createCanvas } = await import("@napi-rs/canvas");
  const unscaled = page.getViewport({ scale: 1 });
  const viewport = page.getViewport({
    scale:
      RENDERED_PAGE_LONG_SIDE_PX / Math.max(unscaled.width, unscaled.height),
  });
  const canvas = createCanvas(
    Math.ceil(viewport.width),
    Math.ceil(viewport.height),
  );
  await page.render({
    canvas: canvas as unknown as HTMLCanvasElement,
    viewport,
  }).promise;
  return `data:image/jpeg;base64,${canvas.toBuffer("image/jpeg", 80).toString("base64")}`;
}

async function withPdf<T>(
  ide: IDE,
  uri: string,
  use: (doc: PDFDocumentProxy) => Promise<T>,
): Promise<T> {
  if (!ide.readFileBinary) {
    throw new Error("Reading PDF files is not available in this app.");
  }
  return openPdf(await ide.readFileBinary(uri, MAX_PDF_BYTES), use);
}

async function openPdf<T>(
  data: Uint8Array,
  use: (doc: PDFDocumentProxy) => Promise<T>,
): Promise<T> {
  const pdfjs = await loadPdfjs();
  const assets = pdfjsAssetDir();
  const loadingTask = pdfjs.getDocument({
    data: new Uint8Array(data),
    verbosity: pdfjs.VerbosityLevel.ERRORS,
    cMapUrl: path.join(assets, "cmaps") + path.sep,
    cMapPacked: true,
    standardFontDataUrl: path.join(assets, "standard_fonts") + path.sep,
    wasmUrl: path.join(assets, "wasm") + path.sep,
  });
  try {
    return await use(await loadingTask.promise);
  } finally {
    await loadingTask.destroy();
  }
}

export function readPdfText(data: Uint8Array): Promise<string> {
  return openPdf(data, async (doc) => {
    const pages: string[] = [];
    for (let pageNumber = 1; pageNumber <= doc.numPages; pageNumber++) {
      const text = await pageText(await doc.getPage(pageNumber));
      if (text) {
        pages.push(`--- Page ${pageNumber} ---\n${text}`);
      }
    }
    return pages.join("\n\n");
  });
}

export function readPdfPageImage(
  ide: IDE,
  resolvedPath: ResolvedPath,
  pageNumber: number | undefined,
): Promise<ContextItem[]> {
  return withPdf(ide, resolvedPath.uri, async (doc) => {
    const pageCount = doc.numPages;
    const displayPath = resolvedPath.displayPath;
    if (pageNumber === undefined || pageNumber < 1 || pageNumber > pageCount) {
      throw new Error(
        `"${displayPath}" is a PDF with ${pageCount} pages: pass page, a number from 1 to ${pageCount}, to choose the page to see.`,
      );
    }
    return [
      {
        name: `${getUriPathBasename(resolvedPath.uri)} page ${pageNumber}`,
        description: `${displayPath} (page ${pageNumber} of ${pageCount})`,
        content: `Page ${pageNumber} of ${pageCount} of ${displayPath} is attached below as image input: you can see it now. Base your answer on what is visibly on the page.`,
        imageUrl: await renderPageAsJpeg(await doc.getPage(pageNumber)),
        uri: { type: "file", value: resolvedPath.uri },
      },
    ];
  });
}

export function readPdfPages(
  ide: IDE,
  resolvedPath: Pick<ResolvedPath, "uri" | "displayPath">,
  config: ContinueConfig,
  firstPage: number,
  lastPage?: number,
  attachImages = true,
): Promise<ContextItem[]> {
  const model = config.selectedModelByRole.chat;
  return withPdf(ide, resolvedPath.uri, async (doc) => {
    const pageCount = doc.numPages;
    const name = getUriPathBasename(resolvedPath.uri);
    const displayPath = resolvedPath.displayPath;
    if (firstPage > pageCount) {
      throw new Error(
        `"${displayPath}" has ${pageCount} pages; page ${firstPage} does not exist.`,
      );
    }
    const vision = attachImages && seesImages(model);
    const described =
      !vision &&
      (seesImages(model) ||
        seesImages(getModelByRole(config, "imageDescription")));
    const tokenLimit = model ? await halfOfContextTokens(model) : Infinity;
    const sections: string[] = [];
    const images: ContextItem[] = [];
    let tokens = 0;
    let textPages = 0;
    let shownLast = firstPage - 1;
    for (
      let pageNumber = firstPage;
      pageNumber <= Math.min(lastPage ?? pageCount, pageCount);
      pageNumber++
    ) {
      const page = await doc.getPage(pageNumber);
      const text = await pageText(page);
      if (!text && vision && images.length === RENDERED_PAGES_PER_CALL) {
        break;
      }
      const section =
        `--- Page ${pageNumber} ---\n` +
        (text ||
          (vision
            ? "[Scanned page without text: its image is attached below.]"
            : described
              ? `[Scanned page without text: to see it, call read_image with this filepath and "page": ${pageNumber}.]`
              : "[Scanned page without text: reading it needs a vision-capable model.]"));
      const sectionTokens = model
        ? await countTokensAsync(section, model.model)
        : 0;
      if (tokens + sectionTokens > tokenLimit) {
        if (sections.length > 0) {
          break;
        }
        throw new ContinueError(
          ContinueErrorReason.FileTooLarge,
          `Page ${pageNumber} of ${displayPath} is too large (${sectionTokens} tokens vs ${tokenLimit} token limit). Try another approach`,
        );
      }
      if (text) {
        textPages++;
      } else if (vision) {
        images.push({
          name: `${name} page ${pageNumber}`,
          description: `${displayPath} (page ${pageNumber})`,
          content: "",
          imageUrl: await renderPageAsJpeg(page),
          uri: { type: "file", value: resolvedPath.uri },
        });
      }
      sections.push(section);
      tokens += sectionTokens;
      shownLast = pageNumber;
    }
    if (!vision && !described && textPages === 0) {
      throw new Error(
        `"${displayPath}" has no text layer on pages ${firstPage}-${shownLast} (it is a scanned PDF with ${pageCount} pages). Reading it needs a vision-capable chat model; switch to one and read the file again.`,
      );
    }
    const footer =
      shownLast < pageCount
        ? `[Showing pages ${firstPage}-${shownLast} of ${pageCount}. To read on, call read_file_range with this filepath, startLine ${shownLast + 1} and endLine ${pageCount}: for a PDF, startLine and endLine are page numbers. To find a word in the whole PDF, call grep_search with this filepath.]`
        : `[End of document: ${pageCount} pages.]`;
    const drawingsHint =
      vision || described
        ? `[Only the text of this PDF is shown here. Its pages can also hold drawings, figures or scans, which you can see only as an image: call read_image with {"filepath": ${JSON.stringify(displayPath)}, "page": <page number>}.]\n\n`
        : "";
    return [
      {
        name,
        description: `${displayPath} (pages ${firstPage}-${shownLast} of ${pageCount})`,
        content: `${drawingsHint}${sections.join("\n\n")}\n\n${footer}\n[When you answer from this PDF, cite the file and page, like (${name}, page N), with N from the page markers above.]`,
        uri: { type: "file", value: resolvedPath.uri },
      },
      ...images,
    ];
  });
}

function listPages(pages: number[]): string {
  const shown = 50;
  return (
    pages.slice(0, shown).join(", ") +
    (pages.length > shown ? ` and ${pages.length - shown} more` : "")
  );
}

function pdfSearchRegex(query: string): RegExp {
  const pattern = query
    .replace(/^\(\?i\)/, "")
    .replace(/^(\.\*\??)+/, "")
    .replace(/(?<!\\)(\.\*\??)+$/, "");
  try {
    return new RegExp(pattern, "gi");
  } catch {
    return new RegExp(escapeLiteralForRegex(pattern), "gi");
  }
}

function findMatches(text: string, regex: RegExp): [number, number][] {
  return runInNewContext(
    "Array.from(text.matchAll(regex), (m) => [m.index, m[0].length])",
    { text, regex },
    { timeout: 1000 },
  );
}

function matchExcerpts(text: string, regex: RegExp): string[] {
  const around = 100;
  const excerpts: string[] = [];
  let shownUpTo = 0;
  for (const [index, length] of findMatches(text, regex)) {
    if (length === 0 || index < shownUpTo) {
      continue;
    }
    const start = Math.max(0, index - around);
    const end = Math.min(
      text.length,
      index + Math.min(length, around) + around,
    );
    excerpts.push(
      `${start > 0 ? "..." : ""}${text.slice(start, end)}${end < text.length ? "..." : ""}`,
    );
    shownUpTo = end;
  }
  return excerpts;
}

export function searchPdf(
  ide: IDE,
  resolvedPath: Pick<ResolvedPath, "uri" | "displayPath">,
  config: ContinueConfig,
  query: string,
  charLimit: number,
): Promise<ContextItem[]> {
  const model = config.selectedModelByRole.chat;
  const regex = pdfSearchRegex(query);
  return withPdf(ide, resolvedPath.uri, async (doc) => {
    const pageCount = doc.numPages;
    const name = getUriPathBasename(resolvedPath.uri);
    const tokenLimit = model ? await halfOfContextTokens(model) : Infinity;
    const lines: string[] = [];
    const matchingPages: number[] = [];
    const scannedPages: number[] = [];
    let chars = 0;
    let tokens = 0;
    let truncated = false;
    for (let pageNumber = 1; pageNumber <= pageCount; pageNumber++) {
      const text = (await pageText(await doc.getPage(pageNumber))).replace(
        /\s+/g,
        " ",
      );
      if (!text) {
        scannedPages.push(pageNumber);
        continue;
      }
      const excerpts = matchExcerpts(text, regex);
      if (excerpts.length > 0) {
        matchingPages.push(pageNumber);
      }
      for (const excerpt of truncated ? [] : excerpts) {
        const line = `Page ${pageNumber}: ${excerpt}`;
        chars += line.length;
        tokens += model ? await countTokensAsync(line, model.model) : 0;
        if (chars > charLimit || tokens > tokenLimit) {
          truncated = true;
          break;
        }
        lines.push(line);
      }
    }
    const notes = [
      matchingPages.length > 0
        ? `[Found on ${matchingPages.length} of ${pageCount} pages. To read a page, call read_file_range with this filepath and the page number as startLine and endLine. When you answer from this PDF, cite the file and page, like (${name}, page N).]`
        : `[No match for "${query}" in the text of the ${pageCount} pages.]`,
    ];
    if (truncated) {
      notes.push(
        `[Not every excerpt is shown. Pages with a match: ${listPages(matchingPages)}. Use a more specific query to see fewer.]`,
      );
    }
    if (scannedPages.length > 0) {
      notes.push(
        `[Not searched, because they are scans without text: ${scannedPages.length} pages (${listPages(scannedPages)}).]`,
      );
    }
    return [
      {
        name: `Search results in ${name}`,
        description: `${resolvedPath.displayPath} (${matchingPages.length} of ${pageCount} pages match)`,
        content: [...lines, ...notes].join("\n"),
        uri: { type: "file", value: resolvedPath.uri },
      },
    ];
  });
}
