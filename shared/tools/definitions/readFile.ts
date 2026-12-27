import type { Tool } from "../..";
import { BUILT_IN_GROUP_NAME, BuiltInToolNames } from "../builtIn";

export const readFileTool: Tool = {
  type: "function",
  displayTitle: "Read File",
  wouldLikeTo: "read {{{ filepath }}}",
  isCurrently: "reading {{{ filepath }}}",
  hasAlready: "read {{{ filepath }}}",
  readonly: true,
  isInstant: true,
  group: BUILT_IN_GROUP_NAME,
  function: {
    name: BuiltInToolNames.ReadFile,
    description:
      "Use this tool if you need to view the contents of an existing file. Never invent or guess a filepath: only read paths given by the user or copied exactly from ls, file_glob_search, grep_search, or earlier tool results. If you do not already know the exact path, search first (file_glob_search, ls, or grep_search) and copy the exact path from the results. If read_file reports a file does not exist, do not guess another path or repeat the same path; search for the real file instead. Never read VCS metadata or protected files such as .git/HEAD or .git/config: for repository state use the view_diff tool or a safe git command such as git status.",
    parameters: {
      type: "object",
      required: ["filepath"],
      properties: {
        filepath: {
          type: "string",
          description:
            "The exact path of an existing file, copied from the user or from ls/file_glob_search/grep_search results; never a guessed or invented path. Can be a relative path (from workspace root), absolute path, tilde path (~/...), or file:// URI",
        },
      },
    },
  },
  systemMessageDescription: {
    prefix: `To read a file with a known filepath, use the ${BuiltInToolNames.ReadFile} tool. Never invent file paths: if the exact path is not already known from the user or earlier tool results, first find it with ls, file_glob_search, or grep_search and copy the exact path from the results. For example, to read a file located at 'path/to/file.txt', you would respond with this:`,
    exampleArgs: [["filepath", "path/to/the_file.txt"]],
  },
  defaultToolPolicy: "allowedWithoutPermission",
  toolCallIcon: "DocumentIcon",
};
