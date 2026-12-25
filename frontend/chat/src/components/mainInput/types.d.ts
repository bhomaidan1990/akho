import { SlashCommandSource } from "@continuedev/shared";

export type ComboBoxItemType = "slashCommand" | "action";

export interface ComboBoxItem {
  title: string;
  description: string;
  id?: string;
  content?: string;
  type: ComboBoxItemType;
  label?: string;
  icon?: string;
  action?: () => void;
  slashCommandSource?: SlashCommandSource;
}
