import { modelSelectionKey } from "@continuedev/shared/llm/modelSelection";
import { ModelRole } from "./yaml-schema";

import { ContinueConfig, ILLM } from "..";
import { LLMConfigurationStatuses } from "@continuedev/shared/llm/constants";
import {
  GlobalContext,
  GlobalContextModelSelections,
} from "../util/GlobalContext";

export function rectifySelectedModelsFromGlobalContext(
  continueConfig: ContinueConfig,
  profileId: string,
): ContinueConfig {
  const configCopy = { ...continueConfig };

  const globalContext = new GlobalContext();
  const currentSelectedModels = globalContext.get("selectedModelsByProfileId");
  const currentForProfile: GlobalContextModelSelections =
    currentSelectedModels?.[profileId] ?? {};

  let fellBack = false;
  const selections = { ...currentForProfile };

  // summarize not implemented yet
  const roles: ModelRole[] = [
    "autocomplete",
    "apply",
    "edit",
    "embed",
    "rerank",
    "chat",
  ];

  for (const role of roles) {
    let newModel: ILLM | null = null;
    const currentSelection = currentForProfile[role] ?? null;

    if (currentSelection) {
      // Legacy titles carried "(SSH: host)"; names are clean now.
      const cleanedSelection = currentSelection.replace(/ \(SSH: .+\)$/, "");
      const match = continueConfig.modelsByRole[role].find(
        (m) =>
          modelSelectionKey(m) === currentSelection ||
          m.title === currentSelection ||
          m.title === cleanedSelection,
      );
      if (match) {
        newModel = match;
      } else if (
        currentSelection.startsWith("ssh:") ||
        currentSelection.includes(" (SSH: ")
      ) {
        configCopy.selectedModelByRole[role] = null;
        continue;
      }
    }

    if (!newModel && continueConfig.modelsByRole[role].length > 0) {
      newModel =
        continueConfig.modelsByRole[role].find((m) => !m.unavailable) ??
        continueConfig.modelsByRole[role][0];
    }

    if (
      !(currentSelection === (newModel ? modelSelectionKey(newModel) : null))
    ) {
      fellBack = true;
    }

    // Currently only check for configuration status for apply
    if (
      role === "apply" &&
      newModel?.getConfigurationStatus() !== LLMConfigurationStatuses.VALID
    ) {
      continue;
    }

    configCopy.selectedModelByRole[role] = newModel;
    selections[role] = newModel ? modelSelectionKey(newModel) : null;
  }

  // In the case shared config wasn't respected,
  // Rewrite the shared config
  if (fellBack) {
    globalContext.update("selectedModelsByProfileId", {
      ...currentSelectedModels,
      [profileId]: selections,
    });
  }

  return configCopy;
}

export function withChatModel(
  config: ContinueConfig,
  key: string | undefined,
): ContinueConfig {
  const selected = config.selectedModelByRole.chat;
  if (!key || (selected && modelSelectionKey(selected) === key)) return config;
  const chat = config.modelsByRole.chat.find(
    (model) => modelSelectionKey(model) === key,
  );
  if (!chat) {
    throw new Error(`The model "${key}" is no longer configured.`);
  }
  return {
    ...config,
    selectedModelByRole: { ...config.selectedModelByRole, chat },
  };
}
