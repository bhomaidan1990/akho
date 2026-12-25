import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import * as ort from "onnxruntime-node";

import { getContinueGlobalPath } from "../util/paths";
// @ts-ignore
// prettier-ignore
import { PreTrainedTokenizer } from "../vendor/modules/@xenova/transformers/src/tokenizers.js";

export const KOMPRESS_V2_BASE = {
  repository: "headroomlabs/kompress-v2-base",
  revision: "e00cc5e60ff73b01674ef8fa6da6c5acf6d54181",
  checksums: {
    "tokenizer.json":
      "6c8aaa9a542084f2457eab775d4eeb51f92a70c0fd9de28d5edb0ddec3c08d30",
    "tokenizer_config.json":
      "2966a59b9e9cf122279aec1249e22e5bc7ad8430c754e95031b13fd128d4e560",
    "onnx/kompress-int8-wo.onnx":
      "c47ddd764dec5cf91fd1f10cf69e5538dd2a49d913828da7f6a993931cc7904f",
    "onnx/kompress-fp32.onnx":
      "0f6758d903b5b5b90f784b7f17b599277f040a3c268afb88c193fe5bb9c08649",
  } as Record<string, string>,
};

export const KOMPRESS_MODEL_FILES = [
  "onnx/kompress-int8-wo.onnx",
  "onnx/kompress-fp32.onnx",
];

export function defaultKompressModelDir(): string {
  return path.join(getContinueGlobalPath(), "models", "kompress-v2-base");
}

export interface KompressModel {
  tokenizer: any;
  session: ort.InferenceSession;
  modelFile: string;
  rejected: { file: string; reason: string }[];
  clsId: number;
  sepId: number;
}

export function loadKompressTokenizer(modelDir: string): any {
  const tokenizerJson = JSON.parse(
    fs.readFileSync(path.join(modelDir, "tokenizer.json"), "utf8"),
  );
  if (Array.isArray(tokenizerJson.model?.merges)) {
    tokenizerJson.model.merges = tokenizerJson.model.merges.map(
      (merge: unknown) => (Array.isArray(merge) ? merge.join(" ") : merge),
    );
  }
  const tokenizerConfig = JSON.parse(
    fs.readFileSync(path.join(modelDir, "tokenizer_config.json"), "utf8"),
  );
  return new PreTrainedTokenizer(tokenizerJson, tokenizerConfig);
}

async function sha256File(file: string): Promise<string> {
  const hash = crypto.createHash("sha256");
  for await (const chunk of fs.createReadStream(file)) hash.update(chunk);
  return hash.digest("hex");
}

async function verifyChecksums(
  modelDir: string,
  checksums: Record<string, string>,
): Promise<void> {
  for (const [file, expected] of Object.entries(checksums)) {
    const fullPath = path.join(modelDir, file);
    if (!fs.existsSync(fullPath)) continue;
    const actual = await sha256File(fullPath);
    if (actual !== expected) {
      throw new Error(
        `Kompress file ${file} has SHA-256 ${actual}, expected ${expected}`,
      );
    }
  }
}

function specialTokenId(tokenizer: any, name: string): number {
  const token = tokenizer._tokenizer_config?.[name];
  const content = typeof token === "string" ? token : token?.content;
  const id = tokenizer.model.tokens_to_ids.get(content);
  if (typeof id !== "number")
    throw new Error(`Kompress tokenizer has no ${name}`);
  return id;
}

export async function loadKompressModel(
  modelDir: string,
  checksums?: Record<string, string>,
): Promise<KompressModel> {
  if (checksums) await verifyChecksums(modelDir, checksums);
  const tokenizer = loadKompressTokenizer(modelDir);
  const rejected: { file: string; reason: string }[] = [];
  for (const file of KOMPRESS_MODEL_FILES) {
    const fullPath = path.join(modelDir, file);
    if (!fs.existsSync(fullPath)) continue;
    try {
      const session = await ort.InferenceSession.create(fullPath, {
        executionProviders: ["cpu"],
      });
      return {
        tokenizer,
        session,
        modelFile: file,
        rejected,
        clsId: specialTokenId(tokenizer, "cls_token"),
        sepId: specialTokenId(tokenizer, "sep_token"),
      };
    } catch (error) {
      rejected.push({
        file,
        reason: String(error instanceof Error ? error.message : error).split(
          "\n",
        )[0],
      });
    }
  }
  throw new Error(
    `No loadable Kompress model in ${modelDir}: ${
      rejected.map(({ file, reason }) => `${file}: ${reason}`).join("; ") ||
      "no model file found"
    }`,
  );
}

const modelCache = new Map<string, Promise<KompressModel>>();

export function getKompressModel(modelDir: string): Promise<KompressModel> {
  let model = modelCache.get(modelDir);
  if (!model) {
    model = loadKompressModel(modelDir, KOMPRESS_V2_BASE.checksums);
    model.catch(() => modelCache.delete(modelDir));
    modelCache.set(modelDir, model);
  }
  return model;
}

export async function scoreTokens(
  model: KompressModel,
  ids: number[],
  chunkTokens: number,
): Promise<number[]> {
  const window = Math.max(1, chunkTokens - 2);
  const scores: number[] = [];
  for (let start = 0; start < ids.length; start += window) {
    const chunk = [
      model.clsId,
      ...ids.slice(start, start + window),
      model.sepId,
    ];
    const feeds: Record<string, ort.Tensor> = {};
    for (const name of model.session.inputNames) {
      const data = name.includes("mask")
        ? BigInt64Array.from(chunk, () => 1n)
        : BigInt64Array.from(chunk, (id) => BigInt(id));
      feeds[name] = new ort.Tensor("int64", data, [1, chunk.length]);
    }
    const output = await model.session.run(feeds);
    const values = output[model.session.outputNames[0]].data as Float32Array;
    scores.push(...Array.from(values.slice(1, chunk.length - 1)));
  }
  return scores;
}

const BYTE_LEVEL_WHITESPACE = /^[\s\u0120\u010a\u0109\u010d]+$/;
const STARTS_WITH_WHITESPACE = /^[\s\u0120\u010a\u0109\u010d]/;
const NEWLINE = /[\n\u010a]/;

export function selectKeptIds(
  tokens: string[],
  ids: number[],
  scores: number[],
  threshold: number,
): number[] {
  const kept: number[] = [];
  let segment: number[] = [];
  let hasContent = false;
  const flush = () => {
    if (!segment.length) return;
    const keep =
      !hasContent || segment.some((index) => scores[index] >= threshold);
    if (keep) {
      kept.push(...segment.map((index) => ids[index]));
    } else {
      for (const index of segment) {
        if (!BYTE_LEVEL_WHITESPACE.test(tokens[index])) break;
        if (NEWLINE.test(tokens[index])) kept.push(ids[index]);
      }
    }
    segment = [];
    hasContent = false;
  };
  tokens.forEach((token, index) => {
    if (hasContent && STARTS_WITH_WHITESPACE.test(token)) flush();
    segment.push(index);
    if (!BYTE_LEVEL_WHITESPACE.test(token)) hasContent = true;
  });
  flush();
  return kept;
}

export async function kompressText(
  model: KompressModel,
  text: string,
  options: { threshold: number; chunkTokens: number },
): Promise<string> {
  const ids: number[] = model.tokenizer.encode(text, null, {
    add_special_tokens: false,
  });
  if (!ids.length) return text;
  const scores = await scoreTokens(model, ids, options.chunkTokens);
  const tokens: string[] = model.tokenizer.model.convert_ids_to_tokens(ids);
  const kept = selectKeptIds(tokens, ids, scores, options.threshold);
  return model.tokenizer.decode(kept, {
    skip_special_tokens: true,
    clean_up_tokenization_spaces: false,
  });
}
