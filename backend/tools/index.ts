import { ConfigDependentToolParams, Tool } from "..";
import { deriveOrchestrationAvailability } from "@continuedev/shared/subagents/orchestrationAvailability";
import { modelSupportsMultiEdit } from "@continuedev/shared/llm/toolSupport";
import * as toolDefinitions from "./definitions";
import { computerControlTool } from "@continuedev/shared/tools/definitions/computerControl";
import { loadMarkdownSkills } from "../config/markdown/loadMarkdownSkills";

// I'm writing these as functions because we've messed up 3 TIMES by pushing to const, causing duplicate tool definitions on subsequent config loads.
export const getBaseToolDefinitions = () => [
  toolDefinitions.readFileTool,
  toolDefinitions.readFileRangeTool,
  toolDefinitions.createNewFileTool,
  toolDefinitions.renameFileTool,
  toolDefinitions.runTerminalCommandTool,
  toolDefinitions.terminalSessionTool,
  toolDefinitions.interactiveTerminalTool,
  toolDefinitions.globSearchTool,
  toolDefinitions.viewDiffTool,
  toolDefinitions.readCurrentlyOpenFileTool,
  toolDefinitions.lsTool,
  toolDefinitions.createRuleBlock,
  toolDefinitions.fetchUrlContentTool,
  toolDefinitions.loadToolsTool,
];

export const getConfigDependentToolDefinitions = async (
  params: ConfigDependentToolParams,
): Promise<Tool[]> => {
  const { enableExperimentalTools, isRemote } = params;
  const tools: Tool[] = [];

  tools.push(await toolDefinitions.requestRuleTool(params));

  const { skills, errors } = await loadMarkdownSkills(params.ide, {
    includeContent: false,
  });
  params.configErrors?.push(...errors);
  if (skills.length > 0 || params.enableSkillCatalog) {
    tools.push(toolDefinitions.readSkillTool, toolDefinitions.searchSkillsTool);
  }
  if (params.enableSkillCatalog) {
    tools.push(toolDefinitions.installSkillTool);
  }

  // Browser actions are exposed only by Desktop's authenticated bridge.
  // Non-Desktop IDEs keep the tools unavailable rather than routing elsewhere.
  if (params.ide.browserRequest) {
    tools.push(
      toolDefinitions.browserListTabsTool,
      toolDefinitions.browserReadPageTool,
      toolDefinitions.browserReadCursorTool,
      toolDefinitions.browserWaitTool,
      toolDefinitions.browserScrollTool,
      toolDefinitions.browserClickTool,
      toolDefinitions.browserFillTool,
      toolDefinitions.browserSelectTool,
      toolDefinitions.browserSetCheckedTool,
      toolDefinitions.browserPressKeyTool,
      toolDefinitions.browserActionPlanTool,
      toolDefinitions.browserSubmitFormTool,
      toolDefinitions.browserReadConsoleTool,
      toolDefinitions.browserRunJavaScriptTool,
    );
  }

  // Web search and semantic codebase retrieval are core agent capabilities,
  // not experimental features.
  tools.push(
    toolDefinitions.searchWebTool,
    toolDefinitions.codebaseTool,
    toolDefinitions.searchMcpToolsTool,
    toolDefinitions.callMcpToolTool,
    toolDefinitions.createPlanTool,
    toolDefinitions.updatePlanTool,
    toolDefinitions.rememberFactTool,
    toolDefinitions.recallMemoryTool,
    toolDefinitions.forgetFactTool,
    toolDefinitions.searchSessionsTool,
  );

  if (enableExperimentalTools) {
    tools.push(
      toolDefinitions.viewRepoMapTool,
      toolDefinitions.viewSubdirectoryTool,
    );
  }

  // The same pure capability matrix drives Settings status and the
  // backend advertisement gates; stale tool lists are checked again by
  // each implementation before starting work.
  const orchestration = deriveOrchestrationAvailability({
    enableSubagentsPhaseA: params.enableSubagentsPhaseA,
    enableSubagentsPhaseB: params.enableSubagentsPhaseB,
    enableSubagentsPhaseC: params.enableSubagentsPhaseC,
  });
  if (orchestration.researchWorkers.active) {
    tools.push(toolDefinitions.delegateResearchTool);
  }
  if (orchestration.writeWorkers.active) {
    tools.push(toolDefinitions.delegateWriteTool);
  }
  if (orchestration.runTrackingAndControl.active) {
    tools.push(toolDefinitions.delegateStatusTool);
  }

  if (
    modelSupportsMultiEdit({ capabilities: params.modelCapabilities } as any)
  ) {
    tools.push(toolDefinitions.multiEditTool);
  } else {
    tools.push(toolDefinitions.editFileTool);
    tools.push(toolDefinitions.singleFindAndReplaceTool);
  }

  if (params.enableToolOutputCompression) {
    tools.push(toolDefinitions.expandToolOutputTool);
  }

  if (params.ide.captureScreenshot) {
    tools.push(toolDefinitions.takeScreenshotTool);
  }

  // Mouse/keyboard takeover (issue #216) is only offered when the host
  // can forward to a desktop main process that owns the lease. The
  // tool itself still asks for permission on every call and main
  // refuses with control-off until the user enables a lease.
  if (params.ide.computerControl) {
    tools.push(computerControlTool);
  }

  if (params.ide.readFileBinary) {
    tools.push(toolDefinitions.readImageTool);
  }

  // missing support for remote os calls: https://github.com/microsoft/vscode/issues/252269
  if (!isRemote) {
    tools.push(toolDefinitions.grepSearchTool);
  }

  return tools;
};

export { serializeTool } from "@continuedev/shared/tools";
