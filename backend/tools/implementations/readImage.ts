import {
  findUriInDirs,
  getUriPathBasename,
  hasBinaryImageExtension,
} from "@continuedev/shared/util/uri";

import type {
  ChatMessage,
  ContextItem,
  ContinueConfig,
  ILLM,
  ToolExtras,
} from "../..";
import { ToolImpl } from ".";
import { throwIfFileIsSecurityConcern } from "../../indexing/ignore";
import { getModelByRole } from "../../config/util";
import { renderChatMessage } from "@continuedev/shared/util/messageContent";
import { resolveInputPath, type ResolvedPath } from "../../util/pathResolver";
import { getNumberArg, getStringArg } from "../parseArgs";
import {
  missingFileRecoveryResult,
  buildMissingImageError,
  clearMissingPathRecord,
  findExactImageBasenameMatches,
  hasMissingPathRecord,
} from "./missingFileRecovery";
import { hasPdfExtension, readPdfPageImage, seesImages } from "./readPdf";
import {
  modelVisionSupport,
  visionLimitationMessage,
} from "@continuedev/shared/llm/modelCapabilities";
import {
  deriveMcpModelCapability,
  type McpModelCapability,
} from "@continuedev/shared/context/mcp/mcpToolModalities";

export const MAX_IMAGE_BYTES = 10 * 1024 * 1024;

// Small vision models can loop on read_image for the same file instead
// of acting on what they saw (observed with LFM3 VL renaming: the same
// image was read three times, no rename_file call, context growing each
// time). Remember successful reads per session for a short window and
// answer repeats with a nudge instead of attaching the image again.
const READ_IMAGE_REPEAT_WINDOW_MS = 10 * 60 * 1000;
interface ReadImageRecord {
  at: number;
  size: number;
  lastModified?: number;
}
const readImageRecords = new Map<string, ReadImageRecord>();

export function resetReadImageRecordsForTests(): void {
  readImageRecords.clear();
}

function readImageRecordKey(
  sessionId: string | undefined,
  uri: string,
): string {
  return `${sessionId ?? "default"}::${uri}`;
}

/**
 * Extensions that look like images. Used ONLY as a hint (e.g. read_file
 * redirecting to read_image); the mime type sent to the model is always
 * sniffed from the file's magic bytes, never trusted from the name, so a
 * renamed non-image or polyglot cannot masquerade as an image.
 */
export function hasImageExtension(filepath: string): boolean {
  return hasBinaryImageExtension(filepath) || /\.svg$/i.test(filepath);
}

export type SniffedImage =
  | { mime: "image/png" | "image/jpeg" | "image/gif" | "image/webp" }
  | { unsupported: string };

function ascii(bytes: Uint8Array, start: number, end: number): string {
  return String.fromCharCode(...bytes.subarray(start, end));
}

/** Identify an image (or a known unsupported image format) by magic bytes. */
export function sniffImage(bytes: Uint8Array): SniffedImage | undefined {
  if (
    bytes.length >= 8 &&
    bytes[0] === 0x89 &&
    ascii(bytes, 1, 4) === "PNG" &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a
  ) {
    return { mime: "image/png" };
  }
  if (
    bytes.length >= 3 &&
    bytes[0] === 0xff &&
    bytes[1] === 0xd8 &&
    bytes[2] === 0xff
  ) {
    return { mime: "image/jpeg" };
  }
  if (
    bytes.length >= 6 &&
    (ascii(bytes, 0, 6) === "GIF87a" || ascii(bytes, 0, 6) === "GIF89a")
  ) {
    return { mime: "image/gif" };
  }
  if (
    bytes.length >= 12 &&
    ascii(bytes, 0, 4) === "RIFF" &&
    ascii(bytes, 8, 12) === "WEBP"
  ) {
    return { mime: "image/webp" };
  }
  // ISO-BMFF family (HEIC/HEIF/AVIF, the common phone-photo case): the
  // ftyp major brand at bytes 8..12 names the format. Vision providers
  // generally reject these, so name it explicitly instead of sending
  // bytes the model cannot decode.
  if (bytes.length >= 12 && ascii(bytes, 4, 8) === "ftyp") {
    const brand = ascii(bytes, 8, 12);
    if (["heic", "heix", "hevc", "hevx", "heim", "heis"].includes(brand)) {
      return { unsupported: "HEIC" };
    }
    if (["mif1", "mif2", "msf1", "heif"].includes(brand)) {
      return { unsupported: "HEIF" };
    }
    if (["avif", "avis"].includes(brand)) {
      return { unsupported: "AVIF" };
    }
  }
  if (bytes.length >= 2 && ascii(bytes, 0, 2) === "BM") {
    return { unsupported: "BMP" };
  }
  if (
    bytes.length >= 4 &&
    ((bytes[0] === 0x49 &&
      bytes[1] === 0x49 &&
      bytes[2] === 0x2a &&
      bytes[3] === 0) ||
      (bytes[0] === 0x4d &&
        bytes[1] === 0x4d &&
        bytes[2] === 0 &&
        bytes[3] === 0x2a))
  ) {
    return { unsupported: "TIFF" };
  }
  // SVG is XML text; sending it as an image would also hand the model
  // attacker-controlled markup, so reject it by name.
  const head = ascii(bytes, 0, Math.min(bytes.length, 512))
    .trimStart()
    .toLowerCase();
  if (
    head.startsWith("<svg") ||
    (head.startsWith("<?xml") && head.includes("<svg"))
  ) {
    return { unsupported: "SVG" };
  }
  return undefined;
}

function concat(parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

/**
 * Strip metadata that can carry EXIF/GPS/XMP/IPTC (location, device,
 * timestamps) before the image leaves the machine for the selected,
 * possibly cloud, model. Pixel data is copied verbatim; no decode or
 * re-encode. Fail closed on a malformed container rather than sending
 * unstripped bytes.
 */
export function stripImageMetadata(
  bytes: Uint8Array,
  mime: string,
): Uint8Array {
  if (mime === "image/jpeg") {
    // Walk marker segments until SOS; drop APP1 (Exif/XMP), APP13
    // (Photoshop IRB/IPTC) and COM. Entropy-coded data after SOS is
    // copied untouched.
    const parts: Uint8Array[] = [bytes.subarray(0, 2)];
    let i = 2;
    while (i < bytes.length) {
      if (bytes[i] !== 0xff) {
        throw new Error("Malformed JPEG: expected marker segment.");
      }
      let marker = bytes[i + 1];
      while (marker === 0xff && i + 2 < bytes.length) {
        i += 1;
        marker = bytes[i + 1];
      }
      if (marker === 0xda) {
        parts.push(bytes.subarray(i));
        return concat(parts);
      }
      if (
        marker === 0xd8 ||
        (marker >= 0xd0 && marker <= 0xd7) ||
        marker === 0x01
      ) {
        parts.push(bytes.subarray(i, i + 2));
        i += 2;
        continue;
      }
      if (i + 4 > bytes.length) {
        throw new Error("Malformed JPEG: truncated segment.");
      }
      const length = (bytes[i + 2] << 8) | bytes[i + 3];
      if (length < 2 || i + 2 + length > bytes.length) {
        throw new Error("Malformed JPEG: invalid segment length.");
      }
      if (marker !== 0xe1 && marker !== 0xed && marker !== 0xfe) {
        parts.push(bytes.subarray(i, i + 2 + length));
      }
      i += 2 + length;
    }
    throw new Error("Malformed JPEG: no image scan found.");
  }
  if (mime === "image/png") {
    const drop = new Set(["eXIf", "tEXt", "iTXt", "zTXt"]);
    const parts: Uint8Array[] = [bytes.subarray(0, 8)];
    let i = 8;
    while (i + 8 <= bytes.length) {
      const length =
        ((bytes[i] << 24) |
          (bytes[i + 1] << 16) |
          (bytes[i + 2] << 8) |
          bytes[i + 3]) >>>
        0;
      const type = ascii(bytes, i + 4, i + 8);
      const end = i + 12 + length;
      if (end > bytes.length) {
        throw new Error("Malformed PNG: truncated chunk.");
      }
      if (!drop.has(type)) {
        parts.push(bytes.subarray(i, end));
      }
      i = end;
      if (type === "IEND") {
        break;
      }
    }
    return concat(parts);
  }
  if (mime === "image/webp") {
    const parts: Uint8Array[] = [];
    let i = 12;
    while (i + 8 <= bytes.length) {
      const type = ascii(bytes, i, i + 4);
      const length =
        (bytes[i + 4] |
          (bytes[i + 5] << 8) |
          (bytes[i + 6] << 16) |
          (bytes[i + 7] << 24)) >>>
        0;
      const end = i + 8 + length + (length % 2);
      if (end > bytes.length) {
        throw new Error("Malformed WebP: truncated chunk.");
      }
      if (type !== "EXIF" && type !== "XMP ") {
        const chunk = new Uint8Array(bytes.subarray(i, end));
        if (type === "VP8X" && chunk.length > 8) {
          // Clear the EXIF (0x08) and XMP (0x04) feature flags.
          chunk[8] &= ~(0x08 | 0x04);
        }
        parts.push(chunk);
      }
      i = end;
    }
    const body = concat(parts);
    const header = new Uint8Array(12);
    header.set(bytes.subarray(0, 4));
    const riffSize = 4 + body.length;
    header[4] = riffSize & 0xff;
    header[5] = (riffSize >> 8) & 0xff;
    header[6] = (riffSize >> 16) & 0xff;
    header[7] = (riffSize >> 24) & 0xff;
    header.set(bytes.subarray(8, 12), 8);
    return concat([header, body]);
  }
  // GIF: no EXIF/GPS convention; copied as-is.
  return bytes;
}

/** Pixel dimensions from the container header, when cheaply parseable. */
export function imageDimensions(
  bytes: Uint8Array,
  mime: string,
): { width: number; height: number } | undefined {
  try {
    if (mime === "image/png" && bytes.length >= 24) {
      const u32 = (o: number) =>
        ((bytes[o] << 24) |
          (bytes[o + 1] << 16) |
          (bytes[o + 2] << 8) |
          bytes[o + 3]) >>>
        0;
      return { width: u32(16), height: u32(20) };
    }
    if (mime === "image/gif" && bytes.length >= 10) {
      return {
        width: bytes[6] | (bytes[7] << 8),
        height: bytes[8] | (bytes[9] << 8),
      };
    }
    if (mime === "image/jpeg") {
      let i = 2;
      while (i + 4 <= bytes.length && bytes[i] === 0xff) {
        const marker = bytes[i + 1];
        if (marker === 0xda) break;
        const length = (bytes[i + 2] << 8) | bytes[i + 3];
        if (marker >= 0xc0 && marker <= 0xc2 && i + 9 <= bytes.length) {
          return {
            height: (bytes[i + 5] << 8) | bytes[i + 6],
            width: (bytes[i + 7] << 8) | bytes[i + 8],
          };
        }
        i += 2 + length;
      }
    }
    if (mime === "image/webp" && bytes.length >= 30) {
      const type = ascii(bytes, 12, 16);
      if (type === "VP8X") {
        const u24 = (o: number) =>
          bytes[o] | (bytes[o + 1] << 8) | (bytes[o + 2] << 16);
        return { width: u24(24) + 1, height: u24(27) + 1 };
      }
      if (type === "VP8L") {
        const b = bytes.subarray(21, 25);
        return {
          width: 1 + (((b[1] & 0x3f) << 8) | b[0]),
          height:
            1 + (((b[3] & 0x0f) << 10) | (b[2] << 2) | ((b[1] & 0xc0) >> 6)),
        };
      }
      if (type === "VP8 ") {
        return {
          width: (bytes[26] | (bytes[27] << 8)) & 0x3fff,
          height: (bytes[28] | (bytes[29] << 8)) & 0x3fff,
        };
      }
    }
  } catch {
    return undefined;
  }
  return undefined;
}

export function imageDescriber(
  config: ContinueConfig | undefined | null,
): ILLM | undefined {
  if (!config) return undefined;
  if (seesImages(config.selectedModelByRole?.chat)) return undefined;
  if (!Array.isArray(config.modelsByRole?.chat)) return undefined;
  const describer = getModelByRole(config, "imageDescription");
  return seesImages(describer) ? describer : undefined;
}

/**
 * Backend adapter for the shared capability derivation contract
 * (issue 446): chat vision and describer vision stay separate
 * booleans, and missing config parts read as both false instead of
 * crashing or skipping the gate.
 */
export function mcpModelCapability(
  config: ContinueConfig | undefined | null,
): McpModelCapability {
  if (!config) return deriveMcpModelCapability();
  const chatSeesImages = seesImages(config.selectedModelByRole?.chat);
  const describer =
    !chatSeesImages && Array.isArray(config.modelsByRole?.chat)
      ? getModelByRole(config, "imageDescription")
      : undefined;
  return deriveMcpModelCapability({
    chatSeesImages,
    describerSeesImages: seesImages(describer),
  });
}

export function visionLimitationResult(
  config: ContinueConfig,
  action: string,
): ContextItem[] {
  const model = config?.selectedModelByRole?.chat as
    | {
        providerName?: string;
        provider?: string;
        model?: string;
        title?: string;
        capabilities?: { uploadImage?: boolean };
      }
    | null
    | undefined;
  const support = modelVisionSupport(
    model?.providerName ?? model?.provider ?? "",
    model?.model ?? "",
    model?.title,
    model?.capabilities,
  );
  return [
    {
      name: "Vision limitation",
      description: "Image tool disabled for the selected model",
      content: `${visionLimitationMessage(support)} ${action} You can also pick an Image description model in Settings to describe images for this model.`,
    },
  ];
}

export function canSeeImages(
  config: ContinueConfig | undefined | null,
): boolean {
  const capability = mcpModelCapability(config);
  return capability.chatSeesImages || capability.hasImageDescriber;
}

export const IMAGE_DESCRIPTION_PROMPT =
  "Describe this image for someone who cannot see it. Identify the image type and summarize its main content, layout, objects, and relationships. Transcribe clearly readable text and labels exactly. For diagrams, charts, and screenshots, explain visible components, structure, and important values or interactions. Distinguish what is directly visible from interpretation, and explicitly say when text or details are unclear.";

export function labelDescriberError(describer: ILLM, error: unknown): Error {
  const message = error instanceof Error ? error.message : String(error);
  if (
    /Model "[^"]+"/.test(message) ||
    (error instanceof Error && error.name === "AbortError")
  ) {
    return error instanceof Error ? error : new Error(message);
  }
  const label =
    describer.title && describer.title !== describer.model
      ? `Model "${describer.title}" (${describer.model})`
      : `Model "${describer.model}"`;
  return new Error(`${label} failed describing the image: ${message}`);
}

export async function describeAttachedImages(
  messages: ChatMessage[],
  config: ContinueConfig,
  signal: AbortSignal,
): Promise<ChatMessage[]> {
  const describer = imageDescriber(config);
  if (!describer || seesImages(config?.selectedModelByRole?.chat))
    return messages;
  const cache = new Map<string, Promise<string>>();
  const describe = (url: string) => {
    if (!cache.has(url)) {
      cache.set(
        url,
        describer
          .chat(
            [
              {
                role: "user",
                content: [
                  { type: "text", text: IMAGE_DESCRIPTION_PROMPT },
                  { type: "imageUrl", imageUrl: { url } },
                ],
              },
            ],
            signal,
            { reasoning: false, maxTokens: 4096 },
          )
          .then((reply) => renderChatMessage(reply).trim())
          .catch((error) => {
            throw labelDescriberError(describer, error);
          }),
      );
    }
    return cache.get(url)!;
  };
  return Promise.all(
    messages.map(async (message) => {
      if (!Array.isArray(message.content)) return message;
      if (!message.content.some((part) => part.type === "imageUrl")) {
        return message;
      }
      const content = await Promise.all(
        message.content.map(async (part) =>
          part.type === "imageUrl"
            ? {
                type: "text" as const,
                text: `Attached image described by ${describer.title} for the text-only main model. What it shows:\n${await describe(part.imageUrl.url)}`,
              }
            : part,
        ),
      );
      return { ...message, content } as ChatMessage;
    }),
  );
}

export async function describeImagesForTextModel(
  items: ContextItem[],
  extras: ToolExtras,
): Promise<ContextItem[]> {
  if (!items.some((item) => item.imageUrl)) return items;
  if (seesImages(extras.config?.selectedModelByRole?.chat)) return items;
  const describer = imageDescriber(extras.config);
  if (!describer) {
    // Text-only model and no Image description model: never pass the
    // image through silently. Replace it with a clear hint. Text
    // results are unaffected. Declared image-output MCP tools are
    // gated before the call (issue 446); this covers image results
    // from tools that did not declare image output.
    return items.map(({ imageUrl, ...item }) =>
      imageUrl
        ? {
            ...item,
            content: `${item.description || item.name}: screenshot/image omitted. The selected model cannot see images and no Image description model is configured. Pick an Image description model in Settings, switch to a vision model, or use a text-output tool instead.`,
          }
        : item,
    );
  }
  // Mixed image+text contract after execution: describe the image
  // when possible, otherwise strip it with a notice. Separate text
  // items in the same result are preserved either way. A
  // describer failure here must not throw: the tool already ran,
  // possibly with side effects, so an error would lose the text
  // result and invite a retry of a completed call.
  return Promise.all(
    items.map(async ({ imageUrl, ...item }) => {
      if (!imageUrl) return item;
      try {
        const reply = await describer.chat(
          [
            {
              role: "user",
              content: [
                {
                  type: "text",
                  text: IMAGE_DESCRIPTION_PROMPT,
                },
                { type: "imageUrl", imageUrl: { url: imageUrl } },
              ],
            },
          ],
          extras.abortSignal ?? new AbortController().signal,
          { reasoning: false, maxTokens: 4096 },
        );
        const described = `${item.description || item.name}: you cannot see images, so the image model ${describer.title} looked at it. What it shows:\n${renderChatMessage(reply).trim()}`;
        return { ...item, content: described };
      } catch (error) {
        if (extras.abortSignal?.aborted) {
          throw labelDescriberError(describer, error);
        }
        const notice = `${item.description || item.name}: image omitted, it could not be described by the Image description model ${describer.title}. The tool already ran, so its text result above is preserved. Do not retry this tool to get the image; use a text-output tool instead, or report that the image could not be described.`;
        return { ...item, content: notice };
      }
    }),
  );
}

export const readImageImpl: ToolImpl = async (args, extras) => {
  if (!canSeeImages(extras.config)) {
    return visionLimitationResult(extras.config, "The image was not read.");
  }
  const filepath = getStringArg(args, "filepath");
  if (!extras.ide.readFileBinary) {
    throw new Error("Reading image files is not available in this app.");
  }
  if (hasPdfExtension(filepath)) {
    const pdfPath = await resolveInputPath(extras.ide, filepath);
    if (
      !pdfPath ||
      (pdfPath.isWithinWorkspace && !(await extras.ide.fileExists(pdfPath.uri)))
    ) {
      return await missingFileRecoveryResult(
        extras.ide,
        filepath,
        extras.sessionId,
      );
    }
    throwIfFileIsSecurityConcern(pdfPath.displayPath);
    return readPdfPageImage(
      extras.ide,
      pdfPath,
      args.page === undefined ? undefined : getNumberArg(args, "page"),
    );
  }
  let resolvedPath: ResolvedPath;
  const initialPath = await resolveInputPath(extras.ide, filepath);
  let relativeToWorkspace: string | undefined;
  let repairedPath: string | undefined;

  // Repair a guessed path instead of dead-ending the model: when the
  // requested path does not exist but exactly one workspace image has
  // that name (case and extension variants included), read that file
  // in this same call. Several exact matches are listed for an exact
  // retry and none is read. The search only names files inside the
  // workspace, the repaired path must resolve inside it and exist, and
  // the actual read still goes through ide.readFileBinary, so the
  // workspace filesystem policy and external approval flow are not
  // bypassed (a symlink escaping the workspace stays gated there).
  const tryRepairPath = async (): Promise<ResolvedPath | undefined> => {
    let matches: string[] = [];
    try {
      matches = await findExactImageBasenameMatches(extras.ide, filepath);
    } catch {
      matches = [];
    }
    if (matches.length > 1) {
      throw await buildMissingImageError(
        extras.ide,
        filepath,
        extras.sessionId,
        filepath,
        matches,
      );
    }
    if (matches.length === 1) {
      const candidate = await resolveInputPath(extras.ide, matches[0]);
      if (
        candidate?.isWithinWorkspace &&
        (await extras.ide.fileExists(candidate.uri))
      ) {
        throwIfFileIsSecurityConcern(candidate.displayPath);
        relativeToWorkspace = matches[0];
        repairedPath = matches[0];
        clearMissingPathRecord(extras.sessionId, filepath, "image");
        return candidate;
      }
    }
    return undefined;
  };

  if (initialPath) {
    resolvedPath = initialPath;
  } else {
    // Missing relative image: repair to a unique exact-name workspace
    // image when one exists, else answer with did-you-mean image files
    // and copy-the-exact-name guidance instead of a dead end, and
    // block identical repeats in this session (issue #143).
    const repaired = await tryRepairPath();
    if (!repaired) {
      throw await buildMissingImageError(
        extras.ide,
        filepath,
        extras.sessionId,
      );
    }
    resolvedPath = repaired;
  }
  throwIfFileIsSecurityConcern(resolvedPath.displayPath);

  // Absolute, tilde, and file:// paths resolve without an existence
  // check. A guessed absolute path inside the workspace gets the same
  // repair or recovery, keyed on the requested path with suggestions
  // collected from its workspace-relative form. Outside the workspace,
  // fileExists cannot distinguish denied from missing, so do not
  // pre-empt the read: the IDE checks existence before asking for
  // external read approval, and a not-found result is repaired or
  // converted to recovery below. Existing external files keep the
  // approval flow.
  if (!repairedPath) {
    try {
      const workspaceDirs = await extras.ide.getWorkspaceDirs();
      const { foundInDir, relativePathOrBasename } = findUriInDirs(
        resolvedPath.uri,
        workspaceDirs,
      );
      if (foundInDir) {
        relativeToWorkspace = relativePathOrBasename;
      }
    } catch {
      relativeToWorkspace = resolvedPath.isWithinWorkspace
        ? filepath
        : undefined;
    }
  }
  const existsInWorkspace =
    relativeToWorkspace !== undefined &&
    (await extras.ide.fileExists(resolvedPath.uri));
  if (!existsInWorkspace) {
    // Identical repeat of a path that already failed in this session
    // is refused before any read attempt, so it cannot re-prompt for
    // external read approval or loop on a raw ENOENT. A unique exact
    // workspace match still repairs it without an external read.
    if (hasMissingPathRecord(extras.sessionId, filepath, "image")) {
      const repaired = await tryRepairPath();
      if (!repaired) {
        throw await buildMissingImageError(
          extras.ide,
          filepath,
          extras.sessionId,
          relativeToWorkspace ?? filepath,
        );
      }
      resolvedPath = repaired;
    } else if (relativeToWorkspace !== undefined) {
      const repaired = await tryRepairPath();
      if (!repaired) {
        throw await buildMissingImageError(
          extras.ide,
          filepath,
          extras.sessionId,
          relativeToWorkspace,
        );
      }
      resolvedPath = repaired;
    }
  }

  const recordKey = readImageRecordKey(extras.sessionId, resolvedPath.uri);
  const lastRead = readImageRecords.get(recordKey);
  let fileChangedSinceRead = false;
  if (
    lastRead !== undefined &&
    Date.now() - lastRead.at < READ_IMAGE_REPEAT_WINDOW_MS
  ) {
    // A changed file is a new image, not a repeat: re-read it so size
    // limits and content checks apply to what is on disk now.
    try {
      const stats = (await extras.ide.getFileStats?.([resolvedPath.uri]))?.[
        resolvedPath.uri
      ];
      fileChangedSinceRead =
        stats !== undefined &&
        (stats.size !== lastRead.size ||
          (lastRead.lastModified !== undefined &&
            stats.lastModified !== lastRead.lastModified));
    } catch {
      fileChangedSinceRead = false;
    }
  }
  if (
    lastRead !== undefined &&
    !fileChangedSinceRead &&
    Date.now() - lastRead.at < READ_IMAGE_REPEAT_WINDOW_MS
  ) {
    return [
      {
        name: getUriPathBasename(resolvedPath.uri),
        description: resolvedPath.displayPath,
        content:
          `You already read "${resolvedPath.displayPath}" in this session ` +
          `and saw its contents. Do not call read_image again for this ` +
          `file. If your task is renaming images, your next tool call ` +
          `must be rename_file for "${resolvedPath.displayPath}" with a ` +
          `new name based on what you saw, before reading any other ` +
          `image. Otherwise answer from what you already saw.`,
        uri: { type: "file" as const, value: resolvedPath.uri },
      },
    ];
  }

  // The IDE enforces MAX_IMAGE_BYTES via stat before reading the file
  // into memory; the post-read check below covers IDEs that do not.
  let raw: Uint8Array;
  try {
    raw = await extras.ide.readFileBinary(resolvedPath.uri, MAX_IMAGE_BYTES);
  } catch (error) {
    // A nonexistent absolute or tilde path must surface as repair or
    // recovery guidance, never as a raw ENOENT the model loops on.
    // Approval denials and policy errors keep their own messages and
    // are never repaired around.
    const message = error instanceof Error ? error.message : String(error);
    const repaired =
      !repairedPath && /ENOENT|no such file|does not exist/i.test(message)
        ? await tryRepairPath()
        : undefined;
    if (repaired) {
      resolvedPath = repaired;
      raw = await extras.ide.readFileBinary(resolvedPath.uri, MAX_IMAGE_BYTES);
    } else if (/ENOENT|no such file|does not exist/i.test(message)) {
      throw await buildMissingImageError(
        extras.ide,
        filepath,
        extras.sessionId,
        relativeToWorkspace ?? filepath,
      );
    } else {
      throw error;
    }
  }
  clearMissingPathRecord(extras.sessionId, filepath, "image");
  if (relativeToWorkspace && relativeToWorkspace !== filepath) {
    clearMissingPathRecord(extras.sessionId, relativeToWorkspace, "image");
  }
  if (raw.byteLength > MAX_IMAGE_BYTES) {
    throw new Error(
      `Image "${filepath}" is ${(raw.byteLength / 1024 / 1024).toFixed(1)} MB, over the ${MAX_IMAGE_BYTES / 1024 / 1024} MB limit for read_image. Downscale it first (e.g. with ImageMagick convert -resize 1024x) and read the smaller copy.`,
    );
  }
  const sniffed = sniffImage(raw);
  if (!sniffed) {
    throw new Error(
      `"${filepath}" is not a supported image file (its contents do not match PNG, JPEG, GIF or WebP, whatever its name suggests). Use read_file for text files.`,
    );
  }
  if ("unsupported" in sniffed) {
    throw new Error(
      `"${filepath}" is a ${sniffed.unsupported} image, which vision models do not accept here. Convert it to JPEG or PNG first (e.g. export/share as JPEG from the phone, or ImageMagick: magick input.${sniffed.unsupported.toLowerCase()} output.jpg) and read the converted copy.`,
    );
  }
  let lastModified: number | undefined;
  try {
    lastModified = (await extras.ide.getFileStats?.([resolvedPath.uri]))?.[
      resolvedPath.uri
    ]?.lastModified;
  } catch {
    lastModified = undefined;
  }
  readImageRecords.set(recordKey, {
    at: Date.now(),
    size: raw.byteLength,
    lastModified,
  });
  const bytes = stripImageMetadata(raw, sniffed.mime);
  const dims = imageDimensions(bytes, sniffed.mime);
  const dimsText = dims ? ` (${dims.width}x${dims.height})` : "";
  const base64 = Buffer.from(bytes).toString("base64");
  return [
    {
      name: getUriPathBasename(resolvedPath.uri),
      description: `${resolvedPath.displayPath}${dimsText}`,
      content:
        (repairedPath
          ? `Requested path "${filepath}" does not exist; the unique ` +
            `workspace image with that exact name is "${repairedPath}", ` +
            `and that file was read instead. Use "${repairedPath}" ` +
            `exactly, character for character, for any rename_file call. `
          : "") +
        `Image ${resolvedPath.displayPath}${dimsText} is attached below as image input: you can see it now. Base your answer or filename on what is visibly in it, and never claim you cannot view it. Never write image links. If asked to rename it, your next tool call must be rename_file for this exact file, before reading any other image. Never call read_image again for this file, never use a shell mv command and never a text edit.`,
      imageUrl: `data:${sniffed.mime};base64,${base64}`,
      uri: { type: "file" as const, value: resolvedPath.uri },
    },
  ];
};
