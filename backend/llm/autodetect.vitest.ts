import { expect, test } from "vitest";
import {
  autodetectPromptTemplates,
  autodetectTemplateFunction,
  llmCanGenerateInParallel,
  modelSupportsNextEdit,
  resolveTemplateType,
} from "./autodetect";

test("template resolves from user override, then catalog metadata", () => {
  expect(resolveTemplateType("chatml", "llama3")).toBe("chatml");
  expect(resolveTemplateType(undefined, "llama3")).toBe("llama3");
  expect(resolveTemplateType(undefined, undefined)).toBeUndefined();
});

test("template function uses explicit metadata or provider templating", () => {
  expect(autodetectTemplateFunction("ollama", undefined)).toBeNull();
  expect(
    autodetectTemplateFunction("unknown-provider", "chatml"),
  ).not.toBeNull();
  expect(
    autodetectTemplateFunction("unknown-provider", undefined),
  ).not.toBeNull();
  expect(autodetectTemplateFunction("unknown-provider", "none")).toBeNull();
});

test("prompt templates follow template identifier metadata", () => {
  expect(autodetectPromptTemplates("anthropic").edit).toBeDefined();
  expect(autodetectPromptTemplates(undefined).edit).toBeDefined();
});

test("next edit is capability metadata only, renamed model identical", () => {
  expect(modelSupportsNextEdit({ nextEdit: true })).toBe(true);
  expect(modelSupportsNextEdit({ nextEdit: false })).toBe(false);
  expect(modelSupportsNextEdit(undefined)).toBe(false);
  expect(modelSupportsNextEdit({})).toBe(false);
});

test("parallel generation is a provider property", () => {
  expect(llmCanGenerateInParallel("openai")).toBe(true);
  expect(llmCanGenerateInParallel("ollama")).toBe(false);
});
