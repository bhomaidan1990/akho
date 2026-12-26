import {
  BlockType,
  ConfigYaml,
  createPromptMarkdown,
  createRuleMarkdown,
  sanitizeRuleName,
} from "../yaml-schema";
import * as YAML from "yaml";
import { IDE } from "../..";
import { getContinueGlobalPath } from "../../util/paths";
import { localPathToUri } from "../../util/pathToUri";
import { joinPathsToUri } from "@continuedev/shared/util/uri";

const BLOCK_TYPE_CONFIG: Record<
  BlockType,
  { singular: string; filename: string }
> = {
  context: { singular: "context", filename: "context" },
  models: { singular: "model", filename: "model" },
  rules: { singular: "rule", filename: "rule" },
  docs: { singular: "doc", filename: "doc" },
  prompts: { singular: "prompt", filename: "prompt" },
  mcpServers: { singular: "MCP server", filename: "mcp-server" },
  data: { singular: "data", filename: "data" },
};

function getContentsForNewBlock(blockType: BlockType): ConfigYaml {
  const configYaml: ConfigYaml = {
    name: `New ${BLOCK_TYPE_CONFIG[blockType]?.singular}`,
    version: "0.0.1",
    schema: "v1",
  };
  switch (blockType) {
    case "context":
      throw new Error(
        "Context providers were removed. The Agent gathers context itself with tools such as read_file, grep_search, and codebase.",
      );
    case "models":
      configYaml.models = [
        {
          provider: "openai-compatible",
          model: "example-model-id-from-provider-docs",
          apiKey: "${{ secrets.ANTHROPIC_API_KEY }}",
          name: "Example model",
          roles: ["chat", "edit"],
        },
      ];
      break;
    case "rules":
      configYaml.rules = ["Always give concise responses"];
      break;
    case "docs":
      throw new Error(
        "Indexed docs were removed. Use the search_web or fetch_url_content Agent tools instead.",
      );
    case "prompts":
      configYaml.prompts = [
        {
          name: "New prompt",
          description: "New prompt",
          prompt:
            "Please write a thorough suite of unit tests for this code, making sure to cover all relevant edge cases",
        },
      ];
      break;
    case "mcpServers":
      throw new Error("Use the MCP manager in Settings to add a server.");
  }

  return configYaml;
}

function getFileExtension(blockType: BlockType): string {
  if (blockType === "rules" || blockType === "prompts") {
    return "md";
  }
  return "yaml";
}

export function getFileContent(blockType: BlockType): string {
  if (blockType === "rules") {
    return createRuleMarkdown("New Rule", "Your rule content", {
      description: "A description of your rule",
    });
  } else if (blockType === "prompts") {
    return createPromptMarkdown(
      "New prompt",
      "Please write a thorough suite of unit tests for this code, making sure to cover all relevant edge cases",
      {
        description: "New prompt",
        invokable: true,
      },
    );
  } else {
    return YAML.stringify(getContentsForNewBlock(blockType));
  }
}

export async function findAvailableFilename(
  baseDirUri: string,
  blockType: BlockType,
  fileExists: (uri: string) => Promise<boolean>,
  extension?: string,
  isGlobal?: boolean,
  baseFilenameOverride?: string,
): Promise<string> {
  const fileExtension = extension ?? getFileExtension(blockType);
  let baseFilename = "";

  const trimmedOverride = baseFilenameOverride?.trim();
  if (trimmedOverride) {
    if (blockType === "rules") {
      const withoutExtension = trimmedOverride.replace(/\.[^./\\]+$/, "");
      const sanitized = sanitizeRuleName(withoutExtension);
      baseFilename = sanitized;
    } else {
      baseFilename = trimmedOverride;
    }
  }
  if (!baseFilename) {
    baseFilename =
      blockType === "rules" && isGlobal
        ? "global-rule"
        : `new-${BLOCK_TYPE_CONFIG[blockType]?.filename}`;
  }

  let counter = 0;
  let fileUri: string;

  do {
    const suffix = counter === 0 ? "" : `-${counter}`;
    fileUri = joinPathsToUri(
      baseDirUri,
      `${baseFilename}${suffix}.${fileExtension}`,
    );
    counter++;
  } while (await fileExists(fileUri));

  return fileUri;
}

export async function createNewWorkspaceBlockFile(
  ide: IDE,
  blockType: BlockType,
  baseFilename?: string,
): Promise<void> {
  const workspaceDirs = await ide.getWorkspaceDirs();
  if (workspaceDirs.length === 0) {
    throw new Error(
      "No workspace directories found. Make sure you've opened a folder in your IDE.",
    );
  }

  const baseDirUri = joinPathsToUri(workspaceDirs[0], `.continue/${blockType}`);

  const fileUri = await findAvailableFilename(
    baseDirUri,
    blockType,
    ide.fileExists.bind(ide),
    undefined,
    false,
    baseFilename,
  );

  const fileContent = getFileContent(blockType);

  await ide.writeFile(fileUri, fileContent);
  await ide.openFile(fileUri);
}

export async function createNewGlobalRuleFile(
  ide: IDE,
  baseFilename?: string,
): Promise<void> {
  try {
    const globalDir = localPathToUri(getContinueGlobalPath());

    // Create the rules subdirectory within the global directory
    const rulesDir = joinPathsToUri(globalDir, "rules");

    const fileUri = await findAvailableFilename(
      rulesDir,
      "rules",
      ide.fileExists.bind(ide),
      undefined,
      true, // isGlobal = true for global rules
      baseFilename,
    );

    const fileContent = getFileContent("rules");

    await ide.writeFile(fileUri, fileContent);

    await ide.openFile(fileUri);
  } catch (error) {
    throw error;
  }
}
