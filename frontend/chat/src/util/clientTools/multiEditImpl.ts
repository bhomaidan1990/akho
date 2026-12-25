import { validateMultiEdit } from "@continuedev/shared/edit/searchAndReplace/multiEditValidation";
import { executeMultiFindAndReplace } from "@continuedev/shared/edit/searchAndReplace/performReplace";
import { validateSearchAndReplaceFilepath } from "@continuedev/shared/edit/searchAndReplace/validateArgs";
import { v4 as uuid } from "uuid";
import { applyForEditTool } from "../../redux/thunks/handleApplyStateUpdate";
import { assertReadmeApproval } from "../../redux/thunks/readmeUpdate";
import { ClientToolImpl } from "./callClientTool";

export const multiEditImpl: ClientToolImpl = async (
  args,
  toolCallId,
  extras,
) => {
  // Note that this is fully duplicate of what occurs in args preprocessing
  // This is to handle cases where file changes while tool call is pending
  const { edits } = validateMultiEdit(args);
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
  const newFileContents = executeMultiFindAndReplace(
    editingFileContents,
    edits,
  );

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
