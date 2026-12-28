import { describe, expect, it } from "vitest";

import {
  deriveModelKindClass,
  isModelKindClass,
  normalizeModelKindClass,
} from "../llm/modelKind";

describe("deriveModelKindClass (issue 477)", () => {
  it("classifies local, cloud, ssh, remote and unknown locations", () => {
    expect(
      deriveModelKindClass({
        provider: "ollama",
        apiBase: "http://localhost:11434",
        nativeTools: false,
      }),
    ).toBe("local/system-message");
    expect(
      deriveModelKindClass({
        provider: "ollama",
        apiBase: "http://127.0.0.1:11434",
        nativeTools: true,
      }),
    ).toBe("local/native-tool");
    expect(
      deriveModelKindClass({ provider: "anthropic", nativeTools: true }),
    ).toBe("cloud/native-tool");
    expect(
      deriveModelKindClass({
        provider: "openai",
        apiBase: "https://api.openai.com/v1",
        nativeTools: true,
      }),
    ).toBe("cloud/native-tool");
    expect(
      deriveModelKindClass({
        provider: "ollama",
        apiBase: "http://localhost:11435",
        origin: "ssh",
        nativeTools: true,
      }),
    ).toBe("ssh/native-tool");
    expect(
      deriveModelKindClass({
        provider: "ollama",
        apiBase: "http://192.168.1.20:11434",
        nativeTools: false,
      }),
    ).toBe("remote/system-message");
    expect(
      deriveModelKindClass({
        provider: "custom",
        apiBase: "https://models.example.com/v1",
        nativeTools: true,
      }),
    ).toBe("remote/native-tool");
    expect(
      deriveModelKindClass({
        provider: "openai",
        apiBase: "https://self-hosted.example.com/v1",
        nativeTools: true,
      }),
    ).toBe("remote/native-tool");
  });

  it("missing config records unknown without inventing a class", () => {
    expect(deriveModelKindClass()).toBe("unknown");
    expect(deriveModelKindClass(null)).toBe("unknown");
    expect(deriveModelKindClass({})).toBe("unknown");
    expect(deriveModelKindClass({ provider: "custom" })).toBe("unknown");
    expect(deriveModelKindClass({ provider: "ollama" })).toBe(
      "local/unknown-tools",
    );
    expect(deriveModelKindClass({ nativeTools: true })).toBe(
      "unknown/native-tool",
    );
  });

  it("endpoint wins over provider and malformed apiBase falls back safely", () => {
    expect(
      deriveModelKindClass({
        provider: "openai",
        apiBase: "http://localhost:8080/v1",
        nativeTools: false,
      }),
    ).toBe("local/system-message");
    expect(
      deriveModelKindClass({
        provider: "anthropic",
        apiBase: "not a url with spaces",
        nativeTools: true,
      }),
    ).toBe("cloud/native-tool");
  });

  it("only allowlisted coarse classes validate, never names or paths", () => {
    expect(isModelKindClass("local/native-tool")).toBe(true);
    expect(isModelKindClass("unknown")).toBe(true);
    expect(isModelKindClass("llama3.1:8b")).toBe(false);
    expect(isModelKindClass("/home/user/workspace")).toBe(false);
    expect(isModelKindClass("cloud/native-tool/extra")).toBe(false);
    expect(normalizeModelKindClass("gpt-secret-model")).toBe("unknown");
    expect(normalizeModelKindClass(undefined)).toBe("unknown");
    expect(normalizeModelKindClass("ssh/system-message")).toBe(
      "ssh/system-message",
    );
  });
});
