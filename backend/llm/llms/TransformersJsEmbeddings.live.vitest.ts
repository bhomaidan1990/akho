import path from "path";
import { describe, expect, it } from "vitest";

/**
 * Live embeddings proof against the bundled all-MiniLM-L6-v2 model.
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
    const extractor = await pipeline("feature-extraction", "all-MiniLM-L6-v2");
    const output = await extractor(["hello world"], {
      pooling: "mean",
      normalize: true,
    });
    const vector = output.tolist()[0] as number[];
    expect(vector).toHaveLength(384);
    expect(vector.every((value) => Number.isFinite(value))).toBe(true);
    const norm = Math.sqrt(
      vector.reduce((sum, value) => sum + value * value, 0),
    );
    expect(norm).toBeCloseTo(1, 3);
  }, 120000);
});
