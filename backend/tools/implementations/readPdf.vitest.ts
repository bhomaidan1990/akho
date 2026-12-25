import { createCanvas, loadImage } from "@napi-rs/canvas";
import { describe, expect, it, vi } from "vitest";

import { ContextProviderExtras, FileType, IDE, ToolExtras } from "../..";
import FileContextProvider from "../../context/providers/FileContextProvider";
import { grepSearchImpl } from "./grepSearch";
import { readFileImpl } from "./readFile";
import { readFileRangeImpl } from "./readFileRange";
import {
  describeAttachedImages,
  describeImagesForTextModel,
  imageDimensions,
  labelDescriberError,
  mcpModelCapability,
  readImageImpl,
} from "./readImage";
import {
  hasPdfExtension,
  MAX_PDF_BYTES,
  RENDERED_PAGES_PER_CALL,
} from "./readPdf";

vi.mock("../../llm/countTokens", () => ({
  countTokensAsync: async (text: string) => text.length,
}));

type PageKind = "text" | "scan" | { text: string };

function buildPdf(pages: PageKind[]): Uint8Array {
  const objects: string[] = [];
  const pageRefs: string[] = [];
  const add = (body: string) => {
    objects.push(body);
    return objects.length;
  };
  add("<< /Type /Catalog /Pages 2 0 R >>");
  add("");
  const font = add("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>");
  pages.forEach((kind, index) => {
    const content =
      kind !== "scan"
        ? `BT /F1 ${kind === "text" ? 24 : 1} Tf 72 700 Td ${(kind === "text"
            ? `Hello page ${index + 1}`
            : kind.text
          )
            .split("\n")
            .map((line) => `(${line}) Tj 0 -30 Td`)
            .join(" ")} ET`
        : "q 612 0 0 792 0 0 cm /Im1 Do Q";
    const stream = add(
      `<< /Length ${content.length} >>\nstream\n${content}\nendstream`,
    );
    const image =
      kind === "scan"
        ? add(
            "<< /Type /XObject /Subtype /Image /Width 2 /Height 2 /ColorSpace /DeviceGray /BitsPerComponent 8 /Length 4 >>\nstream\n\x00\xff\xff\x00\nendstream",
          )
        : undefined;
    const resources = image
      ? `<< /XObject << /Im1 ${image} 0 R >> >>`
      : `<< /Font << /F1 ${font} 0 R >> >>`;
    pageRefs.push(
      `${add(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources ${resources} /Contents ${stream} 0 R >>`)} 0 R`,
    );
  });
  objects[1] = `<< /Type /Pages /Kids [${pageRefs.join(" ")}] /Count ${pages.length} >>`;
  let pdf = "%PDF-1.4\n";
  const offsets = objects.map((body, index) => {
    const offset = pdf.length;
    pdf += `${index + 1} 0 obj\n${body}\nendobj\n`;
    return offset;
  });
  const xref = pdf.length;
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  pdf += offsets
    .map((offset) => `${String(offset).padStart(10, "0")} 00000 n \n`)
    .join("");
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return new Uint8Array(Buffer.from(pdf, "latin1"));
}

const visionModel = {
  providerName: "ollama",
  model: "lfm3-vl:latest",
  title: "LFM3 VL",
  capabilities: { uploadImage: true },
  contextLength: 32768,
};

const textModel = {
  providerName: "ollama",
  model: "lfm3:latest",
  title: "LFM3",
  capabilities: { uploadImage: false },
  contextLength: 32768,
};

function extras(model: object, pdf: Uint8Array) {
  const readFileBinary = vi.fn(async () => Buffer.from(pdf));
  return {
    readFileBinary,
    extras: {
      config: { selectedModelByRole: { chat: model } },
      ide: {
        readFileBinary,
        readFile: vi.fn(async () => {
          throw new Error("PDFs must not be read as text");
        }),
        getWorkspaceDirs: async () => ["file:///ws"],
        fileExists: async () => true,
      },
    } as unknown as ToolExtras,
  };
}

function describeImagesWith(
  toolExtras: ToolExtras,
  model: typeof visionModel | typeof textModel,
) {
  const chat = vi.fn(async () => ({
    role: "assistant",
    content: "A cube drawn in three views. ",
  }));
  Object.assign(toolExtras.config, {
    modelsByRole: { chat: [{ ...model, chat }] },
    experimental: { modelRoles: { imageDescription: model.title } },
  });
  return chat;
}

function jpegSize(dataUrl: string | undefined) {
  expect(dataUrl).toMatch(/^data:image\/jpeg;base64,/);
  const bytes = new Uint8Array(Buffer.from(dataUrl!.split(",")[1], "base64"));
  return imageDimensions(bytes, "image/jpeg");
}

describe("PDF reading", () => {
  it("recognises PDF paths by extension", () => {
    expect(hasPdfExtension("docs/Manual.PDF")).toBe(true);
    expect(hasPdfExtension("docs/manual.pdf.txt")).toBe(false);
  });

  it("read_file returns the text of every page with page markers", async () => {
    const { extras: toolExtras, readFileBinary } = extras(
      textModel,
      buildPdf(["text", "text"]),
    );
    const [item, ...rest] = await readFileImpl(
      { filepath: "file:///ws/doc.pdf" },
      toolExtras,
    );
    expect(rest).toEqual([]);
    expect(readFileBinary).toHaveBeenCalledWith(
      "file:///ws/doc.pdf",
      MAX_PDF_BYTES,
    );
    expect(item.content).toBe(
      "--- Page 1 ---\nHello page 1\n\n--- Page 2 ---\nHello page 2\n\n[End of document: 2 pages.]\n[When you answer from this PDF, cite the file and page, like (doc.pdf, page N), with N from the page markers above.]",
    );
    expect(item.description).toContain("(pages 1-2 of 2)");
  });

  it("read_file_range treats startLine and endLine as page numbers", async () => {
    const { extras: toolExtras } = extras(
      textModel,
      buildPdf(["text", "text", "text"]),
    );
    const [item] = await readFileRangeImpl(
      { filepath: "file:///ws/doc.pdf", startLine: 2, endLine: 2 },
      toolExtras,
    );
    expect(item.content).toContain("--- Page 2 ---\nHello page 2");
    expect(item.content).not.toContain("Hello page 1");
    expect(item.content).not.toContain("Hello page 3");
    expect(item.content).toContain(
      "Showing pages 2-2 of 3. To read on, call read_file_range with this filepath, startLine 3 and endLine 3",
    );
  });

  it("rejects a start page past the end of the document", async () => {
    const { extras: toolExtras } = extras(textModel, buildPdf(["text"]));
    await expect(
      readFileRangeImpl(
        { filepath: "file:///ws/doc.pdf", startLine: 5, endLine: 6 },
        toolExtras,
      ),
    ).rejects.toThrow("has 1 pages; page 5 does not exist");
  });

  it("renders scanned pages as images for a vision model", async () => {
    const { extras: toolExtras } = extras(
      visionModel,
      buildPdf(["text", "scan"]),
    );
    const [item, image, ...rest] = await readFileImpl(
      { filepath: "file:///ws/doc.pdf" },
      toolExtras,
    );
    expect(rest).toEqual([]);
    expect(item.content).toContain("--- Page 1 ---\nHello page 1");
    expect(item.content).toContain(
      "--- Page 2 ---\n[Scanned page without text: its image is attached below.]",
    );
    expect(image.name).toBe("doc.pdf page 2");
    expect(jpegSize(image.imageUrl)).toEqual({ width: 792, height: 1024 });
    const picture = await loadImage(image.imageUrl!);
    const context = createCanvas(792, 1024).getContext("2d");
    context.drawImage(picture, 0, 0);
    const luma = (x: number, y: number) =>
      context.getImageData(x, y, 1, 1).data[0];
    expect(luma(100, 100)).toBeLessThan(40);
    expect(luma(692, 100)).toBeGreaterThan(215);
    expect(luma(100, 924)).toBeGreaterThan(215);
    expect(luma(692, 924)).toBeLessThan(40);
  });

  it("renders at most a few scanned pages per call and points to the rest", async () => {
    const { extras: toolExtras } = extras(
      visionModel,
      buildPdf(Array(RENDERED_PAGES_PER_CALL + 2).fill("scan")),
    );
    const [item, ...images] = await readFileImpl(
      { filepath: "file:///ws/doc.pdf" },
      toolExtras,
    );
    expect(images).toHaveLength(RENDERED_PAGES_PER_CALL);
    expect(item.content).toContain(
      `Showing pages 1-${RENDERED_PAGES_PER_CALL} of ${RENDERED_PAGES_PER_CALL + 2}. To read on, call read_file_range with this filepath, startLine ${RENDERED_PAGES_PER_CALL + 1}`,
    );
  });

  it("explains that a scanned PDF needs a vision model", async () => {
    const { extras: toolExtras } = extras(
      textModel,
      buildPdf(["scan", "scan"]),
    );
    await expect(
      readFileImpl({ filepath: "file:///ws/doc.pdf" }, toolExtras),
    ).rejects.toThrow(
      "has no text layer on pages 1-2 (it is a scanned PDF with 2 pages). Reading it needs a vision-capable chat model",
    );
  });

  it("marks scanned pages in a mixed PDF for a model without vision", async () => {
    const { extras: toolExtras } = extras(
      textModel,
      buildPdf(["scan", "text"]),
    );
    const result = await readFileImpl(
      { filepath: "file:///ws/doc.pdf" },
      toolExtras,
    );
    expect(result).toHaveLength(1);
    expect(result[0].content).toContain(
      "--- Page 1 ---\n[Scanned page without text: reading it needs a vision-capable model.]",
    );
    expect(result[0].content).toContain("--- Page 2 ---\nHello page 2");
  });

  it("stops at the context budget and points to the next page", async () => {
    const { extras: toolExtras } = extras(
      { ...textModel, contextLength: 120 },
      buildPdf(["text", "text", "text", "text"]),
    );
    const [item] = await readFileImpl(
      { filepath: "file:///ws/doc.pdf" },
      toolExtras,
    );
    expect(item.content).toContain("Hello page 2");
    expect(item.content).not.toContain("Hello page 3");
    expect(item.content).toContain(
      "Showing pages 1-2 of 4. To read on, call read_file_range with this filepath, startLine 3 and endLine 4",
    );
  });

  it("refuses a single page that does not fit the context budget", async () => {
    const { extras: toolExtras } = extras(
      { ...textModel, contextLength: 40 },
      buildPdf(["text"]),
    );
    await expect(
      readFileImpl({ filepath: "file:///ws/doc.pdf" }, toolExtras),
    ).rejects.toThrow(
      "Page 1 of /ws/doc.pdf is too large (27 tokens vs 20 token limit)",
    );
  });

  it("surfaces a malformed PDF as an error", async () => {
    const { extras: toolExtras } = extras(
      textModel,
      new Uint8Array(Buffer.from("not a pdf")),
    );
    await expect(
      readFileImpl({ filepath: "file:///ws/doc.pdf" }, toolExtras),
    ).rejects.toThrow();
  });
});

describe("PDF pages in read_image", () => {
  it("tells a vision model how to see drawings that read_file leaves out", async () => {
    const { extras: toolExtras } = extras(visionModel, buildPdf(["text"]));
    const [item] = await readFileImpl(
      { filepath: "file:///ws/doc.pdf" },
      toolExtras,
    );
    expect(item.content).toContain(
      '[Only the text of this PDF is shown here. Its pages can also hold drawings, figures or scans, which you can see only as an image: call read_image with {"filepath": "/ws/doc.pdf", "page": <page number>}.]\n\n--- Page 1 ---',
    );
  });

  it("shows the requested page as an image", async () => {
    const { extras: toolExtras } = extras(
      visionModel,
      buildPdf(["text", "scan", "text"]),
    );
    const [item, ...rest] = await readImageImpl(
      { filepath: "file:///ws/doc.pdf", page: 3 },
      toolExtras,
    );
    expect(rest).toEqual([]);
    expect(item.description).toBe("/ws/doc.pdf (page 3 of 3)");
    expect(item.content).toMatch(/^Page 3 of 3 of \/ws\/doc\.pdf is attached/);
    expect(jpegSize(item.imageUrl)).toEqual({ width: 792, height: 1024 });
  });

  it("asks for a page number when none is given", async () => {
    const { extras: toolExtras } = extras(
      visionModel,
      buildPdf(["text", "scan"]),
    );
    await expect(
      readImageImpl({ filepath: "file:///ws/doc.pdf" }, toolExtras),
    ).rejects.toThrow(
      "is a PDF with 2 pages: pass page, a number from 1 to 2, to choose the page to see.",
    );
  });

  it("rejects a page outside the document", async () => {
    const { extras: toolExtras } = extras(visionModel, buildPdf(["text"]));
    await expect(
      readImageImpl({ filepath: "file:///ws/doc.pdf", page: 2 }, toolExtras),
    ).rejects.toThrow("pass page, a number from 1 to 1");
  });

  it("lets the image description model see a page for a text-only model", async () => {
    const { extras: toolExtras } = extras(
      textModel,
      buildPdf(["text", "scan"]),
    );
    const chat = describeImagesWith(toolExtras, visionModel);
    const [item, ...rest] = await describeImagesForTextModel(
      await readImageImpl(
        { filepath: "file:///ws/doc.pdf", page: 2 },
        toolExtras,
      ),
      toolExtras,
    );
    expect(rest).toEqual([]);
    expect(item.imageUrl).toBeUndefined();
    expect(item.content).toBe(
      "/ws/doc.pdf (page 2 of 2): you cannot see images, so the image model LFM3 VL looked at it. What it shows:\nA cube drawn in three views.",
    );
    const [[messages]] = chat.mock.calls as unknown as [[any[]]];
    expect(messages).toHaveLength(1);
    expect(messages[0].content[1].imageUrl.url).toMatch(
      /^data:image\/jpeg;base64,/,
    );
  });

  it("omits screenshot images with a hint for text-only models without a describer", async () => {
    const { extras: toolExtras } = extras(textModel, buildPdf(["text"]));
    const [item, text] = await describeImagesForTextModel(
      [
        {
          name: "take_screenshot",
          description: "Screenshot",
          content: "attached",
          imageUrl: "data:image/png;base64,AAAA",
        } as any,
        { name: "take_snapshot", description: "", content: "heading" } as any,
      ],
      toolExtras,
    );
    expect(item.imageUrl).toBeUndefined();
    expect(item.content).toContain("cannot see images");
    expect(item.content).toContain("Image description model");
    expect(item.content).toContain("text-output tool");
    expect(item.content).not.toContain("take_snapshot");
    expect(text.content).toBe("heading");
  });

  it("describer failure preserves text items with a notice, no throw", async () => {
    const { extras: toolExtras } = extras(textModel, buildPdf(["text"]));
    const chat = vi.fn(async () => {
      throw new Error("describer unavailable");
    });
    Object.assign(toolExtras.config, {
      modelsByRole: { chat: [{ ...visionModel, chat }] },
      experimental: { modelRoles: { imageDescription: visionModel.title } },
    });
    const items = await describeImagesForTextModel(
      [
        { name: "tool", description: "", content: "diagram saved" } as any,
        {
          name: "tool",
          description: "Screenshot",
          content: "",
          imageUrl: "data:image/png;base64,AAAA",
        } as any,
      ],
      toolExtras,
    );
    expect(items[0].content).toBe("diagram saved");
    expect(items[1].imageUrl).toBeUndefined();
    expect(items[1].content).toContain("could not be described");
    expect(items[1].content).toContain("Do not retry");
    expect(items[1].content).not.toContain("retry once");
  });

  it("backend capability adapter: missing config is both false, no crash", () => {
    expect(mcpModelCapability(undefined as any)).toEqual({
      chatSeesImages: false,
      hasImageDescriber: false,
    });
    expect(mcpModelCapability({} as any)).toEqual({
      chatSeesImages: false,
      hasImageDescriber: false,
    });
    expect(
      mcpModelCapability({
        selectedModelByRole: { chat: textModel },
        experimental: { modelRoles: { imageDescription: "Vision" } },
      } as any),
    ).toEqual({ chatSeesImages: false, hasImageDescriber: false });
    expect(
      mcpModelCapability({
        selectedModelByRole: { chat: visionModel },
        modelsByRole: { chat: [visionModel] },
        experimental: { modelRoles: { imageDescription: visionModel.title } },
      } as any),
    ).toEqual({ chatSeesImages: true, hasImageDescriber: false });
    expect(
      mcpModelCapability({
        selectedModelByRole: { chat: textModel },
        modelsByRole: { chat: [textModel, visionModel] },
        experimental: { modelRoles: { imageDescription: visionModel.title } },
      } as any),
    ).toEqual({ chatSeesImages: false, hasImageDescriber: true });
  });

  it("labels describer output-budget errors with title and model id", () => {
    const describer = {
      title: "LFM Vision & Tools",
      model: "lfm3-vl:latest",
    } as any;
    expect(
      labelDescriberError(
        describer,
        new Error("used its entire output budget on thinking"),
      ).message,
    ).toContain(
      'Model "LFM Vision & Tools" (lfm3-vl:latest) failed describing',
    );
    const already = new Error(
      'Model "mistral-5-nano:latest" used its entire output budget',
    );
    expect(labelDescriberError(describer, already)).toBe(already);

    expect(
      labelDescriberError(describer, new Error("connection refused")).message,
    ).toBe(
      'Model "LFM Vision & Tools" (lfm3-vl:latest) failed describing the image: connection refused',
    );

    const aborted = new Error("The operation was aborted");
    aborted.name = "AbortError";
    expect(labelDescriberError(describer, aborted)).toBe(aborted);
  });

  it("keeps image payloads for a vision-capable main model", async () => {
    const { extras: toolExtras } = extras(visionModel, buildPdf(["text"]));
    const chat = describeImagesWith(toolExtras, textModel);
    const messages = [
      {
        role: "user",
        content: [
          { type: "text", text: "Summarize this image." },
          {
            type: "imageUrl",
            imageUrl: { url: "data:image/png;base64,AA==" },
          },
        ],
      },
    ] as any;
    await expect(
      describeAttachedImages(
        messages,
        toolExtras.config,
        new AbortController().signal,
      ),
    ).resolves.toEqual(messages);
    expect(chat).not.toHaveBeenCalled();
  });

  it("describes attached images for a text-only main model", async () => {
    const { extras: toolExtras } = extras(textModel, buildPdf(["text"]));
    const chat = describeImagesWith(toolExtras, visionModel);
    const messages = await describeAttachedImages(
      [
        {
          role: "user",
          content: [
            { type: "text", text: "explain the attached diagram" },
            {
              type: "imageUrl",
              imageUrl: { url: "data:image/png;base64,AA==" },
            },
          ],
        },
      ] as any,
      toolExtras.config,
      new AbortController().signal,
    );
    expect(JSON.stringify(messages)).not.toContain("imageUrl");
    expect(JSON.stringify(messages)).toContain("A cube drawn in three views.");
    const [[sent]] = chat.mock.calls as unknown as [[any[]]];
    expect(sent[0].content[0].text).toContain("For diagrams, charts");
    expect(sent[0].content[0].text).toContain("readable text");
  });

  it("points a text-only model to read_image for scanned pages when images can be described", async () => {
    const { extras: toolExtras } = extras(
      textModel,
      buildPdf(["scan", "scan"]),
    );
    describeImagesWith(toolExtras, visionModel);
    const [item, ...rest] = await readFileImpl(
      { filepath: "file:///ws/doc.pdf" },
      toolExtras,
    );
    expect(rest).toEqual([]);
    expect(item.content).toContain("call read_image with {");
    expect(item.content).toContain(
      '--- Page 1 ---\n[Scanned page without text: to see it, call read_image with this filepath and "page": 1.]',
    );
  });

  it("ignores an image description model that cannot see images", async () => {
    const { extras: toolExtras } = extras(textModel, buildPdf(["text"]));
    const chat = describeImagesWith(toolExtras, textModel);
    const [item] = await readImageImpl(
      { filepath: "file:///ws/doc.pdf", page: 1 },
      toolExtras,
    );
    expect(item.content).toContain("cannot see images");
    expect(item.imageUrl).toBeUndefined();
    expect(chat).not.toHaveBeenCalled();
  });

  it("still needs a vision model to show a PDF page", async () => {
    const { extras: toolExtras } = extras(textModel, buildPdf(["text"]));
    const [item] = await readImageImpl(
      { filepath: "file:///ws/doc.pdf", page: 1 },
      toolExtras,
    );
    expect(item.content).toContain("cannot see images");
    expect(item.imageUrl).toBeUndefined();
  });
});

describe("PDF attached with @", () => {
  const attach = (model: object, pages: PageKind[], fullInput = "doc.pdf") =>
    new FileContextProvider({}).getContextItems("file:///ws/doc.pdf", {
      ...extras(model, buildPdf(pages)).extras,
      fullInput,
    } as unknown as ContextProviderExtras);

  it("adds the text of the pages, the file name and how to cite", async () => {
    const [item, ...rest] = await attach(textModel, ["text", "text"]);
    expect(rest).toEqual([]);
    expect(item.content).toMatch(/^PDF file doc\.pdf:\n\n--- Page 1 ---/);
    expect(item.content).toContain("--- Page 2 ---\nHello page 2");
    expect(item.content).toContain("like (doc.pdf, page N)");
  });

  it.each([
    ["doc.pdf pages 2-3 summarize", [2, 3]],
    ["compare doc.pdf, pages 2 to 3", [2, 3]],
    ["doc.pdf page 4", [4]],
    ["what is on pages 1-2 of the plan? doc.pdf", [1, 2, 3, 4]],
  ])("adds only the pages named after the file: %s", async (input, pages) => {
    const [item] = await attach(
      textModel,
      ["text", "text", "text", "text"],
      input,
    );
    expect(
      [...item.content.matchAll(/--- Page (\d) ---/g)].map((m) => Number(m[1])),
    ).toEqual(pages);
  });

  it("points a vision model to read_image for scanned pages", async () => {
    const items = await attach(visionModel, ["text", "scan"]);
    expect(items).toHaveLength(1);
    expect(items[0].content).toContain(
      'call read_image with this filepath and "page": 2.',
    );
  });

  it("offers PDFs in the file menu but no other ignored binaries", async () => {
    const ide = {
      getWorkspaceDirs: async () => ["file:///menu"],
      listDir: async () =>
        ["a.ts", "doc.pdf", "b.zip"].map((name) => [name, 1 as FileType]),
    } as unknown as IDE;
    const items = await new FileContextProvider({}).loadSubmenuItems({
      ide,
    } as any);
    expect(items.map((item) => item.title).sort()).toEqual(["a.ts", "doc.pdf"]);
  });
});

describe("PDF search with grep_search", () => {
  const search = (
    query: string,
    pages: PageKind[],
    model: object = textModel,
  ) =>
    grepSearchImpl(
      { query, filepath: "file:///ws/doc.pdf" },
      extras(model, buildPdf(pages)).extras,
    );
  const pagesIn = (content: string) =>
    [...content.matchAll(/^Page (\d+): /gm)].map((m) => Number(m[1]));

  it("returns page numbers with short excerpts, ignoring case", async () => {
    const [item, ...rest] = await search("BUDGET|payload", [
      { text: "The project budget is 4100 euro." },
      "text",
      { text: "The gripper payload is 7.5 kg." },
    ]);
    expect(rest).toEqual([]);
    expect(item.content).toMatch(
      /^Page 1: The project budget is 4100 euro\.\nPage 3: The gripper payload is 7\.5 kg\.\n\[Found on 2 of 3 pages\./,
    );
    expect(item.content).toContain("like (doc.pdf, page N)");
    expect(item.uri?.value).toBe("file:///ws/doc.pdf");
  });

  it("finds a phrase that is wrapped over two lines", async () => {
    const [item] = await search("launch code word", [
      { text: "The launch code\nword is BLUEBIRD." },
    ]);
    expect(pagesIn(item.content)).toEqual([1]);
  });

  it.each([".*needle.*", "(?i)NEEDLE"])(
    "keeps the excerpt short for %s",
    async (query) => {
      const filler = "filler ".repeat(60);
      const [item] = await search(query, [
        { text: `${filler}needle ${filler}` },
      ]);
      const [line] = item.content.split("\n");
      expect(line).toMatch(/^Page 1: \.\.\..*needle.*\.\.\.$/);
      expect(line.length).toBeLessThan(260);
    },
  );

  it("searches literally when the query is not a valid regex", async () => {
    const [item] = await search("[draft", [{ text: "Status: [draft" }]);
    expect(pagesIn(item.content)).toEqual([1]);
  });

  it("stops a runaway regex instead of hanging the engine", async () => {
    await expect(
      search("(a+)+$", [{ text: `${"a".repeat(60)}!` }]),
    ).rejects.toThrow("timed out");
  });

  it("says so when nothing matches and which pages have no text", async () => {
    const [item] = await search("needle", ["text", "scan"]);
    expect(item.content).toBe(
      '[No match for "needle" in the text of the 2 pages.]\n[Not searched, because they are scans without text: 1 pages (2).]',
    );
  });

  it("stops at the token budget and still lists the matching pages", async () => {
    const [item] = await search("hello", ["text", "text", "text", "text"], {
      ...textModel,
      contextLength: 100,
    });
    expect(pagesIn(item.content)).toEqual([1, 2]);
    expect(item.content).toContain("Pages with a match: 1, 2, 3, 4.");
  });

  it("stops at the character limit of grep_search", async () => {
    const [item] = await search(
      "needle",
      Array(80).fill({ text: `needle ${"x".repeat(150)}` }),
      { ...textModel, contextLength: 1_000_000 },
    );
    expect(pagesIn(item.content).length).toBeLessThan(80);
    expect(item.content.length).toBeLessThan(8500);
    expect(item.content).toContain("and 30 more");
  });

  it("applies the read_file size limit", async () => {
    const { extras: toolExtras, readFileBinary } = extras(
      textModel,
      buildPdf(["text"]),
    );
    await grepSearchImpl(
      { query: "hello", filepath: "file:///ws/doc.pdf" },
      toolExtras,
    );
    expect(readFileBinary).toHaveBeenCalledWith(
      "file:///ws/doc.pdf",
      MAX_PDF_BYTES,
    );
  });

  it("points to filepath when the text files have no match", async () => {
    const { extras: toolExtras } = extras(textModel, buildPdf(["text"]));
    Object.assign(toolExtras.ide, { getSearchResults: async () => "" });
    const [item] = await grepSearchImpl({ query: "x" }, toolExtras);
    expect(item.content).toContain("PDF files were not searched");
  });

  it("rejects a file that is not a PDF", async () => {
    await expect(
      grepSearchImpl(
        { query: "x", filepath: "notes.txt" },
        extras(textModel, buildPdf(["text"])).extras,
      ),
    ).rejects.toThrow("Leave filepath out to search all text files");
  });

  it("refuses a PDF in a protected location", async () => {
    await expect(
      grepSearchImpl(
        { query: "x", filepath: "file:///ws/.ssh/doc.pdf" },
        extras(textModel, buildPdf(["text"])).extras,
      ),
    ).rejects.toThrow();
  });
});
