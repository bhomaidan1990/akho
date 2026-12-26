import { describe, expect, it } from "vitest";
import { MAX_IMAGE_FILE_MB, validateImageFile } from "./imageUtils";

const file = (name: string, type: string, sizeMb: number) => ({
  name,
  type,
  size: sizeMb * 1024 * 1024,
});

describe("validateImageFile", () => {
  it("accepts common and non-whitelist image types", () => {
    for (const type of [
      "image/png",
      "image/jpeg",
      "image/gif",
      "image/webp",
      "image/svg+xml",
      "image/bmp",
      "image/avif",
      "image/heic",
      "image/tiff",
    ]) {
      expect(validateImageFile(file("shot", type, 1)).ok, type).toBe(true);
    }
  });

  it("accepts empty-type pasted screenshots, decode decides", () => {
    expect(validateImageFile(file("paste", "", 2)).ok).toBe(true);
  });

  it("rejects non-images naming actual type and size", () => {
    const result = validateImageFile(file("notes.txt", "text/plain", 0.1));
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.message).toContain("notes.txt");
      expect(result.message).toContain("text/plain");
      expect(result.message).toContain("0.1MB");
    }
  });

  it("rejects unreasonable size naming actual type and size", () => {
    const result = validateImageFile(
      file("huge.png", "image/png", MAX_IMAGE_FILE_MB + 1),
    );
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.message).toContain("image/png");
      expect(result.message).toContain(`${MAX_IMAGE_FILE_MB}MB limit`);
    }
  });
});
