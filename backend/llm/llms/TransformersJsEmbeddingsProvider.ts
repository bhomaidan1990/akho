import { existsSync, readFileSync } from "fs";
import path from "path";
import { fileURLToPath } from "url";

import { LLMOptions } from "../../index.js";
import { BaseLLM } from "../../llm/index.js";
// @ts-ignore
// prettier-ignore
import { type PipelineType } from "../../vendor/modules/@xenova/transformers/src/transformers.js";

export interface BundledEmbedderManifest {
  model: string;
  task: PipelineType;
  dimensions: number;
  provenance: string;
}

export interface LoadedBundledEmbedder {
  manifest: BundledEmbedderManifest;
  modelsDir: string;
  manifestPath: string;
}

const MANIFEST_FILE = "bundled-embedder.json";
// Source, bundled-engine, packaged and compiled layouts place this
// module at different depths below the directory that owns the models.
// Search a bounded ancestor chain instead of encoding one layout, and
// stop at a repository root so an unrelated parent checkout is never
// used as a fallback.
const MAX_ANCESTORS = 8;

function moduleDir(): string {
  return typeof __dirname === "undefined"
    ? path.dirname(fileURLToPath(import.meta.url))
    : __dirname;
}

function unpackedAsarVariant(dir: string): string | undefined {
  const segments = dir.split(path.sep);
  const asarIndex = segments.findIndex((segment) => segment.endsWith(".asar"));
  if (asarIndex === -1) {
    return undefined;
  }
  segments[asarIndex] = `${segments[asarIndex]}.unpacked`;
  return segments.join(path.sep);
}

export function bundledEmbedderModelsDirCandidates(
  startDir: string = moduleDir(),
): string[] {
  const candidates: string[] = [];
  const seen = new Set<string>();
  const add = (dir: string) => {
    const normalized = path.resolve(dir);
    if (!seen.has(normalized)) {
      seen.add(normalized);
      candidates.push(normalized);
    }
  };
  const addWithUnpackedVariant = (dir: string) => {
    const unpacked = unpackedAsarVariant(dir);
    if (unpacked) {
      add(unpacked);
    }
    add(dir);
  };

  let current = path.resolve(startDir);
  for (let depth = 0; depth < MAX_ANCESTORS; depth++) {
    addWithUnpackedVariant(path.join(current, "models"));
    addWithUnpackedVariant(path.join(current, "backend", "models"));

    if (existsSync(path.join(current, ".git"))) {
      break;
    }
    const parent = path.dirname(current);
    if (parent === current) {
      break;
    }
    current = parent;
  }
  return candidates;
}

export function findBundledEmbedderModelsDir(
  startDir: string = moduleDir(),
): string | undefined {
  return bundledEmbedderModelsDirCandidates(startDir).find((dir) =>
    existsSync(path.join(dir, MANIFEST_FILE)),
  );
}

function parseManifest(
  raw: string,
  manifestPath: string,
): BundledEmbedderManifest {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch (error) {
    throw new Error(
      `Invalid bundled embedder manifest at ${manifestPath}: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  }

  const manifest = value as Partial<BundledEmbedderManifest> | null;
  if (
    !manifest ||
    typeof manifest !== "object" ||
    typeof manifest.model !== "string" ||
    manifest.model.trim() === "" ||
    typeof manifest.task !== "string" ||
    manifest.task.trim() === "" ||
    typeof manifest.dimensions !== "number" ||
    !Number.isInteger(manifest.dimensions) ||
    manifest.dimensions <= 0 ||
    typeof manifest.provenance !== "string"
  ) {
    throw new Error(
      `Invalid bundled embedder manifest at ${manifestPath}: expected non-empty model and task strings, a positive integer dimensions value, and a provenance string.`,
    );
  }
  return manifest as BundledEmbedderManifest;
}

/**
 * The bundled embedder identity comes from the bundled manifest
 * (backend/models/bundled-embedder.json in the repository, copied with
 * the model files into the packaged models directory) or the
 * CONTINUE_BUNDLED_EMBEDDER_MODEL settings override. Logic never
 * hardcodes a model name.
 */
export function loadBundledEmbedder(
  startDir: string = moduleDir(),
): LoadedBundledEmbedder {
  const modelsDir = findBundledEmbedderModelsDir(startDir);
  if (!modelsDir) {
    const searched = bundledEmbedderModelsDirCandidates(startDir)
      .map((dir) => path.join(dir, MANIFEST_FILE))
      .join(", ");
    throw new Error(
      `Bundled embedder manifest not found. Searched: ${searched}. Rebuild or reinstall the app so the complete bundled models directory is present.`,
    );
  }

  const manifestPath = path.join(modelsDir, MANIFEST_FILE);
  let raw: string;
  try {
    raw = readFileSync(manifestPath, "utf8");
  } catch (error) {
    throw new Error(
      `Unable to read bundled embedder manifest at ${manifestPath}: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  }
  const manifest = parseManifest(raw, manifestPath);
  const override = process.env.CONTINUE_BUNDLED_EMBEDDER_MODEL?.trim();
  return {
    manifest: override ? { ...manifest, model: override } : manifest,
    modelsDir,
    manifestPath,
  };
}

export function bundledEmbedderManifest(
  startDir: string = moduleDir(),
): BundledEmbedderManifest {
  return loadBundledEmbedder(startDir).manifest;
}

class EmbeddingsPipeline {
  private static loadedCache: LoadedBundledEmbedder | undefined;
  static instance: any | null = null;

  static loaded(): LoadedBundledEmbedder {
    EmbeddingsPipeline.loadedCache ??= loadBundledEmbedder();
    return EmbeddingsPipeline.loadedCache;
  }

  static tryLoaded(): LoadedBundledEmbedder | undefined {
    try {
      return EmbeddingsPipeline.loaded();
    } catch {
      return undefined;
    }
  }

  static get manifest(): BundledEmbedderManifest {
    return EmbeddingsPipeline.loaded().manifest;
  }

  static get task(): PipelineType {
    return EmbeddingsPipeline.manifest.task;
  }

  static get model(): string {
    return EmbeddingsPipeline.manifest.model;
  }

  static async getInstance() {
    if (EmbeddingsPipeline.instance === null) {
      const loaded = EmbeddingsPipeline.loaded();
      // @ts-ignore
      // prettier-ignore
      // Background indexing must not take every core: bound the
      // embedding runtime threads unless the user set them.
      process.env.OMP_NUM_THREADS ??= "2";
      process.env.ORT_NUM_THREADS ??= "2";
      const { env, pipeline } =
        await import("../../vendor/modules/@xenova/transformers/src/transformers.js");

      env.allowLocalModels = true;
      env.allowRemoteModels = false;
      // Local-only model: the FS cache can never legitimately hit, and
      // its default path points inside app.asar in the packaged app.
      env.useFSCache = false;
      env.localModelPath = loaded.modelsDir;

      EmbeddingsPipeline.instance = await pipeline(
        loaded.manifest.task,
        loaded.manifest.model,
      );
    }

    return EmbeddingsPipeline.instance;
  }
}

function configuredModel(): string {
  return (
    EmbeddingsPipeline.tryLoaded()?.manifest.model ??
    process.env.CONTINUE_BUNDLED_EMBEDDER_MODEL?.trim() ??
    ""
  );
}

export class TransformersJsEmbeddingsProvider extends BaseLLM {
  static providerName = "transformers.js";
  static maxGroupSize: number = 1;

  // Manifest loading is lazy: importing this provider, listing models,
  // or starting the engine must never fail because an optional bundled
  // embedder asset is missing. Only an actual embedding request needs
  // the manifest, and that request reports the searched paths.
  static get model(): string {
    return configuredModel();
  }

  static get mockVector(): number[] {
    const dimensions = EmbeddingsPipeline.tryLoaded()?.manifest.dimensions;
    return dimensions
      ? (Array.from({ length: dimensions }).fill(2) as number[])
      : [];
  }

  static get defaultOptions(): Partial<LLMOptions> {
    const model = configuredModel();
    return model ? { model } : {};
  }

  constructor() {
    super({
      model: configuredModel(),
      title: "Transformers.js (Built-In)",
    });
  }

  async embed(chunks: string[]) {
    if (chunks.length === 0) {
      return [];
    }

    // Resolve the manifest before the test shortcut so a missing or
    // invalid bundle fails with the searched paths instead of silently
    // returning vectors of the wrong dimension.
    const manifest = EmbeddingsPipeline.manifest;
    if (process.env.NODE_ENV === "test") {
      const mockVector = Array.from({ length: manifest.dimensions }).fill(
        2,
      ) as number[];
      return chunks.map(() => mockVector);
    }

    const extractor = await EmbeddingsPipeline.getInstance();

    if (!extractor) {
      throw new Error("TransformerJS embeddings pipeline is not initialized");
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
