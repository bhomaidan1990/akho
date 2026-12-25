export async function loadYaml(
  read: () => Promise<{ path: string; text: string }>,
  elements: {
    path: { textContent: string | null };
    text: { value: string };
    status: { textContent: string | null; className: string; title: string };
    save: { disabled: boolean };
  },
) {
  const { path, text, status, save } = elements;
  status.title = "";
  try {
    const config = await read();
    path.textContent = config.path;
    text.value = config.text;
    status.className = "pill ";
    status.textContent = "Valid";
    save.disabled = false;
  } catch (error) {
    text.value = "";
    status.className = "pill bad";
    status.textContent = `Could not read the config file: ${error instanceof Error ? error.message : error}. Switch to the form and back to retry.`;
    save.disabled = true;
  }
}

export function savedLine(
  save: "saving" | "saved" | "failed" | undefined,
  configPath: string,
) {
  if (save === "saving") return "Saving...";
  if (save === "failed")
    return "Could not save your last change. Try it again.";
  return `Saved automatically to ${configPath.replace(/^\/(?:home|Users)\/[^/]+/, "~")}`;
}
