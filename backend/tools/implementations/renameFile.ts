import { ToolImpl } from ".";
import { renameWorkspaceFile } from "./renameWorkspaceFile";
import { getStringArg } from "../parseArgs";

/**
 * rename_file (#151): workspace-confined, no-overwrite rename through
 * the IDE filesystem boundary. Replaces model-composed shell mv
 * commands, which needed per-command approval and failed whenever
 * the model composed the command wrong.
 */
export const renameFileImpl: ToolImpl = async (args, extras) => {
  const oldPath = getStringArg(args, "oldPath");
  const newPath = getStringArg(args, "newPath");
  const result = await renameWorkspaceFile(
    extras.ide,
    oldPath,
    newPath,
    extras.sessionId,
  );
  if (result.alreadyRenamed) {
    return [
      {
        name: result.newRelative.split("/").pop() ?? result.newRelative,
        description: result.newRelative,
        content: `Already done: "${result.oldRelative}" was renamed to "${result.newRelative}" earlier in this session and "${result.newRelative}" exists. Do not call rename_file for "${result.oldRelative}" again; continue with the next file or finish.`,
        uri: { type: "file" as const, value: result.newUri },
      },
    ];
  }
  if (extras.codeBaseIndexer) {
    void extras.codeBaseIndexer.refreshCodebaseIndexFiles([result.newUri]);
  }
  return [
    {
      name: result.newRelative.split("/").pop() ?? result.newRelative,
      description: result.newRelative,
      content: `${result.renamedEarlierFrom ? `"${result.renamedEarlierFrom}" was renamed to "${result.oldRelative}" earlier in this session, so that file was renamed now. ` : ""}${result.extensionCorrectedFrom ? `Extension corrected from "${result.extensionCorrectedFrom}" to the original extension. ` : ""}Renamed "${result.oldRelative}" to "${result.newRelative}". Verified: the old name is gone and the new name exists.`,
      uri: { type: "file" as const, value: result.newUri },
    },
  ];
};
