import { ILLM } from "../..";
import { countTokensAsync } from "../../llm/countTokens";
import {
  ContinueError,
  ContinueErrorReason,
} from "@continuedev/shared/util/errors";

export async function halfOfContextTokens(model: ILLM): Promise<number> {
  const context = await model.currentContext?.();
  return (context?.current ?? model.contextLength) / 2;
}

export async function throwIfFileExceedsHalfOfContext(
  filepath: string,
  content: string,
  model: ILLM | null,
) {
  if (model) {
    const [tokens, tokenLimit] = await Promise.all([
      countTokensAsync(content, model.model),
      halfOfContextTokens(model),
    ]);
    if (tokens > tokenLimit) {
      throw new ContinueError(
        ContinueErrorReason.FileTooLarge,
        `File ${filepath} is too large (${tokens} tokens vs ${tokenLimit} token limit). Try another approach`,
      );
    }
  }
}
