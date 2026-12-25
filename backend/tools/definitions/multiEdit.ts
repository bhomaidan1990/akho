import { multiEditTool as metadata } from "@continuedev/shared/tools/definitions/multiEdit";
import type { Tool } from "../..";
import { validateMultiEdit } from "@continuedev/shared/edit/searchAndReplace/multiEditValidation";
import { executeMultiFindAndReplace } from "@continuedev/shared/edit/searchAndReplace/performReplace";
import { validateSearchAndReplaceFilepath } from "@continuedev/shared/edit/searchAndReplace/validateArgs";

export type {
  EditOperation,
  MultiEditArgs,
} from "@continuedev/shared/tools/definitions/multiEdit";

export const multiEditTool: Tool = {
  ...metadata,
  preprocessArgs: async (args, extras) => {
    const { edits } = validateMultiEdit(args);
    const fileUri = await validateSearchAndReplaceFilepath(
      args.filepath,
      extras.ide,
    );

    const editingFileContents = await extras.ide.readFile(fileUri);
    const newFileContents = executeMultiFindAndReplace(
      editingFileContents,
      edits,
    );

    return {
      ...args,
      fileUri,
      editingFileContents,
      newFileContents,
    };
  },
};
