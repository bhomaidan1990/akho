import { JSONContent } from "@tiptap/react";
import {
  ContextItemWithId,
  MessageContent,
  RangeInFile,
  SlashCommandDescWithSource,
} from "@continuedev/shared";
import { IIdeMessenger } from "../../../../context/IdeMessenger";
import { processEditorContent } from "./processEditorContent";
import { renderSlashCommandPrompt } from "./renderSlashCommand";

interface ResolveEditorContentInput {
  editorState: JSONContent;
  ideMessenger: IIdeMessenger;
  availableSlashCommands: SlashCommandDescWithSource[];
}

interface ResolveEditorContentOutput {
  selectedContextItems: ContextItemWithId[];
  selectedCode: RangeInFile[];
  content: MessageContent;
}

/**
 * Convert editor input to message content. Plain attachments (images,
 * selected code blocks) are already in the parts; gathering workspace
 * context is the Agent tools job, not a pre-send provider step.
 */
export async function resolveEditorContent({
  editorState,
  ideMessenger,
  availableSlashCommands,
}: ResolveEditorContentInput): Promise<ResolveEditorContentOutput> {
  const { parts, selectedCode, slashCommandName } =
    processEditorContent(editorState);
  const { slashedParts } = await renderSlashCommandPrompt(
    ideMessenger,
    slashCommandName,
    parts,
    availableSlashCommands,
    selectedCode,
  );
  return {
    selectedContextItems: [],
    selectedCode,
    content: slashedParts,
  };
}
