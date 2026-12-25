const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true });
const CROCKFORD = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";

export interface SigningIdentity {
  publicKey: CryptoKey;
  privateKey: CryptoKey;
  publicKeySpki: string;
  privateKeyPkcs8: string;
}

export interface EphemeralKeyPair {
  publicKey: CryptoKey;
  privateKey: CryptoKey;
  publicKeySpki: string;
}

export interface TrafficKeys {
  sendKey: CryptoKey;
  receiveKey: CryptoKey;
}

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  return Uint8Array.from(bytes).buffer;
}

function subtle(): SubtleCrypto {
  if (!globalThis.crypto?.subtle) {
    throw new Error("WebCrypto is unavailable");
  }
  return globalThis.crypto.subtle;
}

export function toBase64(bytes: ArrayBuffer | Uint8Array): string {
  const view = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  let binary = "";
  for (let offset = 0; offset < view.length; offset += 0x8000) {
    binary += String.fromCharCode(...view.subarray(offset, offset + 0x8000));
  }
  return btoa(binary);
}

export function fromBase64(value: string): Uint8Array {
  const binary = atob(value);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

const BINARY_TRANSCRIPT_FIELDS = new Set([
  "desktopEphemeralPublicKey",
  "desktopNonce",
  "desktopNoncePrefix",
  "extensionEphemeralPublicKey",
  "extensionNonce",
  "extensionNoncePrefix",
  "extensionPublicKey",
  "desktopPublicKey",
]);

const HASH_TRANSCRIPT_FIELDS = new Set([
  "capabilitySetHash",
  "desktopFingerprint",
  "extensionFingerprint",
  "originGrantHash",
  "transcriptHash",
]);

function concatBytes(parts: Uint8Array[]): Uint8Array {
  const size = parts.reduce((total, part) => total + part.length, 0);
  const output = new Uint8Array(size);
  let offset = 0;
  for (const part of parts) {
    output.set(part, offset);
    offset += part.length;
  }
  return output;
}

function encodeLengthPrefixed(bytes: Uint8Array): Uint8Array {
  if (bytes.length > 0xffffffff)
    throw new Error("Transcript field exceeds the binary encoding limit");
  const prefix = new Uint8Array(4);
  new DataView(prefix.buffer).setUint32(0, bytes.length, false);
  return concatBytes([prefix, bytes]);
}

function encodeUint64(value: number): Uint8Array {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new Error("Transcript integers must be non-negative safe integers");
  }
  const bytes = new Uint8Array(8);
  new DataView(bytes.buffer).setBigUint64(0, BigInt(value), false);
  return bytes;
}

function encodeBinaryValue(value: unknown, fieldName?: string): Uint8Array {
  if (value === null) return new Uint8Array([0]);
  if (typeof value === "string") {
    let bytes: Uint8Array;
    let tag = 1;
    if (fieldName && BINARY_TRANSCRIPT_FIELDS.has(fieldName)) {
      bytes = fromBase64(value);
      tag = 4;
    } else if (fieldName && HASH_TRANSCRIPT_FIELDS.has(fieldName)) {
      if (!/^[0-9a-f]{64}$/i.test(value)) {
        throw new Error(
          `Transcript hash field ${fieldName} must be 32-byte hexadecimal`,
        );
      }
      bytes = Uint8Array.from(
        value.match(/.{2}/g)!.map((part) => Number.parseInt(part, 16)),
      );
      tag = 4;
    } else {
      bytes = encoder.encode(value);
    }
    return concatBytes([new Uint8Array([tag]), encodeLengthPrefixed(bytes)]);
  }
  if (typeof value === "boolean") return new Uint8Array([2, value ? 1 : 0]);
  if (typeof value === "number")
    return concatBytes([new Uint8Array([3]), encodeUint64(value)]);
  if (value instanceof Uint8Array)
    return concatBytes([new Uint8Array([4]), encodeLengthPrefixed(value)]);
  if (Array.isArray(value)) {
    const parts = [new Uint8Array([5]), encodeUint64(value.length)];
    for (const item of value) parts.push(encodeBinaryValue(item));
    return concatBytes(parts);
  }
  if (value && typeof value === "object") {
    const record = value as Record<string, unknown>;
    const keys = Object.keys(record).sort();
    const parts = [new Uint8Array([6]), encodeUint64(keys.length)];
    for (const key of keys) {
      parts.push(encodeLengthPrefixed(encoder.encode(key)));
      parts.push(encodeBinaryValue(record[key], key));
    }
    return concatBytes(parts);
  }
  throw new Error("Transcript contains a non-canonical value");
}

/**
 * Domain-separated canonical binary encoding. Object fields are sorted by
 * UTF-8 key order; integers are unsigned big-endian and strings/bytes carry
 * 32-bit big-endian lengths. This avoids signing JSON serialization.
 */
export function encodeCanonicalTranscript(
  domain: string,
  transcript: unknown,
): Uint8Array {
  return concatBytes([
    encodeLengthPrefixed(encoder.encode(domain)),
    encodeBinaryValue(transcript),
  ]);
}

export function canonicalJson(value: unknown): string {
  const visit = (item: unknown): unknown => {
    if (Array.isArray(item)) return item.map(visit);
    if (item && typeof item === "object") {
      const record = item as Record<string, unknown>;
      return Object.fromEntries(
        Object.keys(record)
          .sort()
          .map((key) => [key, visit(record[key])]),
      );
    }
    if (
      item === null ||
      typeof item === "string" ||
      typeof item === "boolean" ||
      (typeof item === "number" && Number.isFinite(item))
    ) {
      return item;
    }
    throw new Error("Transcript contains a non-canonical value");
  };
  return JSON.stringify(visit(value));
}

export async function sha256(value: string | Uint8Array): Promise<Uint8Array> {
  const bytes = typeof value === "string" ? encoder.encode(value) : value;
  return new Uint8Array(await subtle().digest("SHA-256", toArrayBuffer(bytes)));
}

export async function publicKeyFingerprint(
  publicKeySpki: string,
): Promise<string> {
  const domain = encoder.encode("continue-browser-public-key-fingerprint-v1\0");
  const keyBytes = fromBase64(publicKeySpki);
  const transcript = new Uint8Array(domain.length + keyBytes.length);
  transcript.set(domain, 0);
  transcript.set(keyBytes, domain.length);
  const digest = await sha256(transcript);
  return [...digest]
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("")
    .toUpperCase();
}

export async function generateSigningIdentity(): Promise<SigningIdentity> {
  const pair = (await subtle().generateKey(
    { name: "ECDSA", namedCurve: "P-256" },
    true,
    ["sign", "verify"],
  )) as CryptoKeyPair;
  const [publicKeySpki, privateKeyPkcs8] = await Promise.all([
    subtle().exportKey("spki", pair.publicKey),
    subtle().exportKey("pkcs8", pair.privateKey),
  ]);
  const privateKey = await importSigningPrivateKey(toBase64(privateKeyPkcs8));
  return {
    publicKey: pair.publicKey,
    privateKey,
    publicKeySpki: toBase64(publicKeySpki),
    privateKeyPkcs8: toBase64(privateKeyPkcs8),
  };
}

export async function importSigningPublicKey(
  publicKeySpki: string,
): Promise<CryptoKey> {
  return await subtle().importKey(
    "spki",
    toArrayBuffer(fromBase64(publicKeySpki)),
    { name: "ECDSA", namedCurve: "P-256" },
    true,
    ["verify"],
  );
}

export async function importSigningPrivateKey(
  privateKeyPkcs8: string,
): Promise<CryptoKey> {
  return await subtle().importKey(
    "pkcs8",
    toArrayBuffer(fromBase64(privateKeyPkcs8)),
    { name: "ECDSA", namedCurve: "P-256" },
    false,
    ["sign"],
  );
}

export async function signTranscript(
  privateKey: CryptoKey,
  transcript: unknown,
  domain = "continue-browser-pairing-v1",
): Promise<string> {
  const message = encodeCanonicalTranscript(domain, transcript);
  const signature = await subtle().sign(
    { name: "ECDSA", hash: "SHA-256" },
    privateKey,
    toArrayBuffer(message),
  );
  return toBase64(signature);
}

export async function verifyTranscript(
  publicKey: CryptoKey,
  transcript: unknown,
  signature: string,
  domain = "continue-browser-pairing-v1",
): Promise<boolean> {
  const message = encodeCanonicalTranscript(domain, transcript);
  try {
    return await subtle().verify(
      { name: "ECDSA", hash: "SHA-256" },
      publicKey,
      toArrayBuffer(fromBase64(signature)),
      toArrayBuffer(message),
    );
  } catch {
    return false;
  }
}

export async function generateEphemeralKeyPair(): Promise<EphemeralKeyPair> {
  const pair = (await subtle().generateKey(
    { name: "ECDH", namedCurve: "P-256" },
    true,
    ["deriveBits"],
  )) as CryptoKeyPair;
  const publicKeySpki = await subtle().exportKey("spki", pair.publicKey);
  return {
    publicKey: pair.publicKey,
    privateKey: pair.privateKey,
    publicKeySpki: toBase64(publicKeySpki),
  };
}

export async function importEphemeralPublicKey(
  publicKeySpki: string,
): Promise<CryptoKey> {
  return await subtle().importKey(
    "spki",
    toArrayBuffer(fromBase64(publicKeySpki)),
    { name: "ECDH", namedCurve: "P-256" },
    true,
    [],
  );
}

export async function deriveSharedSecret(
  privateKey: CryptoKey,
  peerPublicKeySpki: string,
): Promise<Uint8Array> {
  const peer = await importEphemeralPublicKey(peerPublicKeySpki);
  return new Uint8Array(
    await subtle().deriveBits({ name: "ECDH", public: peer }, privateKey, 256),
  );
}

export async function deriveTrafficKeys(
  sharedSecret: Uint8Array,
  transcript: unknown,
  role: "desktop" | "extension",
): Promise<TrafficKeys> {
  const transcriptBytes = encodeCanonicalTranscript(
    "continue-browser-session-keys-v1",
    transcript,
  );
  const salt = await sha256(transcriptBytes);
  const material = await subtle().importKey(
    "raw",
    toArrayBuffer(sharedSecret),
    "HKDF",
    false,
    ["deriveKey"],
  );
  const derive = (direction: "desktop-to-extension" | "extension-to-desktop") =>
    subtle().deriveKey(
      {
        name: "HKDF",
        hash: "SHA-256",
        salt: toArrayBuffer(salt),
        info: toArrayBuffer(
          encoder.encode("continue-browser-session-v1:" + direction),
        ),
      },
      material,
      { name: "AES-GCM", length: 256 },
      false,
      ["encrypt", "decrypt"],
    );
  const [desktopToExtension, extensionToDesktop] = await Promise.all([
    derive("desktop-to-extension"),
    derive("extension-to-desktop"),
  ]);
  return role === "desktop"
    ? { sendKey: desktopToExtension, receiveKey: extensionToDesktop }
    : { sendKey: extensionToDesktop, receiveKey: desktopToExtension };
}

/** Ten-character Crockford authentication string grouped 4-4-2. */
export async function shortAuthenticationString(
  transcript: unknown,
): Promise<string> {
  const digest = await sha256(
    encodeCanonicalTranscript("continue-browser-sas-v1", transcript),
  );
  let accumulator = 0;
  let bits = 0;
  const symbols: string[] = [];
  for (const byte of digest) {
    accumulator = (accumulator << 8) | byte;
    bits += 8;
    while (bits >= 5 && symbols.length < 9) {
      bits -= 5;
      symbols.push(CROCKFORD[(accumulator >>> bits) & 31]);
    }
    if (symbols.length === 9) break;
  }
  const value = symbols.reduce(
    (sum, symbol) => (sum * 33 + CROCKFORD.indexOf(symbol)) % 32,
    0,
  );
  symbols.push(CROCKFORD[value]);
  return (
    symbols.slice(0, 4).join("") +
    "-" +
    symbols.slice(4, 8).join("") +
    "-" +
    symbols.slice(8, 10).join("")
  );
}

export interface EncryptedBrowserFrame {
  type: "session:frame";
  sessionId: string;
  direction: "desktop-to-extension" | "extension-to-desktop";
  epoch: number;
  sequence: number;
  nonce: string;
  ciphertext: string;
  messageType: string;
}

export async function encryptBrowserFrame(
  key: CryptoKey,
  noncePrefix: Uint8Array,
  session: {
    sessionId: string;
    direction: "desktop-to-extension" | "extension-to-desktop";
    workspaceId: string;
    engineGeneration: number;
    browserRunId: string;
    epoch: number;
  },
  sequence: number,
  message: Record<string, unknown>,
): Promise<EncryptedBrowserFrame> {
  if (
    noncePrefix.length !== 4 ||
    !Number.isSafeInteger(sequence) ||
    sequence < 0
  ) {
    throw new Error("Invalid browser frame nonce or sequence");
  }
  const nonce = new Uint8Array(12);
  nonce.set(noncePrefix, 0);
  const view = new DataView(nonce.buffer);
  view.setBigUint64(4, BigInt(sequence), false);
  if (typeof message.type !== "string" || message.type.length === 0) {
    throw new Error("Browser frame payload requires a message type");
  }
  const aad = encodeCanonicalTranscript("continue-browser-frame-aad-v1", {
    protocol: BROWSER_PROTOCOL_VERSION,
    messageType: message.type,
    direction: session.direction,
    sessionId: session.sessionId,
    workspaceId: session.workspaceId,
    engineGeneration: session.engineGeneration,
    browserRunId: session.browserRunId,
    epoch: session.epoch,
    sequence,
  });
  const ciphertext = await subtle().encrypt(
    {
      name: "AES-GCM",
      iv: toArrayBuffer(nonce),
      additionalData: toArrayBuffer(aad),
      tagLength: 128,
    },
    key,
    toArrayBuffer(encoder.encode(canonicalJson(message))),
  );
  return {
    type: "session:frame",
    sessionId: session.sessionId,
    direction: session.direction,
    epoch: session.epoch,
    sequence,
    nonce: toBase64(nonce),
    ciphertext: toBase64(ciphertext),
    messageType: message.type,
  };
}

export async function decryptBrowserFrame(
  key: CryptoKey,
  expectedNoncePrefix: Uint8Array,
  session: {
    sessionId: string;
    direction: "desktop-to-extension" | "extension-to-desktop";
    workspaceId: string;
    engineGeneration: number;
    browserRunId: string;
    epoch: number;
  },
  expectedSequence: number,
  frame: EncryptedBrowserFrame,
): Promise<Record<string, unknown>> {
  if (
    frame.type !== "session:frame" ||
    frame.sessionId !== session.sessionId ||
    frame.direction !== session.direction ||
    frame.epoch !== session.epoch ||
    frame.sequence !== expectedSequence ||
    typeof frame.messageType !== "string" ||
    frame.messageType.length === 0
  ) {
    throw new Error("Browser session frame binding or sequence mismatch");
  }
  const nonce = fromBase64(frame.nonce);
  if (
    nonce.length !== 12 ||
    expectedNoncePrefix.length !== 4 ||
    !nonce
      .subarray(0, 4)
      .every((byte, index) => byte === expectedNoncePrefix[index])
  ) {
    throw new Error("Browser session nonce prefix mismatch");
  }
  const view = new DataView(nonce.buffer, nonce.byteOffset, nonce.byteLength);
  if (view.getBigUint64(4, false) !== BigInt(expectedSequence)) {
    throw new Error("Browser session nonce sequence mismatch");
  }
  const aad = encodeCanonicalTranscript("continue-browser-frame-aad-v1", {
    protocol: BROWSER_PROTOCOL_VERSION,
    messageType: frame.messageType,
    direction: session.direction,
    sessionId: session.sessionId,
    workspaceId: session.workspaceId,
    engineGeneration: session.engineGeneration,
    browserRunId: session.browserRunId,
    epoch: session.epoch,
    sequence: expectedSequence,
  });
  const plaintext = await subtle().decrypt(
    {
      name: "AES-GCM",
      iv: toArrayBuffer(nonce),
      additionalData: toArrayBuffer(aad),
      tagLength: 128,
    },
    key,
    toArrayBuffer(fromBase64(frame.ciphertext)),
  );
  const parsed = JSON.parse(decoder.decode(plaintext));
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("Browser session payload must be an object");
  }
  if (parsed.type !== frame.messageType) {
    throw new Error(
      "Browser frame message type does not match authenticated metadata",
    );
  }
  return parsed as Record<string, unknown>;
}

export const BROWSER_PROTOCOL_VERSION = 1;
export const BROWSER_PROTOCOL_MINOR_VERSION = 0;
export const BROWSER_CAPABILITY_VERSION = 1;
export const BROWSER_CAPABILITIES = [
  "action-plan",
  "click",
  "fill",
  "inspect-form",
  "list-tabs",
  "press-key",
  "read-console",
  "read-cursor",
  "read-page",
  "run-javascript",
  "scroll",
  "select",
  "set-checked",
  "submit-form",
  "wait",
] as const;

export async function browserCapabilitySetHash(): Promise<string> {
  const digest = await sha256(
    "continue-browser-capability-set-v1\0" +
      canonicalJson({
        version: BROWSER_CAPABILITY_VERSION,
        capabilities: BROWSER_CAPABILITIES,
      }),
  );
  return [...digest].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}
