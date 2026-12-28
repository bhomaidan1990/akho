import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import path from "path";
import { afterEach, describe, expect, it } from "vitest";

import TransformersJsEmbeddingsProvider, {
  bundledEmbedderManifest,
  findBundledEmbedderModelsDir,
  loadBundledEmbedder,
} from "./TransformersJsEmbeddingsProvider";

const tempDirs: string[] = [];

function tempDir(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "bundled-embedder-"));
  tempDirs.push(dir);
  return dir;
}

function writeManifest(modelsDir: string, model = "test-embedder"): void {
  mkdirSync(modelsDir, { recursive: true });
  writeFileSync(
    path.join(modelsDir, "bundled-embedder.json"),
    JSON.stringify({
      model,
      task: "feature-extraction",
      dimensions: 3,
      provenance: "test fixture",
    }),
  );
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("bundled embedder manifest resolution", () => {
  it("finds backend/models from the desktop engine bundle layout", () => {
    const repo = tempDir();
    const engineDir = path.join(repo, "desktop", "out");
    const modelsDir = path.join(repo, "backend", "models");
    mkdirSync(engineDir, { recursive: true });
    mkdirSync(path.join(repo, ".git"), { recursive: true });
    writeManifest(modelsDir);

    expect(findBundledEmbedderModelsDir(engineDir)).toBe(modelsDir);
    expect(loadBundledEmbedder(engineDir)).toMatchObject({
      modelsDir,
      manifest: { model: "test-embedder", dimensions: 3 },
    });
  });

  it("finds models beside the packaged app layout", () => {
    const app = tempDir();
    const engineDir = path.join(app, "out");
    const modelsDir = path.join(app, "models");
    mkdirSync(engineDir, { recursive: true });
    writeManifest(modelsDir);

    expect(bundledEmbedderManifest(engineDir).model).toBe("test-embedder");
  });

  it("prefers the unpacked models directory for an asar layout", () => {
    const resources = tempDir();
    const engineDir = path.join(resources, "app.asar", "out");
    const packedModelsDir = path.join(resources, "app.asar", "models");
    const unpackedModelsDir = path.join(
      resources,
      "app.asar.unpacked",
      "models",
    );
    mkdirSync(engineDir, { recursive: true });
    writeManifest(packedModelsDir, "packed-embedder");
    writeManifest(unpackedModelsDir, "unpacked-embedder");

    expect(findBundledEmbedderModelsDir(engineDir)).toBe(unpackedModelsDir);
    expect(bundledEmbedderManifest(engineDir).model).toBe("unpacked-embedder");
  });

  it("reports every searched manifest path when the bundle is incomplete", () => {
    const repo = tempDir();
    const engineDir = path.join(repo, "desktop", "out");
    mkdirSync(engineDir, { recursive: true });
    mkdirSync(path.join(repo, ".git"), { recursive: true });

    expect(findBundledEmbedderModelsDir(engineDir)).toBeUndefined();
    expect(() => loadBundledEmbedder(engineDir)).toThrow(
      /Bundled embedder manifest not found/,
    );
    expect(() => loadBundledEmbedder(engineDir)).toThrow(
      path.join(repo, "backend", "models", "bundled-embedder.json"),
    );
  });

  it("rejects an invalid manifest with its path", () => {
    const app = tempDir();
    const engineDir = path.join(app, "out");
    const modelsDir = path.join(app, "models");
    mkdirSync(engineDir, { recursive: true });
    mkdirSync(modelsDir, { recursive: true });
    writeFileSync(
      path.join(modelsDir, "bundled-embedder.json"),
      JSON.stringify({ model: "", task: "feature-extraction" }),
    );

    expect(() => loadBundledEmbedder(engineDir)).toThrow(
      path.join(modelsDir, "bundled-embedder.json"),
    );
  });

  it("loads the repository manifest for the provider defaults", () => {
    const provider = new TransformersJsEmbeddingsProvider();

    expect(provider.model).toBe(bundledEmbedderManifest().model);
    expect(TransformersJsEmbeddingsProvider.defaultOptions?.model).toBe(
      provider.model,
    );
    expect(TransformersJsEmbeddingsProvider.mockVector).toHaveLength(
      bundledEmbedderManifest().dimensions,
    );
  });
});
