import { ILLM, LLMFullCompletionOptions } from "..";

import {
  removeCodeBlocksAndTrim,
  removeQuotesAndEscapes,
} from "@continuedev/shared/util";

import type { FromCoreProtocol, ToCoreProtocol } from "../protocol";
import type { IMessenger } from "../protocol/messenger";
import { renderChatMessage } from "@continuedev/shared/util/messageContent";
import { convertFromUnifiedHistory } from "./messageConversion";

/**
 * Pick the model for auto session titles: prefer a distinct
 * `summarize`-role model (the small/cheap model a user configured for
 * summarization) over the main chat model, so titling does not burn
 * the big model's context. Falls back to the selected chat model.
 * Note every chat model also carries the summarize role by default,
 * so only a summarize model different from the chat model counts.
 */
export function pickTitleModel(
  config:
    | {
        selectedModelByRole?: { chat?: ILLM | null; summarize?: ILLM | null };
        modelsByRole?: { summarize?: ILLM[] };
      }
    | null
    | undefined,
): ILLM | undefined {
  const chat = config?.selectedModelByRole?.chat ?? undefined;
  const selectedSummarize = config?.selectedModelByRole?.summarize ?? undefined;
  if (selectedSummarize) {
    return selectedSummarize;
  }
  const summarize = config?.modelsByRole?.summarize?.find(
    (model) => model.title !== chat?.title,
  );
  return summarize ?? chat ?? config?.modelsByRole?.summarize?.[0];
}

export class ChatDescriber {
  static maxTokens = 256; // Thinking models may spend tokens reasoning before the title
  static prompt: string | undefined =
    "Given the following... please reply with a title for the chat that is 3-4 words in length, all words used should be directly related to the content of the chat, avoid using verbs unless they are directly related to the content of the chat, no additional text or explanation, you don't need ending punctuation.\n\n";
  static messenger: IMessenger<ToCoreProtocol, FromCoreProtocol>;
  private static loggedTitleFailure = false;

  static async describe(
    model: ILLM,
    completionOptions: LLMFullCompletionOptions,
    message: string,
  ): Promise<{ title?: string; error?: string }> {
    if (!ChatDescriber.prompt) {
      return {};
    }

    // Clean up and distill the message we want to send to the LLM
    message = removeCodeBlocksAndTrim(message);

    if (!message) {
      return {};
    }

    completionOptions.maxTokens = ChatDescriber.maxTokens;
    completionOptions.reasoning = false;

    // Prompt the user's current LLM for the title. A failed title must
    // not break the chat, but it must reach the user as a calm notice,
    // never only as a console log.
    let titleResponse;
    try {
      titleResponse = await model.chat(
        [
          {
            role: "user",
            content: ChatDescriber.prompt + message,
          },
        ],
        new AbortController().signal,
        completionOptions,
      );
    } catch (e) {
      // Never surface as a chat error, but do not hide a permanently
      // broken title model either: log once per process.
      if (!ChatDescriber.loggedTitleFailure) {
        ChatDescriber.loggedTitleFailure = true;
        console.debug(`Chat title generation failed: ${e}`);
      }
      return {
        error: e instanceof Error ? e.message : String(e),
      };
    }

    // Set the title
    const title = removeQuotesAndEscapes(renderChatMessage(titleResponse));
    return title
      ? { title }
      : { error: "The title model returned an empty title." };
  }

  // CLI-specific method that works with BaseLlmApi
  static async describeWithBaseLlmApi(
    llmApi: any, // BaseLlmApi - using any to avoid import issues
    modelConfig: any, // ModelConfig - using any to avoid import issues
    message: string,
  ): Promise<string | undefined> {
    if (!ChatDescriber.prompt) {
      return;
    }

    // Clean up and distill the message we want to send to the LLM
    message = removeCodeBlocksAndTrim(message);

    if (!message) {
      return;
    }

    try {
      // Create the chat message in the unified format
      const chatMessage = {
        role: "user" as const,
        content: ChatDescriber.prompt + message,
      };

      // Convert to OpenAI format - use a simple fallback to avoid import issues
      const openaiMessages = convertFromUnifiedHistory([
        {
          message: chatMessage,
          contextItems: [],
        },
      ]);

      // Set up completion options for non-streaming
      const completionOptions = {
        model: modelConfig.model,
        messages: openaiMessages,
        max_tokens: ChatDescriber.maxTokens,
        stream: false as const,
      };

      // Call the LLM
      const titleResponse = await llmApi.chatCompletionNonStream(
        completionOptions,
        new AbortController().signal,
      );

      // Extract and clean up the response
      if (titleResponse.choices && titleResponse.choices.length > 0) {
        const content = titleResponse.choices[0].message.content;
        if (content) {
          return removeQuotesAndEscapes(content);
        }
      }

      return undefined;
    } catch (error) {
      return undefined;
    }
  }

  //   // TODO: Allow the user to manually set specific/tailored prompts to generate their titles
  //   static async setup() {
  //     if(config?.prompt) {
  //         ChatDescriber.prompt = config?.prompt;
  //     }
  //   }
}
