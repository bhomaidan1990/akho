import { PlanDocument } from "@continuedev/shared";
import {
  parsePlanMarkdown,
  planMarkdownPath,
  renderPlanMarkdown,
} from "@continuedev/shared/plan/planMarkdown";
import { IIdeMessenger } from "../context/IdeMessenger";

/**
 * PLAN.md on disk is the state that crosses sessions. Plan writes it, the
 * user may edit it, Act parses it back before each task session and
 * rewrites the checkboxes after. Session JSON is only a cache of it.
 */

export function resolvePlanMarkdownPath(
  plan: PlanDocument,
  workspaceDirectory: string,
): string | undefined {
  if (plan.markdownPath) return plan.markdownPath;
  if (!workspaceDirectory) return undefined;
  return planMarkdownPath(workspaceDirectory, plan.id);
}

export async function writePlanMarkdown(
  ideMessenger: IIdeMessenger,
  plan: PlanDocument,
  workspaceDirectory: string,
): Promise<string | undefined> {
  const path = resolvePlanMarkdownPath(plan, workspaceDirectory);
  if (!path) return undefined;
  const result = await ideMessenger.request("writeFile", {
    path,
    contents: renderPlanMarkdown(plan),
  });
  if (result.status === "error") {
    throw new Error(`Could not write PLAN.md at ${path}: ${result.error}`);
  }
  return path;
}

/**
 * Read and parse PLAN.md if it exists. User edits in the file win over the
 * session copy. Returns undefined when there is no file yet; throws when
 * the file exists but is malformed, so Act never starts from a broken plan.
 */
export async function readPlanMarkdown(
  ideMessenger: IIdeMessenger,
  plan: PlanDocument,
  workspaceDirectory: string,
): Promise<PlanDocument | undefined> {
  const path = resolvePlanMarkdownPath(plan, workspaceDirectory);
  if (!path) return undefined;
  const exists = await ideMessenger.request("fileExists", { filepath: path });
  if (exists.status === "error") {
    throw new Error(`Could not check PLAN.md at ${path}: ${exists.error}`);
  }
  if (!exists.content) return undefined;
  const read = await ideMessenger.request("readFile", { filepath: path });
  if (read.status === "error") {
    throw new Error(`Could not read PLAN.md at ${path}: ${read.error}`);
  }
  return { ...parsePlanMarkdown(read.content, plan), markdownPath: path };
}
