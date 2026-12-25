import { ConfigValidationError, markdownToRule } from "../yaml-schema";
import { IDE, RuleWithSource } from "../..";
import {
  PROMPTS_DIR_NAME,
  RULES_DIR_NAME,
} from "@continuedev/shared/promptFiles";
import { joinPathsToUri } from "@continuedev/shared/util/uri";
import { getAllDotContinueDefinitionFiles } from "../loadLocalAssistants";

import { SUPPORTED_AGENT_FILES } from "../../llm/rules/constants";

export { SUPPORTED_AGENT_FILES };
/**
 * Loads rules from markdown files in the .continue/rules and .continue/prompts directories
 * and agent files (AGENTS.md, AGENT.md, CLAUDE.md) at workspace root
 */
export async function loadMarkdownRules(ide: IDE): Promise<{
  rules: RuleWithSource[];
  errors: ConfigValidationError[];
}> {
  const errors: ConfigValidationError[] = [];
  const rules: RuleWithSource[] = [];

  // Load the root agent file from every workspace root (multi-root safe).
  // Per directory, filename precedence is AGENTS.md > AGENT.md > CLAUDE.md;
  // only the first existing file in a directory is used. Nested agent files
  // are discovered by loadCodebaseRules and scoped to their subtree.
  const workspaceDirs = await ide.getWorkspaceDirs();
  const seenAgentFiles = new Set<string>();

  for (const workspaceDir of workspaceDirs) {
    for (const fileName of SUPPORTED_AGENT_FILES) {
      const agentFileUri = joinPathsToUri(workspaceDir, fileName);
      if (seenAgentFiles.has(agentFileUri)) {
        break;
      }
      try {
        const exists = await ide.fileExists(agentFileUri);
        if (!exists) {
          continue;
        }
        const agentContent = await ide.readFile(agentFileUri);
        const rule = markdownToRule(agentContent, {
          uriType: "file",
          fileUri: agentFileUri,
        });
        seenAgentFiles.add(agentFileUri);
        rules.push({
          ...rule,
          source: "agentFile",
          sourceFile: agentFileUri,
          // Single-root keeps historical always-apply behavior; with
          // multiple roots the rule is scoped to its own workspace so it
          // cannot leak into sibling roots.
          alwaysApply: workspaceDirs.length === 1,
          scopeDirectory: workspaceDir,
          scopeWorkspaceDirectory: workspaceDir,
          scopeRequiresAbsolutePath: workspaceDirs.length > 1,
        });
        break; // Highest-precedence agent file in this workspace root
      } catch (e) {
        errors.push({
          fatal: false,
          message: `Failed to load agent instruction file ${agentFileUri}: ${e instanceof Error ? e.message : e}`,
        });
        break;
      }
    }
  }

  // Load markdown files from both .continue/rules and .continue/prompts
  const dirsToCheck = [RULES_DIR_NAME, PROMPTS_DIR_NAME];

  for (const dirName of dirsToCheck) {
    try {
      const markdownFiles = await getAllDotContinueDefinitionFiles(
        ide,
        {
          includeGlobal: true,
          includeWorkspace: true,
          fileExtType: "markdown",
        },
        dirName,
      );

      // Filter to just .md files
      const mdFiles = markdownFiles.filter((file) => file.path.endsWith(".md"));

      // Process each markdown file
      for (const file of mdFiles) {
        try {
          const rule = markdownToRule(file.content, {
            uriType: "file",
            fileUri: file.path,
          });
          if (!rule.invokable) {
            rules.push({
              ...rule,
              source: "rules-block",
              sourceFile: file.path,
            });
          }
        } catch (e) {
          errors.push({
            fatal: false,
            message: `Failed to parse markdown rule file ${file.path}: ${e instanceof Error ? e.message : e}`,
          });
        }
      }
    } catch (e) {
      errors.push({
        fatal: false,
        message: `Error loading markdown rule files from ${dirName}: ${e instanceof Error ? e.message : e}`,
      });
    }
  }

  return { rules, errors };
}
