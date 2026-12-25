import { singleFindAndReplaceTool as metadata } from "@continuedev/shared/tools/definitions/singleFindAndReplace";
import type { Tool } from "../..";
import { validateSingleEdit } from "@continuedev/shared/edit/searchAndReplace/findAndReplaceUtils";
import { executeFindAndReplace } from "@continuedev/shared/edit/searchAndReplace/performReplace";
import { validateSearchAndReplaceFilepath } from "@continuedev/shared/edit/searchAndReplace/validateArgs";

export type { SingleFindAndReplaceArgs } from "@continuedev/shared/tools/definitions/singleFindAndReplace";

export const singleFindAndReplaceTool: Tool = {
  ...metadata,
  preprocessArgs: async (args, extras) => {
    const { oldString, newString, replaceAll } = validateSingleEdit(
      args.old_string,
      args.new_string,
      args.replace_all,
    );
    const fileUri = await validateSearchAndReplaceFilepath(
      args.filepath,
      extras.ide,
    );

    const editingFileContents = await extras.ide.readFile(fileUri);
    const newFileContents = executeFindAndReplace(
      editingFileContents,
      oldString,
      newString,
      replaceAll ?? false,
      0,
    );

    return {
      ...args,
      fileUri,
      editingFileContents,
      newFileContents,
    };
  },
};
