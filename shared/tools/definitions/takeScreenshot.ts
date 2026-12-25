import type { Tool } from "../..";

import { BUILT_IN_GROUP_NAME, BuiltInToolNames } from "../builtIn";

export const takeScreenshotTool: Tool = {
  type: "function",
  displayTitle: "Take Screenshot",
  wouldLikeTo: "take a screenshot of your screen",
  isCurrently: "taking a screenshot",
  hasAlready: "took a screenshot",
  readonly: true,
  isInstant: true,
  group: BUILT_IN_GROUP_NAME,
  function: {
    name: BuiltInToolNames.TakeScreenshot,
    description:
      "Captures every screen the user has (one image per monitor, the primary one marked) and returns them as images. Use it ONLY when the user asks about what is currently on their screen/desktop, such as a running app, a rendered UI or an error dialog. NEVER use it to inspect image files, photos or folders on disk: a screenshot shows the desktop, not the contents of files. For images in a folder, list the directory first, then load each image file with read_image.",
    parameters: {
      type: "object",
      properties: {},
    },
  },
  defaultToolPolicy: "allowedWithPermission",
  systemMessageDescription: {
    prefix: `To see the user's current screen/desktop, use the ${BuiltInToolNames.TakeScreenshot} tool. Never use it for image files or folders on disk; use ${BuiltInToolNames.ReadImage} for those.`,
  },
  toolCallIcon: "CameraIcon",
};
