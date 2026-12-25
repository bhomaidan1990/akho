import { ContextItem } from "@continuedev/shared";

/**
 * Frontend model-view budgeting for outputs that never pass through
 * backend compression: client tools and frontend-created tool output.
 * Original content is preserved in the tool result; only modelContent
 * is budgeted. There is no backend expand ref for these outputs, and
 * the marker says so honestly. Items already carrying a backend
 * budgeted view with an expand ref are left untouched.
 */
export const CLIENT_TOOL_RESULT_CHAR_CAP = 12_000;
export const CLIENT_TOOL_ERROR_CHAR_CAP = 8_000;

export function budgetModelViewText(
  content: string,
  allocation: number,
  cap: number,
): string {
  const markerFor = (shown: number) =>
    `\n[Result budgeted: showing ${shown} of ${content.length} chars, middle omitted to fit the ${cap}-char per-tool cap for a 32768-token context. Original preserved in the tool result history. No expand ref exists for client-side output; rerun with a narrower scope if the omitted part is needed.]\n`;
  let shown = Math.max(0, allocation - markerFor(0).length);
  for (let attempt = 0; attempt < 3; attempt++) {
    const next = Math.max(0, allocation - markerFor(shown).length);
    if (next === shown) break;
    shown = next;
  }
  if (shown < 200) {
    return `[Result budgeted: this result item (${content.length} chars) was omitted to fit the ${cap}-char per-tool cap for a 32768-token context. Original preserved in the tool result history. No expand ref exists for client-side output; rerun with a narrower scope if it is needed.]`;
  }
  const headChars = Math.ceil(shown * 0.6);
  return `${content.slice(0, headChars)}${markerFor(shown)}${content.slice(content.length - (shown - headChars))}`;
}

export function budgetToolOutputForModel(
  output: ContextItem[] | undefined,
  cap: number,
  enabled: boolean,
): ContextItem[] | undefined {
  if (!enabled || !output?.length) return output;
  const textItems = output.filter(
    (item) => !item.imageUrl && typeof item.content === "string",
  );
  const total = textItems.reduce(
    (sum, item) => sum + (item.modelContent ?? item.content).length,
    0,
  );
  if (total <= cap) return output;
  return output.map((item) => {
    if (item.imageUrl || typeof item.content !== "string") return item;
    const view = item.modelContent ?? item.content;
    if (
      view.includes("Result budgeted:") &&
      view.includes("expand_tool_output")
    ) {
      return item;
    }
    const allocation = Math.floor((view.length / total) * cap);
    if (view.length <= allocation) return item;
    return {
      ...item,
      modelContent: budgetModelViewText(view, allocation, cap),
    };
  });
}

export function budgetClientToolOutput(
  output: ContextItem[] | undefined,
  enabled: boolean,
): ContextItem[] | undefined {
  return budgetToolOutputForModel(output, CLIENT_TOOL_RESULT_CHAR_CAP, enabled);
}

export function compressionEnabledFromConfig(config: any): boolean {
  return config?.experimental?.toolOutputCompression?.enabled !== false;
}
