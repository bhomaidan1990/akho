export function isKnownProseMirrorLayoutError(error: unknown): boolean {
  if (typeof error !== "object" || error === null) {
    return false;
  }

  const candidate = error as {
    name?: unknown;
    message?: unknown;
    stack?: unknown;
  };

  return (
    candidate.name === "TypeError" &&
    candidate.message === "target.getClientRects is not a function" &&
    typeof candidate.stack === "string" &&
    /prosemirror/i.test(candidate.stack)
  );
}
