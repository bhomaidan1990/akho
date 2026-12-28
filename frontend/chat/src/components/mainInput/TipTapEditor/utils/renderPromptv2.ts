import { SlashCommandDescWithSource } from "@continuedev/shared";
import { resolveRelativePathInDir } from "@continuedev/shared/util/ideUtils";
import { IIdeMessenger } from "../../../../context/IdeMessenger";

/**
 * Inline plain file attachments referenced as @path in a prompt file.
 * URLs and legacy provider names stay as plain text for the Agent,
 * which can fetch or search with its tools.
 */
export async function renderPromptV2(
  ideMessenger: IIdeMessenger,
  command: SlashCommandDescWithSource,
): Promise<string> {
  if (!command.prompt) {
    return "";
  }
  const workspaceDirs = await ideMessenger.ide.getWorkspaceDirs();
  const visitedFiles = new Set<string>();
  if (command.sourceFile) {
    visitedFiles.add(command.sourceFile);
  }

  async function inlineAttachments(promptBody: string): Promise<string> {
    const matches = [...promptBody.matchAll(/@([^\s]+)/g)];
    let rendered = promptBody;
    for (const match of matches) {
      const name = match[1];
      if (name.startsWith("http")) {
        continue;
      }
      const resolvedFileUri = await resolveRelativePathInDir(
        name,
        ideMessenger.ide,
        workspaceDirs,
      );
      if (!resolvedFileUri || visitedFiles.has(resolvedFileUri)) {
        continue;
      }
      visitedFiles.add(resolvedFileUri);
      const contents = await ideMessenger.ide.readFile(resolvedFileUri);
      const inlined = name.endsWith(".prompt")
        ? await inlineAttachments(contents)
        : contents;
      rendered = rendered.replace(
        match[0],
        `\n\n[Attached file: ${name}]\n${inlined}\n`,
      );
    }
    return rendered;
  }
  return inlineAttachments(command.prompt);
}
