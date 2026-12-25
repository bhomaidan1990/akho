import { describe, expect, it } from "vitest";
import {
  redactChromeDevToolsHeaders,
  sanitizeChromeDevToolsToolResult,
} from "./chromeDevToolsPolicy";

describe("Chrome DevTools result policy", () => {
  it("redacts sensitive headers in text and structured content", () => {
    const result = sanitizeChromeDevToolsToolResult({
      content: [
        {
          type: "text",
          text: [
            "GET /api 200",
            "Authorization: Bearer secret-token",
            "Cookie: session=secret",
            '{"set-cookie":"id=secret","x-api-key":"secret","ok":"kept"}',
          ].join("\n"),
        },
      ],
      structuredContent: {
        headers: { Authorization: "Bearer secret", "content-type": "json" },
      },
    });
    const text = result.content[0].text as string;
    expect(text).not.toContain("secret");
    expect(text).toContain("[redacted]");
    expect(text).toContain('"ok":"kept"');
    expect(result.structuredContent).toEqual({
      headers: { Authorization: "[redacted]", "content-type": "json" },
    });
    expect(redactChromeDevToolsHeaders("x-auth-token: abc")).toBe(
      "x-auth-token: [redacted]",
    );
  });

  it("redacts complete JSON credential values containing escaped quotes", () => {
    const input =
      '{"Cookie":"session=first\\\";still-secret=second","nested":{"Authorization":"Bearer \\\"secret\\\""}}';
    const redacted = redactChromeDevToolsHeaders(input);
    expect(redacted).not.toContain("still-secret");
    expect(redacted).not.toContain("Bearer");
    expect(redacted).toContain('"Cookie":"[redacted]"');
    expect(redacted).toContain('"Authorization":"[redacted]"');
  });

  it("handles mixed-case header names and nested structured headers", () => {
    const result = sanitizeChromeDevToolsToolResult({
      content: [
        {
          type: "text",
          text: "request\n  SeT-CoOkIe: sid=private\nX-API-Key: private-key",
        },
      ],
      structuredContent: {
        response: { headers: { "sEt-CoOkIe": "sid=private" } },
      },
    });
    expect(result.content[0].text).not.toContain("private");
    expect(result.structuredContent).toEqual({
      response: { headers: { "sEt-CoOkIe": "[redacted]" } },
    });
  });

  it("caps text while preserving a bounded screenshot", () => {
    const image = "a".repeat(100_000);
    const result = sanitizeChromeDevToolsToolResult({
      content: [
        { type: "text", text: "x".repeat(50_000) },
        { type: "image", mimeType: "image/png", data: image },
      ],
    });
    expect((result.content[0].text as string).length).toBeLessThanOrEqual(
      32_000,
    );
    expect(result.content[1]).toEqual({
      type: "image",
      mimeType: "image/png",
      data: image,
    });
  });

  it("explains when oversized structured content is omitted", () => {
    const result = sanitizeChromeDevToolsToolResult({
      content: [{ type: "text", text: "request completed" }],
      structuredContent: { payload: "x".repeat(32_100) },
    });
    expect(result.structuredContent).toBeUndefined();
    expect(
      result.content.some(
        (item) =>
          item.type === "text" &&
          typeof item.text === "string" &&
          item.text.includes("Structured output omitted"),
      ),
    ).toBe(true);
  });

  it("omits oversized image data instead of returning it", () => {
    const result = sanitizeChromeDevToolsToolResult({
      content: [
        {
          type: "image",
          mimeType: "image/png",
          data: "a".repeat(2_000_001),
        },
      ],
    });
    expect(result.content[0].type).toBe("text");
    expect(result.content[0].text).toMatch(/Screenshot omitted/);
  });
});
