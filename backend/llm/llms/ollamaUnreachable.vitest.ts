import { describe, expect, it, vi } from "vitest";
import Ollama from "./Ollama";

function makeInstance(model: string) {
  const instance: any = Object.create(Ollama.prototype);
  instance.model = model;
  instance.apiBase = "http://localhost:11435/";
  instance.completionOptions = {};
  instance._getModel = () => model;
  instance.getEndpoint = (p: string) => new URL(p, instance.apiBase);
  instance.fetch = vi.fn(async () => {
    const e: any = new Error("connect ECONNREFUSED 127.0.0.1:11435");
    e.code = "ECONNREFUSED";
    throw e;
  });
  return instance;
}

describe("Ollama unreachable model-info backoff", () => {
  it("probes once, warns once, then backs off across instances", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const a = makeInstance("backoff-test-model:latest");
    await a.ensureModelInfo();
    const b = makeInstance("backoff-test-model:latest");
    await b.ensureModelInfo();
    await b.ensureModelInfo();
    expect(a.fetch).toHaveBeenCalledTimes(1);
    expect(b.fetch).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0][0])).toContain("unreachable");
    warn.mockRestore();
  });
});
