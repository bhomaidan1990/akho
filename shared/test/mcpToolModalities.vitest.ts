import { describe, expect, it } from "vitest";
import {
  deriveMcpModelCapability,
  evaluateMcpToolCapability,
  normalizeMcpToolModalities,
  resolveMcpToolModalities,
} from "../context/mcp/mcpToolModalities";

describe("MCP tool modality resolution (issue 446)", () => {
  it("prefers the server _meta declaration over preset and schema", () => {
    const resolved = resolveMcpToolModalities(
      {
        _meta: {
          "continue/modalities": { input: ["text"], output: ["image"] },
        },
        inputSchema: {
          type: "object",
          properties: { photo: { type: "string", format: "binary" } },
        },
      },
      { input: ["text"], output: ["text"] },
    );
    // Most restrictive output wins: image is kept, the preset text
    // claim does not narrow it away.
    expect(resolved.output).toContain("image");
    expect(resolved.source).toBe("meta");
  });

  it("uses the preset declaration when the server declares nothing", () => {
    const resolved = resolveMcpToolModalities(
      { inputSchema: { type: "object" } },
      { input: ["text"], output: ["image", "text"] },
    );
    expect(resolved.output).toEqual(["image", "text"]);
    expect(resolved.source).toBe("preset");
  });

  it("infers binary, not image, from binary and byte schema signals", () => {
    for (const format of ["binary", "byte"]) {
      const binary = resolveMcpToolModalities({
        inputSchema: {
          type: "object",
          properties: { upload: { type: "string", format } },
        },
        outputSchema: {
          type: "object",
          properties: { blob: { type: "string", format } },
        },
      } as any);
      expect(binary.input).toContain("binary");
      expect(binary.input).not.toContain("image");
      expect(binary.output).toContain("binary");
      expect(binary.output).not.toContain("image");
      expect(binary.source).toBe("schema");
      // Binary output is unknown content, not declared image output,
      // so the capability gate does not block it.
      expect(
        evaluateMcpToolCapability(binary, {
          chatSeesImages: false,
          hasImageDescriber: false,
        }).allowed,
      ).toBe(true);
    }
    const media = resolveMcpToolModalities({
      inputSchema: {
        type: "object",
        properties: {
          picture: { type: "string", contentMediaType: "image/png" },
        },
      },
    });
    expect(media.input).toContain("image");
  });

  it("infers image output from an output schema image signal", () => {
    const resolved = resolveMcpToolModalities({
      inputSchema: { type: "object" },
      outputSchema: {
        type: "object",
        properties: {
          shot: { type: "string", contentMediaType: "image/png" },
        },
      },
    } as any);
    expect(resolved.output).toContain("image");
    expect(resolved.source).toBe("schema");
  });

  it("defaults to text in and text out", () => {
    expect(
      resolveMcpToolModalities({ inputSchema: { type: "object" } }),
    ).toEqual({ input: ["text"], output: ["text"], source: "default" });
  });

  it("rejects malformed declarations instead of trusting them", () => {
    expect(normalizeMcpToolModalities("image")).toBeUndefined();
    expect(
      normalizeMcpToolModalities({ input: ["audio"], output: [] }),
    ).toEqual({});
    // Partial declaration: the missing side stays missing here so
    // resolution can merge it from preset or schema, not text.
    expect(
      normalizeMcpToolModalities({ output: ["image", "image", "bogus"] }),
    ).toEqual({ output: ["image"] });
    expect(normalizeMcpToolModalities({ output: ["bogus"] })).toEqual({});
  });
});

describe("MCP tool capability gate matrix (issue 446)", () => {
  const imageOut = { input: ["text" as const], output: ["image" as const] };
  const textOut = { input: ["text" as const], output: ["text" as const] };

  it("blocks image output for a non-vision model without a describer", () => {
    const gate = evaluateMcpToolCapability(imageOut, {
      chatSeesImages: false,
      hasImageDescriber: false,
    });
    expect(gate.allowed).toBe(false);
    expect(gate.unavailableReason).toContain("cannot see images");
    expect(gate.unavailableReason).toContain("Image description model");
    expect(gate.unavailableReason).toContain("text-output tool");
  });

  it("allows image output for a vision model", () => {
    expect(
      evaluateMcpToolCapability(imageOut, {
        chatSeesImages: true,
        hasImageDescriber: false,
      }).allowed,
    ).toBe(true);
  });

  it("allows image output when a describer will transform it", () => {
    expect(
      evaluateMcpToolCapability(imageOut, {
        chatSeesImages: false,
        hasImageDescriber: true,
      }).allowed,
    ).toBe(true);
  });

  it("never gates text output", () => {
    expect(
      evaluateMcpToolCapability(textOut, {
        chatSeesImages: false,
        hasImageDescriber: false,
      }).allowed,
    ).toBe(true);
  });

  it("merges a partial _meta declaration with preset and schema sides", () => {
    const preset = {
      input: ["text" as const],
      output: ["image" as const, "text" as const],
    };
    // Missing output side comes from the preset, not default text.
    expect(
      resolveMcpToolModalities(
        { _meta: { "continue/modalities": { input: ["text"] } } },
        preset,
      ).output,
    ).toContain("image");
    // Missing input side comes from schema inference.
    const merged = resolveMcpToolModalities({
      _meta: { "continue/modalities": { output: ["image"] } },
      inputSchema: {
        type: "object",
        properties: {
          picture: { type: "string", contentMediaType: "image/png" },
        },
      },
    });
    expect(merged.input).toContain("image");
    expect(merged.output).toContain("image");
  });

  it("an invalid _meta side falls back instead of defaulting to text", () => {
    const resolved = resolveMcpToolModalities(
      {
        _meta: {
          "continue/modalities": { input: ["text"], output: ["bogus"] },
        },
      },
      { input: ["text"], output: ["image", "text"] },
    );
    expect(resolved.output).toContain("image");
    const schemaFallback = resolveMcpToolModalities({
      _meta: { "continue/modalities": { output: "audio" } },
      outputSchema: {
        type: "object",
        properties: {
          shot: { type: "string", contentMediaType: "image/png" },
        },
      },
    } as any);
    expect(schemaFallback.output).toContain("image");
  });

  it("server _meta cannot narrow preset image output", () => {
    const resolved = resolveMcpToolModalities(
      { _meta: { "continue/modalities": { output: ["text"] } } },
      { input: ["text"], output: ["image", "text"] },
    );
    expect(resolved.output).toContain("image");
    expect(
      evaluateMcpToolCapability(resolved, {
        chatSeesImages: false,
        hasImageDescriber: false,
      }).allowed,
    ).toBe(false);
  });

  it("derives chat and describer capability separately, missing is false", () => {
    expect(deriveMcpModelCapability()).toEqual({
      chatSeesImages: false,
      hasImageDescriber: false,
    });
    expect(deriveMcpModelCapability(null)).toEqual({
      chatSeesImages: false,
      hasImageDescriber: false,
    });
    expect(
      deriveMcpModelCapability({
        chatSeesImages: true,
        describerSeesImages: true,
      }),
    ).toEqual({ chatSeesImages: true, hasImageDescriber: false });
    expect(
      deriveMcpModelCapability({
        chatSeesImages: false,
        describerSeesImages: true,
      }),
    ).toEqual({ chatSeesImages: false, hasImageDescriber: true });
    expect(
      deriveMcpModelCapability({
        chatSeesImages: false,
        describerSeesImages: false,
      }),
    ).toEqual({ chatSeesImages: false, hasImageDescriber: false });
  });

  it("gate fails closed on missing capability or modalities, mixed blocks", () => {
    const mixed = {
      input: ["text" as const],
      output: ["image" as const, "text" as const],
    };
    // Mixed image+text is gated before the call: the text part is
    // not assumed to substitute for the image. After execution the
    // text part is preserved with a notice instead of an error.
    expect(evaluateMcpToolCapability(mixed, undefined as any).allowed).toBe(
      false,
    );
    expect(
      evaluateMcpToolCapability(undefined as any, {
        chatSeesImages: true,
        hasImageDescriber: false,
      }).allowed,
    ).toBe(false);
    expect(
      evaluateMcpToolCapability(
        { input: ["text"], output: ["binary", "text"] } as any,
        { chatSeesImages: false, hasImageDescriber: false },
      ).allowed,
    ).toBe(true);
  });
});
