import crypto from "node:crypto";

export class OriginalStore {
  private readonly entries = new Map<string, string>();
  private size = 0;

  put(text: string, maxChars: number): string {
    const ref = crypto
      .createHash("sha256")
      .update(text)
      .digest("hex")
      .slice(0, 12);
    const existing = this.entries.get(ref);
    if (existing !== undefined) {
      this.entries.delete(ref);
      this.entries.set(ref, existing);
      return ref;
    }
    this.entries.set(ref, text);
    this.size += text.length;
    for (const [oldest, value] of this.entries) {
      if (this.size <= maxChars || oldest === ref) break;
      this.entries.delete(oldest);
      this.size -= value.length;
    }
    return ref;
  }

  get(ref: string): string | undefined {
    const text = this.entries.get(ref);
    if (text !== undefined) {
      this.entries.delete(ref);
      this.entries.set(ref, text);
    }
    return text;
  }
}

export const originalStore = new OriginalStore();
