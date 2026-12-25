import type { Tool } from "../..";

import { BUILT_IN_GROUP_NAME, BuiltInToolNames } from "../builtIn";

export const readImageTool: Tool = {
  type: "function",
  displayTitle: "Read Image",
  wouldLikeTo: "look at {{{ filepath }}}",
  isCurrently: "looking at {{{ filepath }}}",
  hasAlready: "looked at {{{ filepath }}}",
  readonly: true,
  isInstant: true,
  group: BUILT_IN_GROUP_NAME,
  function: {
    name: BuiltInToolNames.ReadImage,
    description:
      "Load an image file (PNG, JPEG, GIF or WebP, identified by content not extension; HEIC/HEIF/AVIF must be converted to JPEG/PNG first), or one page of a PDF with page set, and show it to you as an image so you can see its contents, including drawings and figures. Use this whenever a task depends on what is inside an image file, e.g. describing, classifying or renaming photos. When the user asks about images 'here' or in a folder, first list that directory to find the image files, then call read_image on them (in parallel batches; if there are very many and the user only asked a question, read a stated sample and say how many you skipped; if the user asked to rename or process all of them, never sample, work one image at a time with rename_file per file and report honestly if the set exceeds the context). Copy the exact relative filename from that listing, character for character. Never invent a folder or tilde prefix that was not in the listing, such as ~/photos/photo_0005.jpeg for a file listed as photo_0005.jpeg, and never guess an image path that no listing or user message gave you. Listing a directory or reading a file as text does NOT show you image contents, and take_screenshot only shows the user's desktop, never file contents. Requires a vision-capable chat model and user permission: the image (EXIF/GPS metadata stripped) is sent to the selected model, which may be a cloud provider.",
    parameters: {
      type: "object",
      required: ["filepath"],
      properties: {
        filepath: {
          type: "string",
          description:
            "The exact relative filename or path copied from a directory listing or the user request, e.g. photo_0005.jpeg. Never an invented folder or tilde prefix such as ~/photos/...; use a tilde path (~/...), absolute path, or file:// URI only when the user gave that exact path.",
        },
        page: {
          type: "integer",
          description: "For a PDF only: the 1-based page number to show.",
        },
      },
    },
  },
  systemMessageDescription: {
    prefix: `To see the contents of an image file, use the ${BuiltInToolNames.ReadImage} tool. For images in a folder, list the directory first, then read_image each file using the exact relative filename from the listing; never invent folder or tilde prefixes such as ~/photos, and never take_screenshot for files on disk.`,
    exampleArgs: [["filepath", "path/to/photo.jpg"]],
  },
  // Permission required: the image is sent to the selected model,
  // which may be a cloud provider, so loading one is never silent.
  defaultToolPolicy: "allowedWithPermission",
  toolCallIcon: "PhotoIcon",
};
