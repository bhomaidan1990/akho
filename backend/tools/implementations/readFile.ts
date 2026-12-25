import { resolveInputPath } from "../../util/pathResolver";
import { getUriPathBasename } from "@continuedev/shared/util/uri";

import { ToolImpl } from ".";
import { throwIfFileIsSecurityConcern } from "../../indexing/ignore";
import { getStringArg } from "../parseArgs";
import { hasImageExtension } from "./readImage";
import {
  buildMissingFileError,
  clearMissingPathRecord,
} from "./missingFileRecovery";
import { throwIfFileExceedsHalfOfContext } from "./readFileLimit";
import { hasPdfExtension, readPdfPages } from "./readPdf";

export const readFileImpl: ToolImpl = async (args, extras) => {
  const filepath = getStringArg(args, "filepath");

  if (hasImageExtension(filepath)) {
    throw new Error(
      `"${filepath}" is an image file; reading it as text would return binary garbage and does not show you its contents. Use the read_image tool to see the image (requires a vision-capable model; HEIC/HEIF/AVIF must be converted to JPEG/PNG first).`,
    );
  }

  // Resolve the path first to get the actual path for security check
  const resolvedPath = await resolveInputPath(extras.ide, filepath);
  if (!resolvedPath) {
    // Missing relative path: answer with did-you-mean suggestions and
    // search guidance instead of a generic dead-end (issue #91).
    throw await buildMissingFileError(extras.ide, filepath, extras.sessionId);
  }

  // Security check on the resolved display path
  throwIfFileIsSecurityConcern(resolvedPath.displayPath);

  // Preflight existence inside the workspace: absolute/URI paths resolve
  // without an existence check, so a guessed absolute path would
  // otherwise surface as a generic read failure. Outside the workspace
  // the read itself owns approval/denial, so do not pre-empt it here.
  if (
    resolvedPath.isWithinWorkspace &&
    !(await extras.ide.fileExists(resolvedPath.uri))
  ) {
    throw await buildMissingFileError(extras.ide, filepath, extras.sessionId);
  }
  clearMissingPathRecord(extras.sessionId, filepath);

  if (hasPdfExtension(resolvedPath.uri)) {
    return readPdfPages(extras.ide, resolvedPath, extras.config, 1);
  }

  const content = await extras.ide.readFile(resolvedPath.uri);

  await throwIfFileExceedsHalfOfContext(
    resolvedPath.displayPath,
    content,
    extras.config.selectedModelByRole.chat,
  );

  return [
    {
      name: getUriPathBasename(resolvedPath.uri),
      description: resolvedPath.displayPath,
      content,
      uri: {
        type: "file",
        value: resolvedPath.uri,
      },
    },
  ];
};
