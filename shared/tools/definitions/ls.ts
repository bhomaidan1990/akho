import type { Tool } from "../..";
import { BUILT_IN_GROUP_NAME, BuiltInToolNames } from "../builtIn";

// Mustache inverted sections give a non-blank title when the model
// omits dirPath (workspace root), instead of "listed files in ".
const dirPathTitle =
  "{{#dirPath}}{{{ dirPath }}}{{/dirPath}}{{^dirPath}}. (workspace root){{/dirPath}}";

export const lsTool: Tool = {
  type: "function",
  displayTitle: "ls",
  wouldLikeTo: `list files in ${dirPathTitle}`,
  isCurrently: `listing files in ${dirPathTitle}`,
  hasAlready: `listed files in ${dirPathTitle}`,
  readonly: true,
  isInstant: true,
  group: BUILT_IN_GROUP_NAME,
  function: {
    name: BuiltInToolNames.LSTool,
    description:
      'List files and folders in a given directory. For the current workspace/folder ("here", "this repo"), use dirPath "." and present that listing; never "/" unless the user explicitly asks about the filesystem root. Only list a subdirectory whose name was given by the user or copied exactly from an earlier listing. Never invent or guess a directory name, and never turn a typo or extra word in the request into a directory name. If a name is absent from a listing you just received, do not call ls for it; answer from that listing instead. Each call returns at most five entries (default 5), and the result header states the total count and whether the listing is truncated. A truncated listing is NOT the complete folder. Page with the next offset from the footer only after processing the current page. Avoid recursive or glob listings for large folders until the first relevant item has been inspected. Never repeat the same first page, and start processing from the first entry shown unless the user says otherwise.',
    parameters: {
      type: "object",
      properties: {
        dirPath: {
          type: "string",
          description:
            'The directory path: "." for the workspace root, a relative path copied exactly from a listing or named by the user, an absolute path, a tilde path (~/...), or a file:// URI. Use forward slash paths. Never a guessed or invented directory name.',
        },
        recursive: {
          type: "boolean",
          description:
            "If true, lists files and folders recursively. To prevent unexpected large results, use this sparingly",
        },
        offset: {
          type: "number",
          description:
            "Skip this many entries before listing. Use the next offset from a truncated result footer to page through a large folder deterministically. Default 0.",
        },
        limit: {
          type: "number",
          description:
            "Maximum entries to return in one page, 1 to 5. Default 5.",
        },
        pattern: {
          type: "string",
          description:
            'Only list entries matching this glob (for example "*.jpg") or substring (for example "photo_01"), matched against the entry name. Use it to narrow a large folder instead of paging through everything.',
        },
        directoriesOnly: {
          type: "boolean",
          description:
            "Only list folders, excluding files from the result limit.",
        },
      },
    },
  },
  defaultToolPolicy: "allowedWithoutPermission",
  systemMessageDescription: {
    prefix: `To list files and folders in a given directory, call the ${BuiltInToolNames.LSTool} tool with "dirPath" and "limit". Use dirPath "." for the workspace root. Start with limit 5: each page contains at most five entries and the header reports the total. Never invent directory names: only use a name the user gave or one copied exactly from an earlier listing, and if a name is absent from a listing you just received, answer from that listing instead of calling ls again. Process the current page before requesting its next offset. For example:`,
    exampleArgs: [
      ["dirPath", "."],
      ["limit", "5"],
    ],
  },
  toolCallIcon: "FolderIcon",
};
