import type { JSONContent } from "@tiptap/react";

export function editorText(editorState: JSONContent): string {
  const texts: string[] = [];
  const walk = (node: JSONContent) => {
    if (typeof node.text === "string") {
      texts.push(node.text);
    }
    node.content?.forEach(walk);
  };
  walk(editorState);
  return texts.join(" ").replace(/\s+/g, " ").trim();
}

/**
 * Explicit file or image rename requests are execution requests, not
 * planning requests. Plan mode cannot call rename_file, so sending one
 * there makes the model create a plan and refuse the modification.
 * The prompt itself always stays in chat and is sent as written.
 */
export function isRenameExecutionRequest(editorState: JSONContent): boolean {
  const text = editorText(editorState).toLowerCase();
  if (!text) {
    return false;
  }

  const asksHow =
    /^(how|why|what|when|where|can you explain|explain)\b/.test(text) ||
    /\b(how (do|can|should)|make a plan|create a plan|plan (for|to)|only plan|just plan|do not rename|don't rename|dont rename|without renaming)\b/.test(
      text,
    );
  if (asksHow) {
    return false;
  }

  const renameVerb =
    /\b(rename|renaming|re-name|umbenennen|benenne .{0,40} um)\b/.test(text);
  if (!renameVerb) {
    return false;
  }

  const imageTarget =
    /\b(image|images|photo|photos|picture|pictures|bild|bilder|foto|fotos)\b/.test(
      text,
    ) || /\.(jpe?g|png|gif|webp)\b/.test(text);
  const fileTarget =
    imageTarget ||
    /\b(file|files|folder|directory|datei|dateien|ordner)\b/.test(text);
  if (!fileTarget) {
    return false;
  }

  return true;
}
