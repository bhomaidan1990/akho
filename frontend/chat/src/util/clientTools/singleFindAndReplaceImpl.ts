import { validateSingleEdit } from "@continuedev/shared/edit/searchAndReplace/findAndReplaceUtils";
import { executeFindAndReplace } from "@continuedev/shared/edit/searchAndReplace/performReplace";
import { validateSearchAndReplaceFilepath } from "@continuedev/shared/edit/searchAndReplace/validateArgs";
import { v4 as uuid } from "uuid";
import { applyForEditTool } from "../../redux/thunks/handleApplyStateUpdate";
import { assertReadmeApproval } from "../../redux/thunks/readmeUpdate";
import { ClientToolImpl } from "./callClientTool";

export const singleFindAndReplaceImpl: ClientToolImpl = async (
  args,
  toolCallId,
  extras,
) => {
  // Note that this is fully duplicate of what occurs in args preprocessing
  // This is to handle cases where file changes while tool call is pending
  const { oldString, newString, replaceAll } = validateSingleEdit(
    args.old_string,
    args.new_string,
    args.replace_all,
  );
  const fileUri = await validateSearchAndReplaceFilepath(
    args.filepath,
    extras.ideMessenger.ide,
  );

  const editingFileContents = await extras.ideMessenger.ide.readFile(fileUri);
  assertReadmeApproval(
    extras.getState,
    toolCallId,
    args.filepath,
    fileUri,
    editingFileContents,
  );
  const newFileContents = executeFindAndReplace(
    editingFileContents,
    oldString,
    newString,
    replaceAll ?? false,
    0,
  );

  // Apply the changes to the file
  const streamId = uuid();
  if (extras.signal?.aborted) {
    return { respondImmediately: false, output: undefined };
  }
  void extras.dispatch(
    applyForEditTool({
      streamId,
      toolCallId,
      text: newFileContents,
      filepath: fileUri,
      isSearchAndReplace: true,
    }),
  );

  // Return success - applyToFile will handle the completion state
  return {
    respondImmediately: false, // Let apply state handle completion
    output: undefined,
  };
};
