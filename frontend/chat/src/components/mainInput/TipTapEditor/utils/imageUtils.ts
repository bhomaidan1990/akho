import { IIdeMessenger } from "../../../../context/IdeMessenger";

const IMAGE_RESOLUTION = 1024;
/** Generous ceiling: accepted images are downsized to JPEG on canvas. */
export const MAX_IMAGE_FILE_MB = 25;

export function validateImageFile(
  file: Pick<File, "name" | "type" | "size">,
): { ok: true } | { ok: false; message: string } {
  const sizeMb = file.size / 1024 / 1024;
  const type = file.type || "unknown type";
  // Accept any image/* type, plus empty-type files (common for pasted
  // screenshots): the browser Image decode below is the real check,
  // and accepted images are converted to downsized JPEG.
  if (file.type && !file.type.startsWith("image/")) {
    return {
      ok: false,
      message: `Could not attach ${file.name}: ${type} is not an image (${sizeMb.toFixed(1)}MB).`,
    };
  }
  if (sizeMb >= MAX_IMAGE_FILE_MB) {
    return {
      ok: false,
      message: `Could not attach ${file.name}: ${type} is ${sizeMb.toFixed(1)}MB, over the ${MAX_IMAGE_FILE_MB}MB limit.`,
    };
  }
  return { ok: true };
}

export function getDataUrlForFile(
  file: File,
  img: HTMLImageElement,
): string | undefined {
  const targetWidth = IMAGE_RESOLUTION;
  const targetHeight = IMAGE_RESOLUTION;
  const scaleFactor = Math.min(
    targetWidth / img.width,
    targetHeight / img.height,
  );

  const canvas = document.createElement("canvas");
  canvas.width = img.width * scaleFactor;
  canvas.height = img.height * scaleFactor;

  const ctx = canvas.getContext("2d");
  if (!ctx) {
    console.error("Error getting image data url: 2d context not found");
    return;
  }
  ctx.drawImage(img, 0, 0, canvas.width, canvas.height);

  const downsizedDataUrl = canvas.toDataURL("image/jpeg", 0.7);
  return downsizedDataUrl;
}

export async function handleImageFile(
  ideMessenger: IIdeMessenger,
  file: File,
): Promise<[HTMLImageElement, string] | undefined> {
  const validation = validateImageFile(file);
  if (!validation.ok) {
    ideMessenger.post("showToast", ["error", validation.message]);
    return undefined;
  }
  const _URL = window.URL || window.webkitURL;
  const img = new window.Image();
  img.src = _URL.createObjectURL(file);

  return await new Promise((resolve) => {
    img.onerror = () => {
      const sizeMb = file.size / 1024 / 1024;
      ideMessenger.post("showToast", [
        "error",
        `Could not read image ${file.name} (${file.type || "unknown type"}, ${sizeMb.toFixed(1)}MB): the browser could not decode it.`,
      ]);
      resolve(undefined);
    };
    img.onload = function () {
      const dataUrl = getDataUrlForFile(file, img);
      if (!dataUrl) {
        resolve(undefined);
        return;
      }

      const image = new window.Image();
      image.src = dataUrl;
      image.onload = function () {
        resolve([image, dataUrl]);
      };
    };
  });
}
