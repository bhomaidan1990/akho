/**
 * Frontend abort registry for client-side tools, mirroring the backend
 * ToolAbortRegistry for core tools. Stop and skip abort the exact
 * in-flight client call by toolCallId; impls check the signal before
 * mutating state or starting apply, and late completion is ignored.
 */
const controllers = new Map<string, AbortController>();

export function registerClientToolCall(toolCallId: string): AbortSignal {
  const controller = new AbortController();
  controllers.set(toolCallId, controller);
  return controller.signal;
}

export function unregisterClientToolCall(toolCallId: string): void {
  controllers.delete(toolCallId);
}

export function abortClientToolCall(toolCallId: string): boolean {
  const controller = controllers.get(toolCallId);
  if (!controller) return false;
  controller.abort();
  return true;
}

export function isClientToolCallAborted(toolCallId: string): boolean {
  return controllers.get(toolCallId)?.signal.aborted ?? false;
}
