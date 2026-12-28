import { providers } from "../pages/AddNewModel/configs/providers";

export interface ErrorAnalysis {
  parsedError: string;
  statusCode?: number;
  message?: string;
  modelTitle: string;
  providerName: string;
  apiKeyUrl?: string;
  helpUrl?: string;
  customErrorMessage?: string;
}

/**
 * Plain wording for a compileChat context failure, with the token
 * counts from the raw error when present. Returns null for other
 * errors so callers keep their existing handling.
 */
export function describeCompileContextError(errorText: string): string | null {
  if (!errorText.includes("Not enough context")) {
    return null;
  }
  const model = errorText.match(/Not enough context for ([^:]+):/)?.[1];
  if (model) {
    return (
      `${errorText.split("\n")[0]} ` +
      "The request was not sent with a truncated prompt."
    );
  }
  const count = (label: string) =>
    errorText.match(new RegExp(label + ": ~?(\\d+)"))?.[1];
  const context = count("contextLength");
  const tools = count("tools");
  const system = count("system message");
  const required = count("required input");
  const output = count("max output tokens");
  const parts = [
    context && `context ${context} tokens`,
    tools && `tools about ${tools}`,
    system && `system prompt about ${system}`,
    required && `required input about ${required}`,
    output && `output reserve ${output}`,
  ].filter(Boolean);
  const counts = parts.length ? ` (${parts.join(", ")})` : "";
  return (
    `This model context is too small for the tools and system prompt${counts}. ` +
    "Approve context growth if prompted, increase contextLength for this model in your config, choose a model with a larger loaded context, or reduce attached context, then resubmit."
  );
}

function parseErrorMessage(fullErrMsg: string): string {
  if (
    !fullErrMsg ||
    typeof fullErrMsg !== "string" ||
    !fullErrMsg.includes("\n\n")
  ) {
    return fullErrMsg;
  }

  const msg = fullErrMsg.split("\n\n").slice(1).join("\n\n");
  try {
    const parsed = JSON.parse(msg);
    if (parsed.error !== undefined && parsed.error !== null) {
      return JSON.stringify(parsed.error);
    }
    if (parsed.message !== undefined && parsed.message !== null) {
      return JSON.stringify(parsed.message);
    }
    return msg;
  } catch (e) {
    return msg;
  }
}

export function analyzeError(
  error: unknown,
  selectedModel: any,
): ErrorAnalysis {
  const errorMessage = (error as any)?.message;
  const parsedError = parseErrorMessage(
    typeof errorMessage === "string" ? errorMessage : "",
  );

  // Collect model information to display useful error info
  let modelTitle = "Chat model";
  let providerName = "the model provider";
  let apiKeyUrl: string | undefined = undefined;

  if (selectedModel) {
    modelTitle = selectedModel.title;
    providerName = selectedModel.underlyingProviderName;

    // If there's a matching provider from add model form provider info
    // We can get more info
    const foundProvider = Object.values(providers).find(
      (p) => p?.provider === selectedModel.underlyingProviderName,
    );
    if (foundProvider) {
      providerName = foundProvider.title;
      if (foundProvider.apiKeyUrl) {
        apiKeyUrl = foundProvider.apiKeyUrl;
      }
    }
  }

  let message: undefined | string = undefined;
  let statusCode: undefined | number = undefined;

  // Attempt to get error message and status code from error
  if (
    error &&
    (error instanceof Error || typeof error === "object") &&
    "message" in error &&
    typeof error["message"] === "string"
  ) {
    message = error["message"];
    const parts = message?.split(" ") ?? [];

    // Handle single word case (like "404")
    if (parts.length === 1) {
      const trimmed = parts[0].trim();
      if (trimmed !== "") {
        const code = Number(trimmed);
        if (!Number.isNaN(code)) {
          statusCode = code;
        }
      }
    } else if (parts.length > 1) {
      const status = parts[0] === "HTTP" ? parts[1] : parts[0];
      if (status) {
        const code = Number(status);
        if (!Number.isNaN(code)) {
          statusCode = code;
        }
      }
    }
  }

  let helpUrl: string | undefined = undefined;
  let customErrorMessage: string | undefined = undefined;

  const lowerMessage = (message ?? "").toLowerCase();
  const lowerParsedError = parsedError.toLowerCase();
  const errorText = lowerMessage + " " + lowerParsedError;

  // OpenAI organization verification error (reasoning summaries or streaming)
  const isOpenAI =
    errorText.includes("openai") ||
    (providerName ?? "").toLowerCase().includes("openai");
  if (
    isOpenAI &&
    (errorText.includes(
      "organization must be verified to generate reasoning summaries",
    ) ||
      errorText.includes("organization must be verified to stream"))
  ) {
    helpUrl =
      "https://help.openai.com/en/articles/10910291-api-organization-verification";
    customErrorMessage =
      "Your OpenAI organization must be verified for this feature. To avoid this, add `useResponsesApi: false` to your model config to use the /chat/completions endpoint instead, or verify your organization via the help page.";
  }

  // Invalid API key detection
  if (
    errorText.includes("incorrect api key provided") ||
    errorText.includes("invalid api key") ||
    errorText.includes("invalid x-api-key")
  ) {
    customErrorMessage =
      "This error usually happens when the API key is actually invalid. Check your API key value or try a new one.";

    // UI payloads carry hasKey only; a secret-location apiKey means the
    // reference could not be resolved (keychain/env missing).
    if (
      selectedModel &&
      !selectedModel.hasKey &&
      String(selectedModel.apiKeyLocation ?? "").includes("secrets")
    ) {
      customErrorMessage =
        "API key secret not found. Re-add the key so it is stored in the system keychain, or set the referenced environment variable.";
    }
  }

  // Missing authentication header (no API key configured)
  if (errorText.includes("missing bearer or basic authentication")) {
    helpUrl = "https://docs.continue.dev/reference#models";
    customErrorMessage =
      'No API key was sent with the request. Add "apiKey" to your model config.';
  }

  // Ollama tool call parsing failure (transient model output issue)
  if (errorText.includes("error parsing tool call")) {
    customErrorMessage =
      "This model produced an invalid tool call that Ollama could not parse. " +
      "This is a known transient issue — you can resubmit your message to try again. " +
      'Enabling "Only use system message tools" in Settings > Experimental ' +
      "may reduce these errors by avoiding Ollama's native tool call parser.";
  }

  // Model hit its output limit and produced no reply at all
  if (
    errorText.includes("output limit") ||
    errorText.includes("done_reason: length") ||
    errorText.includes("entire output budget")
  ) {
    const modelLabel =
      (message + " " + parsedError).match(
        /Model "[^"]+"(?: \([^)]+\))?/,
      )?.[0] ?? "The model";
    customErrorMessage =
      `${modelLabel} hit its output limit before producing a reply, so this turn is empty. ` +
      "Increase maxTokens for this model in your config, shorten the prompt or context, " +
      "or switch to a model with a larger output budget, then resubmit.";
  }

  // 402 Insufficient Balance
  if (statusCode === 402 || errorText.includes("insufficient balance")) {
    const providerLabel = providerName || "your provider";
    customErrorMessage = `Your ${providerLabel} account appears to be out of credits. Add more credits to your account to continue using this model.`;
  }

  return {
    parsedError,
    statusCode,
    message,
    modelTitle,
    providerName,
    apiKeyUrl,
    helpUrl,
    customErrorMessage,
  };
}
