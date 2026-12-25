import { lsTool as metadata } from "@continuedev/shared/tools/definitions/ls";
import type { Tool } from "../..";
import type { ToolPolicy } from "../terminalSecurity";
import { type ResolvedPath, resolveInputPath } from "../../util/pathResolver";
import { evaluateFileAccessPolicy } from "../policies/fileAccess";

export const lsTool: Tool = {
  ...metadata,
  preprocessArgs: async (args, { ide }) => {
    const dirPath = args.dirPath as string;

    // Default to current directory if no path provided
    const pathToResolve = dirPath || ".";
    const resolvedPath = await resolveInputPath(ide, pathToResolve);

    return {
      resolvedPath,
    };
  },
  evaluateToolCallPolicy: (
    basePolicy: ToolPolicy,
    _: Record<string, unknown>,
    processedArgs?: Record<string, unknown>,
  ): ToolPolicy => {
    const resolvedPath = processedArgs?.resolvedPath as
      ResolvedPath | null | undefined;
    if (!resolvedPath) return basePolicy;

    return evaluateFileAccessPolicy(basePolicy, resolvedPath.isWithinWorkspace);
  },
};
