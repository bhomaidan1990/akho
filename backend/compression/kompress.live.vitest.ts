import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

import { KOMPRESS_V2_BASE, kompressText, loadKompressModel } from "./kompress";

const modelDir = process.env.KOMPRESS_MODEL_DIR;

const sample = [
  "The deployment failed because the configuration file at src/config/app.yaml was missing the required field timeout_ms.",
  "As a result, the server exited with code 2 after roughly 15 seconds, and the health check at http://localhost:8080/health never returned a successful response.",
  "The team decided to add a default value of 3000 for timeout_ms and to validate the configuration during startup so that the problem is reported immediately.",
  "In addition, they agreed that the documentation should explain, in some detail, how each of the configuration fields is used by the server and what happens when one of them is missing.",
].join("\n");

function words(text: string): string[] {
  return text.split(/\s+/).filter(Boolean);
}

function isSubsequence(small: string[], large: string[]): boolean {
  let index = 0;
  for (const word of large) if (word === small[index]) index++;
  return index === small.length;
}

describe("Kompress v2 base on onnxruntime-node", () => {
  it("is configured", () => {
    expect(
      modelDir,
      "set KOMPRESS_MODEL_DIR to a local copy of headroomlabs/kompress-v2-base",
    ).toBeTruthy();
    expect(fs.existsSync(path.join(modelDir!, "tokenizer.json"))).toBe(true);
  });

  it("loads the pinned model, falling back from int8 when the runtime lacks MatMulNBits", async () => {
    const model = await loadKompressModel(
      modelDir!,
      KOMPRESS_V2_BASE.checksums,
    );
    expect(model.modelFile).toBe("onnx/kompress-fp32.onnx");
    if (fs.existsSync(path.join(modelDir!, "onnx/kompress-int8-wo.onnx"))) {
      expect(model.rejected.map(({ reason }) => reason).join()).toMatch(
        /MatMulNBits/,
      );
    }
  }, 120_000);

  it("compresses prose into a shorter subsequence that keeps identifiers, paths, URLs and numbers", async () => {
    const model = await loadKompressModel(
      modelDir!,
      KOMPRESS_V2_BASE.checksums,
    );
    const options = { threshold: 0.5, chunkTokens: 512 };
    const first = await kompressText(model, sample, options);
    const second = await kompressText(model, sample, options);
    expect(second).toBe(first);
    expect(first.length).toBeLessThan(sample.length);
    expect(first.split("\n")).toHaveLength(sample.split("\n").length);
    expect(isSubsequence(words(first), words(sample))).toBe(true);
    for (const fact of [
      "src/config/app.yaml",
      "timeout_ms",
      "2",
      "15",
      "http://localhost:8080/health",
      "3000",
    ]) {
      expect(words(first).some((word) => word.includes(fact))).toBe(true);
    }
  }, 120_000);

  it("compresses harder at a higher threshold", async () => {
    const model = await loadKompressModel(modelDir!);
    const gentle = await kompressText(model, sample, {
      threshold: 0.3,
      chunkTokens: 512,
    });
    const hard = await kompressText(model, sample, {
      threshold: 0.7,
      chunkTokens: 512,
    });
    expect(hard.length).toBeLessThanOrEqual(gentle.length);
  }, 120_000);
});
