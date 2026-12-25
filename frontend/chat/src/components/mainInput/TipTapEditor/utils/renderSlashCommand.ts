import {
  MessagePart,
  RangeInFile,
  SlashCommandDescWithSource,
} from "@continuedev/shared";
import { stripImages } from "@continuedev/shared/util/messageContent";

import { IIdeMessenger } from "../../../../context/IdeMessenger";
import { renderMcpPrompt } from "./renderMcpPrompt";
import { getRenderedV1Prompt } from "./renderPromptv1";
import { renderPromptV2 } from "./renderPromptv2";

/*
Slash commands can come from many sources. Render based on the source.
*/
export async function renderSlashCommandPrompt(
  ideMessenger: IIdeMessenger,
  commandName: string | undefined,
  parts: MessagePart[],
  availableSlashCommands: SlashCommandDescWithSource[],
  selectedCode: RangeInFile[],
): Promise<{
  slashedParts: MessagePart[];
}> {
  const NO_COMMAND = {
    slashedParts: parts,
  };
  if (!commandName) {
    return NO_COMMAND;
  }
  const command = availableSlashCommands.find((c) => c.name === commandName);
  if (!command) {
    return NO_COMMAND;
  }

  const nonTextParts = parts.filter((part) => part.type !== "text");
  const textParts = parts.filter((part) => part.type === "text");
  const slashedParts: MessagePart[] = [...nonTextParts];

  const userInput = stripImages(textParts).trimStart();

  switch (command.source) {
    case "mcp-prompt":
      const renderedMcpPrompt = await renderMcpPrompt(
        command,
        ideMessenger,
        userInput,
      );
      slashedParts.push({
        type: "text",
        text: renderedMcpPrompt,
      });
      break;
    case "prompt-file-v1":
    case "prompt-file-v2":
    case "yaml-prompt-block":
    case "invokable-rule":
      if (!command.prompt) {
        console.warn(`Invalid/empty prompt from slash command ${command.name}`);
        break;
      }
      let renderedPrompt: string;
      if (
        command.source === "prompt-file-v1" ||
        command.prompt.includes("{{{ input }}}")
      ) {
        renderedPrompt = await getRenderedV1Prompt(
          ideMessenger,
          command,
          userInput,
          selectedCode,
        );
      } else {
        const inlined = await renderPromptV2(ideMessenger, command);
        renderedPrompt = [inlined, userInput].join("\n\n").trim();
      }

      if (renderedPrompt) {
        slashedParts.push({
          type: "text",
          text: renderedPrompt, // Includes user input
        });
      } else {
        console.warn(
          `Invalid/empty prompt + input from slash command ${command.name}`,
        );
      }

      break;
    case "built-in":
    case "json-custom-command":
      if (!command.prompt) {
        console.warn(`Slash command ${command.name} is missing prompt`);
        break;
      }
      let rendered = command.prompt;
      if (userInput) {
        rendered += `\n\n${userInput}`;
      }
      if (rendered) {
        slashedParts.push({
          type: "text",
          text: rendered,
        });
      } else {
        console.warn(
          `Invalid/empty prompt + input from slash command ${command.name}`,
        );
      }
    default:
      break;
  }
  return {
    slashedParts,
  };
}
