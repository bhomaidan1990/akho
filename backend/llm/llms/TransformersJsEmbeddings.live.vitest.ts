import path from "path";
import { describe, expect, it } from "vitest";

/**
 * Live embeddings proof against the bundled embedder manifest model.
 * Opt-in: EMBEDDINGS_LIVE_TEST=1 npm run test:live -- llm/llms/TransformersJsEmbeddings.live.vitest.ts
 * Deterministic CI excludes *.live.vitest.ts because the native
 * onnxruntime binding is not installed by allowScripts there.
 * Local model only, remote models disabled, no download.
 */
const liveEnabled = process.env.EMBEDDINGS_LIVE_TEST === "1";

describe.skipIf(!liveEnabled)("Transformers.js embeddings live", () => {
  it("embeds with the bundled model on the installed onnxruntime", async () => {
    (globalThis as any).__dirname = path.join(process.cwd());
    const { env, pipeline } =
      await import("../../vendor/modules/@xenova/transformers/src/transformers.js");
    env.allowLocalModels = true;
    env.allowRemoteModels = false;
    env.useFSCache = false;
    env.localModelPath = path.join(process.cwd(), "models");
    const manifest = JSON.parse(
      await (
        await import("fs/promises")
      ).readFile(
        path.join(process.cwd(), "models", "bundled-embedder.json"),
        "utf8",
      ),
    );
    const model =
      process.env.CONTINUE_BUNDLED_EMBEDDER_MODEL?.trim() || manifest.model;
    const extractor = await pipeline(manifest.task, model);
    const output = await extractor(["hello world"], {
      pooling: "mean",
      normalize: true,
    });
    const vector = output.tolist()[0] as number[];
    expect(vector).toHaveLength(manifest.dimensions);
    expect(vector.every((value) => Number.isFinite(value))).toBe(true);
    const norm = Math.sqrt(
      vector.reduce((sum, value) => sum + value * value, 0),
    );
    expect(norm).toBeCloseTo(1, 3);
  }, 120000);
});
