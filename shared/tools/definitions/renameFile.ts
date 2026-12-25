import type { Tool } from "../..";
import { BUILT_IN_GROUP_NAME, BuiltInToolNames } from "../builtIn";

export const renameFileTool: Tool = {
  type: "function",
  displayTitle: "Rename File",
  wouldLikeTo: "rename {{{ oldPath }}} to {{{ newPath }}}",
  isCurrently: "renaming {{{ oldPath }}} to {{{ newPath }}}",
  hasAlready: "renamed {{{ oldPath }}} to {{{ newPath }}}",
  group: BUILT_IN_GROUP_NAME,
  readonly: false,
  isInstant: true,
  function: {
    name: BuiltInToolNames.RenameFile,
    description:
      "Rename or move one file inside the workspace, without overwriting anything. Use this to rename files, for example photos after read_image shows their contents. Copy the exact old filename from a directory listing, character for character; never invent a folder or tilde prefix that was not in the listing. Keep the same extension; a different proposed extension is corrected to the original instead of failing. Both paths must stay inside the workspace. Never use a text edit or a shell mv command to rename a file when this tool is available. For many images, rename strictly one file at a time in chat and report progress honestly, because images stay in chat context.",
    parameters: {
      type: "object",
      required: ["oldPath", "newPath"],
      properties: {
        oldPath: {
          type: "string",
          description:
            "Exact current path, copied from a listing. Relative to the workspace root, or an absolute path inside the workspace.",
        },
        newPath: {
          type: "string",
          description:
            "New path in the workspace, ideally with the same extension as oldPath (a wrong extension is auto-corrected), for example die_jahreszeiten_und_die_monate.jpg. Must not already exist.",
        },
      },
    },
  },
  defaultToolPolicy: "allowedWithPermission",
  systemMessageDescription: {
    prefix: `To rename a file, use the ${BuiltInToolNames.RenameFile} tool with the exact old path from a listing and the new path with the same extension. Never rename with a text edit or a shell mv command. For example:`,
    exampleArgs: [
      ["oldPath", "photo_0130.jpg"],
      ["newPath", "die_jahreszeiten_und_die_monate.jpg"],
    ],
  },
};
