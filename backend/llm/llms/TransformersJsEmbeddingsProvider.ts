import { existsSync, readFileSync } from "fs";
import path from "path";

import { LLMOptions } from "../../index.js";
import { BaseLLM } from "../../llm/index.js";
// @ts-ignore
// prettier-ignore
import { type PipelineType } from "../../vendor/modules/@xenova/transformers/src/transformers.js";

interface BundledEmbedderManifest {
  model: string;
  task: PipelineType;
  dimensions: number;
  provenance: string;
}

function modelsDir(): string {
  const here =
    typeof __dirname === "undefined"
      ? // @ts-ignore
        path.dirname(new URL(import.meta.url).pathname)
      : __dirname;
  // Source layout: backend/llm/llms -> backend/models. Built layouts
  // may place this file beside a models directory. Locate the bundled
  // manifest generically instead of assuming one layout.
  const candidates = [
    path.join(here, "..", "..", "models"),
    path.join(here, "..", "models"),
    path.join(here, "..", "..", "..", "backend", "models"),
    path.join(here, "models"),
  ];
  return (
    candidates.find((dir) =>
      existsSync(path.join(dir, "bundled-embedder.json")),
    ) ?? candidates[0]
  );
}

/**
 * The bundled embedder identity comes from the bundled manifest
 * (backend/models/bundled-embedder.json, data with provenance) or
 * the CONTINUE_BUNDLED_EMBEDDER_MODEL settings override. Logic never
 * hardcodes a model name.
 */
export function bundledEmbedderManifest(): BundledEmbedderManifest {
  const manifest = JSON.parse(
    readFileSync(path.join(modelsDir(), "bundled-embedder.json"), "utf8"),
  ) as BundledEmbedderManifest;
  const override = process.env.CONTINUE_BUNDLED_EMBEDDER_MODEL?.trim();
  return override ? { ...manifest, model: override } : manifest;
}

class EmbeddingsPipeline {
  static manifest = bundledEmbedderManifest();
  static task: PipelineType = EmbeddingsPipeline.manifest.task;
  static model = EmbeddingsPipeline.manifest.model;
  static instance: any | null = null;

  static async getInstance() {
    if (EmbeddingsPipeline.instance === null) {
      // @ts-ignore
      // prettier-ignore
      const { env, pipeline } = await import("../../vendor/modules/@xenova/transformers/src/transformers.js");

      env.allowLocalModels = true;
      env.allowRemoteModels = false;
      // Local-only model: the FS cache can never legitimately hit, and
      // its default path points inside app.asar in the packaged app.
      env.useFSCache = false;
      env.localModelPath = modelsDir();

      EmbeddingsPipeline.instance = await pipeline(
        EmbeddingsPipeline.task,
        EmbeddingsPipeline.model,
      );
    }

    return EmbeddingsPipeline.instance;
  }
}

export class TransformersJsEmbeddingsProvider extends BaseLLM {
  static providerName = "transformers.js";
  static maxGroupSize: number = 1;
  static model: string = EmbeddingsPipeline.model;
  static mockVector: number[] = Array.from({
    length: EmbeddingsPipeline.manifest.dimensions,
  }).fill(2) as number[];

  static defaultOptions: Partial<LLMOptions> | undefined = {
    model: TransformersJsEmbeddingsProvider.model,
  };

  constructor() {
    super({
      model: TransformersJsEmbeddingsProvider.model,
      title: "Transformers.js (Built-In)",
    });
  }

  async embed(chunks: string[]) {
    // Workaround to ignore testing issues in Jest
    if (process.env.NODE_ENV === "test") {
      return chunks.map(() => TransformersJsEmbeddingsProvider.mockVector);
    }

    const extractor = await EmbeddingsPipeline.getInstance();

    if (!extractor) {
      throw new Error("TransformerJS embeddings pipeline is not initialized");
    }

    if (chunks.length === 0) {
      return [];
    }

    const outputs = [];
    for (
      let i = 0;
      i < chunks.length;
      i += TransformersJsEmbeddingsProvider.maxGroupSize
    ) {
      const chunkGroup = chunks.slice(
        i,
        i + TransformersJsEmbeddingsProvider.maxGroupSize,
      );
      const output = await extractor(chunkGroup, {
        pooling: "mean",
        normalize: true,
      });
      // To avoid causing the extension host to go unresponsive
      await new Promise((resolve) => setTimeout(resolve, 10));
      outputs.push(...output.tolist());
    }
    return outputs;
  }
}

export default TransformersJsEmbeddingsProvider;
