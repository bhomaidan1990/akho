export function savedLine(
  save: "saving" | "saved" | "failed" | undefined,
  configPath: string,
) {
  if (save === "saving") return "Saving...";
  if (save === "failed")
    return "Could not save your last change. Try it again.";
  return `Saved automatically to ${configPath.replace(/^\/(?:home|Users)\/[^/]+/, "~")}`;
}
