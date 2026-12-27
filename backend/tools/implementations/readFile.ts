import { resolveInputPath } from "../../util/pathResolver";
import { getUriPathBasename } from "@continuedev/shared/util/uri";

import { ToolImpl } from ".";
import { throwIfFileIsSecurityConcern } from "../../indexing/ignore";
import { getStringArg } from "../parseArgs";
import { hasImageExtension } from "./readImage";
import {
  clearMissingPathRecord,
  isDirectoryReadError,
  missingFileRecoveryResult,
  toolRecoveryResult,
} from "./missingFileRecovery";
import { throwIfFileExceedsHalfOfContext } from "./readFileLimit";
import { hasPdfExtension, readPdfPages } from "./readPdf";

function isFileNotFoundError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const code = (error as { code?: unknown }).code;
  if (code === "ENOENT") return true;
  const message = error instanceof Error ? error.message : "";
  return /\bENOENT\b|no such file or directory/i.test(message);
}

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
    return await missingFileRecoveryResult(
      extras.ide,
      filepath,
      extras.sessionId,
    );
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
    return await missingFileRecoveryResult(
      extras.ide,
      filepath,
      extras.sessionId,
    );
  }
  let content: string;
  try {
    if (hasPdfExtension(resolvedPath.uri)) {
      const pages = await readPdfPages(
        extras.ide,
        resolvedPath,
        extras.config,
        1,
      );
      clearMissingPathRecord(extras.sessionId, filepath);
      return pages;
    }
    content = await extras.ide.readFile(resolvedPath.uri);
  } catch (error) {
    // Absolute paths resolve without an existence check, and a file
    // can vanish after the preflight. A raw ENOENT dead-ends the
    // model with no recovery, so route it through the same bounded,
    // workspace-confined did-you-mean error as a missing relative
    // path. Other errors (approval, permission) pass through as-is.
    if (isFileNotFoundError(error)) {
      return await missingFileRecoveryResult(
        extras.ide,
        filepath,
        extras.sessionId,
      );
    }
    if (isDirectoryReadError(error)) {
      return toolRecoveryResult(
        filepath,
        `"${filepath}" is a directory, not a file, so read_file cannot read it. Use the ls tool to list that directory, then read a file path copied exactly from the listing.`,
      );
    }
    throw error;
  }
  clearMissingPathRecord(extras.sessionId, filepath);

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
