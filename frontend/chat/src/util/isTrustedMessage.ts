export function isTrustedMessage(event: {
  source?: unknown;
  origin?: string;
}): boolean {
  if (event.source) return event.source === window;
  return !event.origin || event.origin === window.location.origin;
}
