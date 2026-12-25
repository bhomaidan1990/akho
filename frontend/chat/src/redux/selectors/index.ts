import { createSelector } from "@reduxjs/toolkit";
import {
  ComboBoxItem,
  ComboBoxItemType,
} from "../../components/mainInput/types";
import { RootState } from "../store";

export const selectSlashCommandComboBoxInputs = createSelector(
  [(state: RootState) => state.config.config.slashCommands],
  (slashCommands) => {
    const builtIns: ComboBoxItem[] = (slashCommands ?? []).some(
      (cmd) => cmd.name === "compact",
    )
      ? []
      : [
          {
            title: "compact",
            description: "Compact conversation into a summary to free context",
            type: "slashCommand" as ComboBoxItemType,
            content: "",
            source: "built-in",
          } as ComboBoxItem,
        ];
    return [
      ...builtIns,
      ...(slashCommands?.map((cmd) => {
        let content = cmd.prompt;

        // For MCP prompts without content, show that it failed to load
        if (cmd.source === "mcp-prompt" && !content) {
          content = "[MCP Prompt - failed to load content during startup]";
        }

        return {
          title: cmd.name,
          description: cmd.description,
          type: "slashCommand" as ComboBoxItemType,
          content: content,
          source: cmd.source,
        } as ComboBoxItem;
      }) || []),
    ];
  },
);

export const selectSlashCommands = createSelector(
  [(state: RootState) => state.config.config.slashCommands],
  (slashCommands) => {
    return slashCommands || [];
  },
);



