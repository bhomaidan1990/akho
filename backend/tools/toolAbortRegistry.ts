/**
 * In-flight core tool calls by toolCallId (#432, Phase 4 retry
 * follow-ups). The frontend Stop path sends tools/abort with the exact
 * toolCallId; the backend aborts that call's signal, which callTool
 * forwards to MCP cancellation and checks before any automatic retry.
 * Registrations are disposed when the call settles, so an abort for a
 * finished or unknown call is a no-op that reports false.
 */
export class ToolAbortRegistry {
  private controllers = new Map<string, Set<AbortController>>();

  register(toolCallId: string): {
    signal: AbortSignal;
    dispose: () => void;
  } {
    const controller = new AbortController();
    let set = this.controllers.get(toolCallId);
    if (!set) {
      set = new Set();
      this.controllers.set(toolCallId, set);
    }
    set.add(controller);
    let disposed = false;
    return {
      signal: controller.signal,
      dispose: () => {
        if (disposed) return;
        disposed = true;
        set.delete(controller);
        if (set.size === 0) this.controllers.delete(toolCallId);
      },
    };
  }

  abort(toolCallId: string): boolean {
    const set = this.controllers.get(toolCallId);
    if (!set || set.size === 0) return false;
    for (const controller of set) controller.abort();
    return true;
  }

  get size(): number {
    let total = 0;
    for (const set of this.controllers.values()) total += set.size;
    return total;
  }
}

export const toolAbortRegistry = new ToolAbortRegistry();
