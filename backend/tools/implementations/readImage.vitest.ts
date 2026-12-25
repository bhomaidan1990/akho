import { describe, expect, it, vi } from "vitest";
import { ToolExtras } from "../..";
import {
  hasImageExtension,
  MAX_IMAGE_BYTES,
  readImageImpl,
  sniffImage,
  stripImageMetadata,
} from "./readImage";

const visionModel = {
  providerName: "ollama",
  model: "lfm3-vl:latest",
  title: "LFM3 VL",
  capabilities: { uploadImage: true },
};

function extras(model: object | null, readFileBinary?: unknown) {
  return {
    config: { selectedModelByRole: { chat: model } },
    ide: {
      readFileBinary,
      getWorkspaceDirs: async () => ["file:///ws"],
      fileExists: async () => true,
    },
  } as unknown as ToolExtras;
}

function jpegSegment(marker: number, payload: number[]): number[] {
  const length = payload.length + 2;
  return [0xff, marker, length >> 8, length & 0xff, ...payload];
}

function makeJpeg(): Uint8Array {
  const exif = [..."Exif\0\0GPS-SECRET".split("").map((c) => c.charCodeAt(0))];
  const sof = [8, 0x01, 0xe0, 0x02, 0x80, 1, 1, 0x11, 0]; // 640x480
  return new Uint8Array([
    0xff,
    0xd8,
    ...jpegSegment(0xe1, exif),
    ...jpegSegment(0xe0, [0x4a, 0x46, 0x49, 0x46, 0]),
    ...jpegSegment(0xc0, sof),
    ...jpegSegment(0xda, [1, 1, 0, 0, 0x3f, 0]),
    0x11,
    0x22,
    0xff,
    0xd9,
  ]);
}

function pngChunk(type: string, payload: number[]): number[] {
  const length = payload.length;
  return [
    length >> 24,
    (length >> 16) & 0xff,
    (length >> 8) & 0xff,
    length & 0xff,
    ...type.split("").map((c) => c.charCodeAt(0)),
    ...payload,
    0,
    0,
    0,
    0, // CRC (not validated by the stripper)
  ];
}

function makePng(): Uint8Array {
  const ihdr = [0, 0, 0x02, 0x80, 0, 0, 0x01, 0xe0, 8, 2, 0, 0, 0];
  return new Uint8Array([
    0x89,
    0x50,
    0x4e,
    0x47,
    0x0d,
    0x0a,
    0x1a,
    0x0a,
    ...pngChunk("IHDR", ihdr),
    ...pngChunk(
      "tEXt",
      "Comment\0GPS-SECRET".split("").map((c) => c.charCodeAt(0)),
    ),
    ...pngChunk("eXIf", [1, 2, 3]),
    ...pngChunk("IDAT", [9, 9, 9]),
    ...pngChunk("IEND", []),
  ]);
}

function makeHeic(): Uint8Array {
  return new Uint8Array([
    0,
    0,
    0,
    24,
    ..."ftypheic".split("").map((c) => c.charCodeAt(0)),
    0,
    0,
    0,
    0,
    ..."heic".split("").map((c) => c.charCodeAt(0)),
  ]);
}

describe("readImageImpl", () => {
  it("extension is only a hint for read_file redirect", () => {
    expect(hasImageExtension("a.JPG")).toBe(true);
    expect(hasImageExtension("a.heic")).toBe(true);
    expect(hasImageExtension("a.txt")).toBe(false);
  });

  it("sniffs mime from magic bytes, not the name", async () => {
    const read = vi.fn().mockResolvedValue(makeJpeg());
    const items = await readImageImpl(
      { filepath: "photo.png" },
      extras(visionModel, read),
    );
    expect(read).toHaveBeenCalledWith(
      expect.stringContaining("photo.png"),
      MAX_IMAGE_BYTES,
    );
    expect(items[0].imageUrl).toMatch(/^data:image\/jpeg;base64,/);
    expect(items[0].description).toContain("640x480");
  });

  it("strips EXIF/GPS metadata from JPEG and PNG before sending", async () => {
    for (const [name, bytes] of [
      ["a.jpg", makeJpeg()],
      ["a.png", makePng()],
    ] as const) {
      const items = await readImageImpl(
        { filepath: name },
        extras(visionModel, vi.fn().mockResolvedValue(bytes)),
      );
      const decoded = Buffer.from(
        items[0].imageUrl!.split(",")[1],
        "base64",
      ).toString("latin1");
      expect(decoded).not.toContain("GPS-SECRET");
      expect(decoded).not.toContain("Exif");
    }
    expect(
      Buffer.from(stripImageMetadata(makePng(), "image/png")).toString(
        "latin1",
      ),
    ).toContain("IDAT");
  });

  it("rejects a renamed non-image", async () => {
    const read = vi
      .fn()
      .mockResolvedValue(new TextEncoder().encode("not an image"));
    await expect(
      readImageImpl({ filepath: "evil.jpg" }, extras(visionModel, read)),
    ).rejects.toThrow("do not match PNG, JPEG, GIF or WebP");
  });

  it("rejects HEIC explicitly with conversion guidance", async () => {
    expect(sniffImage(makeHeic())).toEqual({ unsupported: "HEIC" });
    const read = vi.fn().mockResolvedValue(makeHeic());
    await expect(
      readImageImpl({ filepath: "IMG_0001.heic" }, extras(visionModel, read)),
    ).rejects.toThrow(/HEIC image.*Convert it to JPEG or PNG/s);
  });

  it("returns a clear limitation without reading for non-vision", async () => {
    const read = vi.fn();
    const items = await readImageImpl(
      { filepath: "photo.jpg" },
      extras(
        {
          providerName: "ollama",
          model: "qwen2.5-coder",
          title: "Q",
          capabilities: { uploadImage: false },
        },
        read,
      ),
    );
    expect(items[0].content).toContain("This model cannot see images");
    expect(items[0].content).toContain("The image was not read");
    expect(items[0].imageUrl).toBeUndefined();
    expect(read).not.toHaveBeenCalled();
  });

  it("rejects oversized images", async () => {
    const read = vi.fn().mockResolvedValue(new Uint8Array(MAX_IMAGE_BYTES + 1));
    await expect(
      readImageImpl({ filepath: "big.png" }, extras(visionModel, read)),
    ).rejects.toThrow("over the 10 MB limit");
  });
});
