/**
 * Merge a Chromium feature into an enable-features switch value.
 * Existing features are preserved, the new feature is added exactly
 * once, and merging again is idempotent.
 */
export function mergeEnableFeatures(existing: string, feature: string): string {
  return [...new Set([...existing.split(","), feature].filter(Boolean))].join(
    ",",
  );
}
