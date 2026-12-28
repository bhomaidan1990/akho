import { describe, expect, it } from "vitest";

import { ContinueError, ContinueErrorReason } from "../util/errors.js";
import {
  describeError,
  errorLogLine,
  errorNotice,
  redactSecrets,
} from "../util/errorReport.js";

describe("error taxonomy", () => {
  it.each([
    ["llm/streamChat", new Error("500 from server"), "provider", false],
    ["config/testCustomProvider", new Error("refused"), "provider", false],
    ["llm/compileChat", new Error("boom"), "context", false],
    ["llm/streamChat", new Error("Not enough context"), "context", false],
    ["conversation/compact", new Error("boom"), "context", true],
    ["webSearch/connect", new Error("DDGS CLI not found"), "ipc", false],
    [
      "audit/append",
      new Error("SQLITE_BUSY: database is locked"),
      "ipc",
      false,
    ],
    ["context/getSymbolsForFiles", new Error("boom"), "context", false],
    ["tools/ls", new Error("boom"), "tool", false],
    [
      "tools/read_file",
      new ContinueError(ContinueErrorReason.FileNotFound, "gone"),
      "filesystem",
      false,
    ],
    [
      "history/save",
      Object.assign(new Error("disk full"), { code: "ENOSPC" }),
      "filesystem",
      true,
    ],
    ["history/load", new Error("boom"), "ipc", true],
    ["showFile", "plain text", "ipc", true],
    [
      "desktop/modelState",
      new Error("Object has been destroyed"),
      "ipc",
      false,
    ],
    [
      "desktop/updateSharedConfig",
      new Error("Engine stopped; request terminated"),
      "ipc",
      false,
    ],
    [
      "conversation/compact",
      Object.assign(new Error("Engine stopped; request terminated"), {
        code: "engine-stopped",
      }),
      "context",
      false,
    ],
    [
      "navigateTo",
      Object.assign(new Error("Engine stopped; request terminated"), {
        code: "engine-stopped",
      }),
      "ipc",
      false,
    ],
    [
      "config/updateSharedConfig",
      new Error("Engine is stopping; message not sent"),
      "ipc",
      false,
    ],
  ])("%s: %s is %s, popup %s", (source, error, category, popup) => {
    expect(describeError(source, error)).toMatchObject({
      category,
      popup,
      source,
    });
  });

  it("writes one parseable log line without the secret", () => {
    const line = errorLogLine(
      describeError("history/load", new Error('bad\napiKey: "abc123"')),
    );
    expect(line).not.toContain("\n");
    expect(line).not.toContain("abc123");
    expect(JSON.parse(line.replace("[error] ", ""))).toMatchObject({
      category: "ipc",
      source: "history/load",
    });
  });

  it("tells the user what kind of problem it is", () => {
    expect(errorNotice(describeError("history/load", new Error("boom")))).toBe(
      "Something went wrong in the app: boom",
    );
  });
});

describe("redactSecrets", () => {
  it.each([
    "Authorization: Bearer abcdef123456",
    "x-api-key: fake-value-1",
    '{"apiKey": "fake-value-1"}',
    '{"args":"{\\"password\\": \\"fake-value-1\\"}"}',
    "GITHUB_TOKEN=fake-value-1",
    "https://user:fake-value-1@host/path",
    "use sk-abcdefghijkl now",
    "glpat-abcdefghijklmnopqrst",
    "-----BEGIN PRIVATE KEY-----\nfake-value-1\n-----END PRIVATE KEY-----",
  ])("removes the secret from %s", (text) => {
    const out = redactSecrets(text);
    expect(out).toContain("[redacted]");
    expect(out).not.toMatch(
      /fake-value-1|abcdef123456|sk-abcdefghijkl|glpat-abc/,
    );
  });

  it.each([
    "maxTokens: 4096, 12000 tokens used",
    "src/some/really/long/path/that/is/not/a/secret/file.ts",
    "The secret of good tests is small steps",
  ])("keeps ordinary text: %s", (text) => {
    expect(redactSecrets(text)).toBe(text);
  });
});
