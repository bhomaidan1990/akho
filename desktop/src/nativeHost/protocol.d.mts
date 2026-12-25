export declare function encodeNativeMessage(
  message: Record<string, unknown>,
  maxMessageBytes?: number,
): Buffer;

export declare class NativeMessageDecoder {
  constructor(maxMessageBytes?: number);
  push(chunk: Buffer | Uint8Array): Record<string, unknown>[];
  finish(): void;
}
