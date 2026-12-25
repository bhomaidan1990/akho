import { describe, expect, it } from "vitest";
import { ToolAbortRegistry } from "./toolAbortRegistry";

describe("ToolAbortRegistry (#432)", () => {
  it("aborts only the exact in-flight tool call and cleans up", () => {
    const registry = new ToolAbortRegistry();
    const first = registry.register("call-1");
    const second = registry.register("call-2");

    expect(registry.abort("missing")).toBe(false);
    expect(first.signal.aborted).toBe(false);
    expect(registry.abort("call-1")).toBe(true);
    expect(first.signal.aborted).toBe(true);
    expect(second.signal.aborted).toBe(false);

    first.dispose();
    second.dispose();
    expect(registry.abort("call-2")).toBe(false);
    expect(registry.size).toBe(0);
  });

  it("aborts every registration sharing one tool call id", () => {
    const registry = new ToolAbortRegistry();
    const first = registry.register("call-1");
    const second = registry.register("call-1");

    expect(registry.abort("call-1")).toBe(true);
    expect(first.signal.aborted).toBe(true);
    expect(second.signal.aborted).toBe(true);
    first.dispose();
    expect(registry.size).toBe(1);
    second.dispose();
    expect(registry.size).toBe(0);
  });
});
