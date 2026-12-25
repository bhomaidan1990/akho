import { RangeInFile, SlashCommandDescWithSource } from "@continuedev/shared";
import { renderTemplatedString } from "@continuedev/shared/util/handlebars/renderTemplatedString";
import { resolveRelativePathInDir } from "@continuedev/shared/util/ideUtils";
import { IIdeMessenger } from "../../../../context/IdeMessenger";

// Legacy prompt placeholders that used to resolve through context
// providers. They now render as a migration note for the Agent.
const LEGACY_PLACEHOLDERS = [
  "file",
  "clipboard",
  "repo-map",
  "currentFile",
  "os",
  "problems",
  "codebase",
  "tree",
  "open",
  "debugger",
  "terminal",
  "diff",
];

export async function getRenderedV1Prompt(
  ideMessenger: IIdeMessenger,
  command: SlashCommandDescWithSource,
  userInput: string,
  selectedCode: RangeInFile[],
): Promise<string> {
  if (!command.prompt) {
    return "";
  }
  const handleBarHelpers = LEGACY_PLACEHOLDERS.map(
    (name): [string, Handlebars.HelperDelegate] => [
      name,
      async () =>
        `[Legacy context placeholder "${name}" was removed. Use Agent tools to gather this instead.]`,
    ],
  );
  const workspaceDirs = await ideMessenger.ide.getWorkspaceDirs();
  const getUriFromPath = (path: string) =>
    resolveRelativePathInDir(path, ideMessenger.ide, workspaceDirs);
  const handlebars = (await import("handlebars")).default;
  let rendered = await renderTemplatedString(
    handlebars,
    command.prompt,
    { input: userInput },
    handleBarHelpers,
    ideMessenger.ide.readFile.bind(ideMessenger.ide),
    getUriFromPath,
  );
  if (!rendered.includes(userInput)) {
    rendered = rendered + `\n\n${userInput}`;
  }
  return rendered.trim();
}
