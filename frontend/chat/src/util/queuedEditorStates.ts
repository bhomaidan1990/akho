import type { JSONContent } from "@tiptap/react";

/**
 * Concatenate queued composer submissions into a single editor document.
 *
 * Used when the user submits while a modal (e.g. Context X-Ray) is open:
 * sends are queued instead of racing behind the modal, and on close they
 * flush as one message with each submission's blocks in order, rather
 * than several concurrent stream thunks fighting over history indices.
 */
export function mergeQueuedEditorStates(
  states: JSONContent[],
): JSONContent | undefined {
  const docs = states.filter(
    (state) => state && Array.isArray(state.content) && state.content.length,
  );
  if (docs.length === 0) {
    return undefined;
  }
  if (docs.length === 1) {
    return docs[0];
  }
  return {
    type: "doc",
    content: docs.flatMap((doc) => doc.content ?? []),
  };
}
