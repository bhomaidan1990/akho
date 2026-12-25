import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

// @ts-ignore
// prettier-ignore
import { PreTrainedTokenizer } from "../vendor/modules/@xenova/transformers/src/tokenizers.js";
import {
  kompressText,
  loadKompressModel,
  loadKompressTokenizer,
  scoreTokens,
  selectKeptIds,
} from "./kompress";
import { matMulNBitsModel, thresholdScorerModel } from "./test/onnxModels";
import { FIRST_MERGED_ID, writeTinyTokenizer } from "./test/tinyTokenizer";

let dir: string;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "kompress-test-"));
});

afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

function writeModel(file: string, data: Uint8Array): void {
  fs.mkdirSync(path.join(dir, "onnx"), { recursive: true });
  fs.writeFileSync(path.join(dir, "onnx", file), data);
}

describe("vendored transformers.js tokenizer compatibility", () => {
  it("cannot load pair-format BPE merges as Kompress ships them", () => {
    writeTinyTokenizer(dir, "pairs");
    const json = JSON.parse(
      fs.readFileSync(path.join(dir, "tokenizer.json"), "utf8"),
    );
    const config = JSON.parse(
      fs.readFileSync(path.join(dir, "tokenizer_config.json"), "utf8"),
    );
    expect(() => new PreTrainedTokenizer(json, config)).toThrow(
      /split is not a function/,
    );
  });

  it("loads pair-format merges through the adapter and applies them", () => {
    writeTinyTokenizer(dir, "pairs");
    const tokenizer = loadKompressTokenizer(dir);
    const ids = tokenizer.encode("the key", null, {
      add_special_tokens: false,
    });
    expect(ids).toEqual([FIRST_MERGED_ID + 1, FIRST_MERGED_ID + 5]);
  });

  it("encodes identically to string-format merges", () => {
    writeTinyTokenizer(dir, "pairs");
    const fromPairs = loadKompressTokenizer(dir);
    writeTinyTokenizer(dir, "strings");
    const fromStrings = loadKompressTokenizer(dir);
    const text = "the key, theme keys\n\tother";
    expect(fromPairs.encode(text)).toEqual(fromStrings.encode(text));
  });

  it("decodes back to the exact input only with tokenization cleanup disabled", () => {
    writeTinyTokenizer(dir, "pairs");
    const tokenizer = loadKompressTokenizer(dir);
    const text = "src/app.ts:12 , ok .\n\tüñî 😀  double  spaces ' n't";
    const ids = tokenizer.encode(text, null, { add_special_tokens: false });
    expect(
      tokenizer.decode(ids, {
        skip_special_tokens: true,
        clean_up_tokenization_spaces: false,
      }),
    ).toBe(text);
    expect(tokenizer.decode(ids, { skip_special_tokens: true })).not.toBe(text);
  });
});

describe("loadKompressModel on onnxruntime-node", () => {
  it("loads a standard-opset model", async () => {
    writeTinyTokenizer(dir, "pairs");
    writeModel("kompress-fp32.onnx", thresholdScorerModel(FIRST_MERGED_ID));
    const model = await loadKompressModel(dir);
    expect(model.modelFile).toBe("onnx/kompress-fp32.onnx");
    expect(model.rejected).toEqual([]);
    expect(model.session.inputNames).toEqual(["input_ids", "attention_mask"]);
    expect(model.session.outputNames).toEqual(["final_scores"]);
  });

  it("rejects the weight-only int8 operator and falls back to fp32", async () => {
    writeTinyTokenizer(dir, "pairs");
    writeModel("kompress-int8-wo.onnx", matMulNBitsModel());
    writeModel("kompress-fp32.onnx", thresholdScorerModel(FIRST_MERGED_ID));
    const model = await loadKompressModel(dir);
    expect(model.modelFile).toBe("onnx/kompress-fp32.onnx");
    expect(model.rejected).toHaveLength(1);
    expect(model.rejected[0].file).toBe("onnx/kompress-int8-wo.onnx");
    expect(model.rejected[0].reason).toMatch(/MatMulNBits/);
  });

  it("fails with the runtime reason when only the int8 model is present", async () => {
    writeTinyTokenizer(dir, "pairs");
    writeModel("kompress-int8-wo.onnx", matMulNBitsModel());
    await expect(loadKompressModel(dir)).rejects.toThrow(
      /No loadable Kompress model.*MatMulNBits/,
    );
  });

  it("fails clearly when no model file exists", async () => {
    writeTinyTokenizer(dir, "pairs");
    await expect(loadKompressModel(dir)).rejects.toThrow(/no model file found/);
  });

  it("refuses files whose checksum does not match before loading them", async () => {
    writeTinyTokenizer(dir, "pairs");
    writeModel("kompress-fp32.onnx", thresholdScorerModel(FIRST_MERGED_ID));
    await expect(
      loadKompressModel(dir, { "onnx/kompress-fp32.onnx": "0".repeat(64) }),
    ).rejects.toThrow(/SHA-256/);
  });

  it("accepts files whose checksum matches", async () => {
    writeTinyTokenizer(dir, "pairs");
    const data = thresholdScorerModel(FIRST_MERGED_ID);
    writeModel("kompress-fp32.onnx", data);
    const crypto = await import("node:crypto");
    const sha = crypto.createHash("sha256").update(data).digest("hex");
    const model = await loadKompressModel(dir, {
      "onnx/kompress-fp32.onnx": sha,
    });
    expect(model.modelFile).toBe("onnx/kompress-fp32.onnx");
  });
});

describe("scoring and selection", () => {
  it("scores every token across chunk boundaries", async () => {
    writeTinyTokenizer(dir, "pairs");
    writeModel("kompress-fp32.onnx", thresholdScorerModel(FIRST_MERGED_ID));
    const model = await loadKompressModel(dir);
    const ids = Array.from({ length: 23 }, (_, i) =>
      i % 3 === 0 ? FIRST_MERGED_ID + 2 : 10 + i,
    );
    const scores = await scoreTokens(model, ids, 4);
    expect(scores).toEqual(ids.map((id) => (id >= FIRST_MERGED_ID ? 1 : 0)));
  });

  it("keeps whole words, drops low-scoring words and preserves newlines", async () => {
    writeTinyTokenizer(dir, "pairs");
    writeModel("kompress-fp32.onnx", thresholdScorerModel(FIRST_MERGED_ID));
    const model = await loadKompressModel(dir);
    const result = await kompressText(model, "the key\nzap the cat key", {
      threshold: 0.5,
      chunkTokens: 512,
    });
    expect(result).toBe("the key\n the key");
  });

  it("returns empty input unchanged", async () => {
    writeTinyTokenizer(dir, "pairs");
    writeModel("kompress-fp32.onnx", thresholdScorerModel(FIRST_MERGED_ID));
    const model = await loadKompressModel(dir);
    expect(
      await kompressText(model, "", { threshold: 0.5, chunkTokens: 512 }),
    ).toBe("");
  });

  it("keeps a word when any of its subwords reaches the threshold", () => {
    const tokens = ["\u0120time", "out", "_ms", "\u0120is", "\u0120gone"];
    const ids = [1, 2, 3, 4, 5];
    expect(selectKeptIds(tokens, ids, [0.1, 0.9, 0.1, 0.2, 0.5], 0.5)).toEqual([
      1, 2, 3, 5,
    ]);
  });

  it("keeps leading and trailing whitespace-only segments", () => {
    const tokens = [
      "\u010a",
      "\u0120drop",
      "\u010a\u0120\u0120",
      "\u0120keep",
      "\u010a",
    ];
    expect(
      selectKeptIds(tokens, [1, 2, 3, 4, 5], [0, 0, 0, 1, 0], 0.5),
    ).toEqual([1, 3, 4, 5]);
  });
});
