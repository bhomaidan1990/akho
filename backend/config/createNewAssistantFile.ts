import { IDE } from "..";
import { joinPathsToUri } from "@continuedev/shared/util/uri";

const DEFAULT_ASSISTANT_FILE = `# Example configuration file. Replace every example model id with
# a discovered or provider-documented model id from your settings.
# Reference: https://docs.continue.dev/reference

name: Example Config
version: 1.0.0
schema: v1

models:
  - name: Example local model
    provider: ollama
    model: AUTODETECT
    roles:
      - chat
      - edit
      - apply
      - autocomplete
      - embed
  - name: Example cloud model
    provider: openai-compatible
    model: example-model-id-from-provider-docs
    roles:
      - chat
      - edit
      - apply
`;

export async function createNewAssistantFile(
  ide: IDE,
  assistantPath: string | undefined,
): Promise<void> {
  const workspaceDirs = await ide.getWorkspaceDirs();
  if (workspaceDirs.length === 0) {
    throw new Error(
      "No workspace directories found. Make sure you've opened a folder in your IDE.",
    );
  }

  const baseDirUri = joinPathsToUri(
    workspaceDirs[0],
    assistantPath ?? ".continue/agents",
  );

  // Find the first available filename
  let counter = 0;
  let assistantFileUri: string;
  do {
    const suffix = counter === 0 ? "" : `-${counter}`;
    assistantFileUri = joinPathsToUri(baseDirUri, `new-config${suffix}.yaml`);
    counter++;
  } while (await ide.fileExists(assistantFileUri));

  await ide.writeFile(assistantFileUri, DEFAULT_ASSISTANT_FILE);
  await ide.openFile(assistantFileUri);
}
