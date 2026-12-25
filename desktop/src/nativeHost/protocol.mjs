const DEFAULT_MAX_MESSAGE_BYTES = 64 * 1024;
const UTF8_DECODER = new TextDecoder("utf-8", { fatal: true });
const EXTENSION_ID_PATTERN = /^[a-p]{32}$/;

/**
 * Encode one Chrome Native Messaging host frame. The four-byte little-endian
 * header is part of Chrome's transport contract; the body is UTF-8 JSON.
 */
export function encodeNativeMessage(
  message,
  maxMessageBytes = DEFAULT_MAX_MESSAGE_BYTES,
) {
  if (!isPlainRecord(message)) {
    throw new TypeError("Native Messaging payload must be a JSON object");
  }
  if (!Number.isSafeInteger(maxMessageBytes) || maxMessageBytes < 1) {
    throw new RangeError("maxMessageBytes must be a positive safe integer");
  }

  const serialized = JSON.stringify(message);
  if (typeof serialized !== "string") {
    throw new TypeError("Native Messaging payload is not serializable JSON");
  }

  const body = Buffer.from(serialized, "utf8");
  if (body.length === 0 || body.length > maxMessageBytes) {
    throw new RangeError(
      `Native Messaging payload exceeds the ${maxMessageBytes}-byte limit`,
    );
  }

  const header = Buffer.allocUnsafe(4);
  header.writeUInt32LE(body.length, 0);
  return Buffer.concat([header, body]);
}

/**
 * Incremental decoder for Chrome's length-prefixed Native Messaging stream.
 * It accepts split or coalesced frames while bounding retained partial data
 * to one maximum-sized message.
 */
export class NativeMessageDecoder {
  #buffer = Buffer.alloc(0);
  #failed = false;
  #ended = false;

  constructor(maxMessageBytes = DEFAULT_MAX_MESSAGE_BYTES) {
    if (!Number.isSafeInteger(maxMessageBytes) || maxMessageBytes < 1) {
      throw new RangeError("maxMessageBytes must be a positive safe integer");
    }
    this.maxMessageBytes = maxMessageBytes;
  }

  push(chunk) {
    this.#assertOpen();
    if (!(Buffer.isBuffer(chunk) || chunk instanceof Uint8Array)) {
      throw new TypeError("Native Messaging input must be bytes");
    }
    if (chunk.byteLength === 0) {
      return [];
    }

    const data = this.#buffer.length
      ? Buffer.concat([this.#buffer, Buffer.from(chunk)])
      : Buffer.from(chunk);
    const messages = [];
    let offset = 0;

    while (data.length - offset >= 4) {
      const messageLength = data.readUInt32LE(offset);
      if (messageLength === 0 || messageLength > this.maxMessageBytes) {
        this.#fail(
          new RangeError(
            `Invalid Native Messaging frame length: ${messageLength}`,
          ),
        );
      }

      const frameEnd = offset + 4 + messageLength;
      if (data.length < frameEnd) {
        break;
      }

      let parsed;
      try {
        parsed = JSON.parse(
          UTF8_DECODER.decode(data.subarray(offset + 4, frameEnd)),
        );
      } catch {
        this.#fail(new SyntaxError("Invalid Native Messaging JSON frame"));
      }
      if (!isPlainRecord(parsed)) {
        this.#fail(
          new TypeError("Native Messaging frame must contain a JSON object"),
        );
      }

      messages.push(parsed);
      offset = frameEnd;
    }

    this.#buffer = data.subarray(offset);
    if (this.#buffer.length > this.maxMessageBytes + 4) {
      this.#fail(new RangeError("Native Messaging partial frame is too large"));
    }
    return messages;
  }

  finish() {
    this.#assertOpen();
    this.#ended = true;
    if (this.#buffer.length !== 0) {
      this.#fail(new SyntaxError("Truncated Native Messaging frame"));
    }
  }

  #assertOpen() {
    if (this.#failed) {
      throw new Error(
        "Native Messaging decoder is unusable after a protocol error",
      );
    }
    if (this.#ended) {
      throw new Error("Native Messaging decoder has already been closed");
    }
  }

  #fail(error) {
    this.#failed = true;
    this.#buffer = Buffer.alloc(0);
    throw error;
  }
}

/**
 * Native Messaging's origin argument is only a filter, not authentication.
 * The authenticated browser handshake must still verify the extension key.
 */
export function isAllowedExtensionOrigin(originArgument, extensionId) {
  return (
    typeof extensionId === "string" &&
    EXTENSION_ID_PATTERN.test(extensionId) &&
    originArgument === `chrome-extension://${extensionId}/`
  );
}

function isPlainRecord(value) {
  return (
    value !== null &&
    typeof value === "object" &&
    !Array.isArray(value) &&
    Object.getPrototypeOf(value) === Object.prototype
  );
}
