import { Mutex } from "async-mutex";
import { JSONSchema7, JSONSchema7Object } from "json-schema";
import { v4 as uuidv4 } from "uuid";

import { streamResponse } from "../openai-adapters/fetch";
import {
  ChatContextWindow,
  ChatMessage,
  ChatMessageRole,
  CompletionOptions,
  IDE,
  LLMFullCompletionOptions,
  LLMOptions,
  ModelInstaller,
  ThinkingChatMessage,
  AssistantChatMessage,
} from "../../index.js";
import {
  DEFAULT_MAX_TOKENS,
  DEFAULT_REASONING_TOKENS,
} from "@continuedev/shared/llm/constants";
import { parseMistralToolCalls } from "@continuedev/shared/tools/systemMessageTools/mistralToolCalls";
import { renderChatMessage } from "@continuedev/shared/util/messageContent";
import { getRemoteModelInfo } from "../../util/ollamaHelper.js";
import { extractBase64FromDataUrl } from "../../util/url.js";
import { BaseLLM } from "../index.js";
import {
  getTokenCountingBufferSafety,
  measureChatDemand,
} from "../countTokens.js";
import {
  couldBeToolMarker,
  splitCompleteToolBuffer,
  translateNativeComputerUse,
  parseXmlToolCalls,
} from "./parseXmlToolCalls.js";
import { recordFailure } from "../../diagnostics/failureLedger.js";
import { describeError } from "@continuedev/shared/util/errorReport";

type OllamaChatMessage = {
  role: ChatMessageRole;
  content: string;
  images?: string[] | null;
  thinking?: string;
  tool_name?: string;
  tool_call_id?: string;
  tool_calls?: {
    id?: string;
    function: {
      name: string;
      arguments: JSONSchema7Object;
    };
  }[];
};

// See https://github.com/ollama/ollama/blob/main/docs/modelfile.md for details on each parameter
interface OllamaModelFileParams {
  mirostat?: number;
  mirostat_eta?: number;
  mirostat_tau?: number;
  num_ctx?: number;
  repeat_last_n?: number;
  repeat_penalty?: number;
  temperature?: number;
  seed?: number;
  stop?: string | string[];
  tfs_z?: number;
  num_predict?: number;
  top_k?: number;
  top_p?: number;
  min_p?: number;
  num_gpu?: number;

  // Deprecated or not directly supported here:
  num_thread?: number;
  use_mmap?: boolean;
  num_gqa?: number;
  num_keep?: number;
  typical_p?: number;
  presence_penalty?: number;
  frequency_penalty?: number;
  penalize_newline?: boolean;
  numa?: boolean;
  num_batch?: number;
  main_gpu?: number;
  low_vram?: boolean;
  vocab_only?: boolean;
  use_mlock?: boolean;
}

// See https://github.com/ollama/ollama/blob/main/docs/api.md
interface OllamaBaseOptions {
  model: string; // the model name
  options?: OllamaModelFileParams; // additional model parameters listed in the documentation for the Modelfile such as temperature
  format?: "json" | Record<string, unknown>;
  stream?: boolean; // if false the response will be returned as a single response object, rather than a stream of objects
  keep_alive?: number; // controls how long the model will stay loaded into memory following the request (default: 5m)
}

interface OllamaRawOptions extends OllamaBaseOptions {
  prompt: string; // the prompt to generate a response for
  suffix?: string; // the text after the model response
  images?: string[]; // a list of base64-encoded images (for multimodal models such as llava)
  system?: string; // system message to (overrides what is defined in the Modelfile)
  template?: string; // the prompt template to use (overrides what is defined in the Modelfile)
  context?: string; // the context parameter returned from a previous request to /generate, this can be used to keep a short conversational memory
  raw?: boolean; // if true no formatting will be applied to the prompt. You may choose to use the raw parameter if you are specifying a full templated prompt in your request to the API
}

interface OllamaChatOptions extends OllamaBaseOptions {
  messages: OllamaChatMessage[]; // the messages of the chat, this can be used to keep a chat memory
  tools?: OllamaTool[]; // the tools of the chat, this can be used to keep a tool memory
  // Not supported yet - tools: tools for the model to use if supported. Requires stream to be set to false
  // And correspondingly, tool calls in OllamaChatMessage
  // Ollama accepts a boolean, or a level ("low" | "medium" | "high")
  // on models that support thinking levels (Mistral, gpt-oss).
  think?: boolean | "low" | "medium" | "high";
}

type OllamaBaseResponse = {
  model: string;
  created_at: string;
} & (
  | {
      done: false;
    }
  | {
      done: true;
      done_reason: string;
      total_duration: number; // Time spent generating the response in nanoseconds
      load_duration: number; // Time spent loading the model in nanoseconds
      prompt_eval_count: number; // Number of tokens in the prompt
      prompt_eval_duration: number; // Time spent evaluating the prompt in nanoseconds
      eval_count: number; // Number of tokens in the response
      eval_duration: number; // Time spent generating the response in nanoseconds
      context: number[]; // An encoding of the conversation used in this response; can be sent in the next request to keep conversational memory
    }
);

type OllamaErrorResponse = {
  error: string;
};

type N8nChatReponse = {
  type: string;
  content?: string;
  metadata: {
    nodeId: string;
    nodeName: string;
    itemIndex: number;
    runIndex: number;
    timestamps: number;
  };
};

type OllamaRawResponse =
  | OllamaErrorResponse
  | (OllamaBaseResponse & {
      response: string; // the generated response
    });

type OllamaChatResponse =
  | OllamaErrorResponse
  | (OllamaBaseResponse & {
      message: OllamaChatMessage;
    })
  | N8nChatReponse;

interface OllamaTool {
  type: "function";
  function: {
    name: string;
    description?: string;
    parameters?: JSONSchema7;
  };
}

function defaultOllamaApiBase() {
  const host = process.env.OLLAMA_HOST;
  if (!host) {
    return "http://localhost:11434/";
  }
  return `${/^https?:\/\//.test(host) ? "" : "http://"}${host.replace(/\/$/, "")}/`;
}

/**
 * Thinking level for one Ollama chat request.
 *
 * High thinking is the general default and is preserved whenever
 * reasoning is enabled. A tools array being available is not proof
 * this turn is a tool call: in agent mode tools are present on
 * analysis and final-answer turns too, and lowering those would
 * silently degrade exactly the turns high thinking is for. Thinking
 * is lowered only on an explicit tool-call phase signal: a forced
 * toolChoice, or a caller-supplied reasoningLevel of "low". Level
 * strings are only sent to families that accept them; other
 * thinking models keep the boolean form.
 */
export function ollamaThinkOption(
  model: string,
  reasoning: boolean | undefined,
  explicitToolCallPhase: boolean,
): boolean | "low" | "high" {
  if (reasoning !== true) return false;
  const levelCapable = /(mistral|magistral|gpt-oss)/i.test(model);
  if (explicitToolCallPhase) return levelCapable ? "low" : false;
  return levelCapable ? "high" : true;
}

/** Forced tool choice is the explicit tool-call phase signal. */
export function isForcedToolChoice(toolChoice: unknown): boolean {
  if (toolChoice === "required" || toolChoice === "any") return true;
  return (
    !!toolChoice &&
    typeof toolChoice === "object" &&
    (toolChoice as { type?: string }).type === "function"
  );
}

/**
 * Default output budget when neither the request nor the model config
 * sets maxTokens. Reasoning models get 16384: the old 4096 + 2048
 * budget was consumed entirely by high thinking on large prompts,
 * producing empty length turns. Capped at a quarter of the effective
 * context so small windows keep room for the prompt.
 */
export function ollamaDefaultMaxTokens(
  reasoning: boolean | undefined,
  effectiveContextLength: number,
): number {
  const wanted = reasoning ? 16384 : DEFAULT_MAX_TOKENS;
  return Math.min(wanted, Math.floor(effectiveContextLength / 4));
}

export function ollamaThinkingCap(options: CompletionOptions): number {
  const budget = options.reasoningBudgetTokens;
  return budget !== undefined && Number.isFinite(budget) && budget > 0
    ? Math.max(1, Math.floor(budget))
    : DEFAULT_REASONING_TOKENS;
}

/**
 * A thinking model can burn its whole output budget on reasoning and
 * return empty content with done_reason "length". Surfacing that as an
 * empty assistant reply looks like a silent failure in the GUI, so turn
 * it into a clear, actionable error instead.
 */
export function emptyOllamaResponseError(
  doneReason: string | undefined,
  sawThinking: boolean,
  model?: {
    title?: string;
    model?: string;
    originName?: string;
    contextLength?: number;
    maxTokens?: number;
    reasoning?: boolean;
  },
): Error {
  // Name the exact model: with a main model plus an image describer,
  // "the model" does not tell the user which one burned its budget.
  const label = model?.model
    ? model.title && model.title !== model.model
      ? `Model "${model.title}" (${model.model})`
      : `Model "${model.model}"`
    : "The model";
  if (doneReason === "length") {
    const where = model?.originName ? ` on ${model.originName}` : "";
    const budget =
      model?.maxTokens !== undefined
        ? ` Output budget was ${model.maxTokens} tokens` +
          (model.contextLength
            ? ` in a ${model.contextLength} token context window`
            : "") +
          `, thinking ${model.reasoning ? "on" : "off"}.`
        : "";
    const error = new Error(
      (sawThinking
        ? `${label}${where} used its entire output budget on thinking and produced no reply (done_reason: length).`
        : `${label}${where} hit its output limit before producing any reply (done_reason: length).`) +
        budget +
        ` Increase maxTokens for this model in your config, shorten the prompt/context, or switch to a non-thinking model.`,
    );
    (error as { code?: string }).code = "ollama_empty_length";
    return error;
  }
  return new Error(
    `${label} returned an empty reply with no content and no tool calls. Try again, shorten the prompt/context, or switch models.`,
  );
}

export function isOllamaToolNotFoundError(message: string): boolean {
  return /(?:^|[\s:{"'])tool '[^']+' not found/i.test(message.trim());
}

type OllamaLoadedModel = {
  context_length?: number;
  digest?: string;
};

class Ollama extends BaseLLM implements ModelInstaller {
  static providerName = "ollama";
  static defaultOptions: Partial<LLMOptions> = {
    apiBase: defaultOllamaApiBase(),
    maxEmbeddingBatchSize: 64,
  };

  private static modelsBeingInstalled: Set<string> = new Set();
  private static modelsBeingInstalledMutex = new Mutex();

  private fimSupported: boolean = false;

  private modelInfoPromise: Promise<void> | undefined = undefined;
  // Shared across instances: config reloads create fresh LLM objects, and
  // a dead endpoint (e.g. SSH tunnel down) must not spam /api/show errors
  // for every model on every reload. Retry at most once a minute.
  private static modelInfoFailures = new Map<string, number>();
  private static emptyLengthThinkOffUntil = new Map<string, number>();
  private static readonly EMPTY_LENGTH_THINK_OFF_MS = 30 * 60_000;
  private static readonly MODEL_INFO_RETRY_MS = 60_000;
  private readonly configuredLimit?: number;
  private readonly configuredOutput?: number;
  private trainedLimit?: number;
  /** Modelfile num_ctx only. Trained context is not a default window. */
  private modelDefault?: number;
  private loadedLimit?: number;
  private readonly windows = new Map<string, ChatContextWindow>();

  constructor(options: LLMOptions) {
    super(options);
    this.configuredLimit = options.contextLength;
    // Discovery reports the trained maximum. It bounds growth, it is
    // never presented or allocated as the effective window.
    this.trainedLimit = options.detectedContextLength;
    this.configuredOutput = options.completionOptions?.maxTokens;
    this._contextLength = options.contextLength;
  }

  ensureModelInfo(force = false): Promise<void> {
    if (force) {
      this.modelInfoPromise = undefined;
    }
    if (this.modelInfoPromise) {
      return this.modelInfoPromise;
    }

    if (this.model === "AUTODETECT") {
      return Promise.resolve();
    }
    const failureKey = this.getEndpoint("api/show") + "|" + this._getModel();
    const lastFailure = Ollama.modelInfoFailures.get(failureKey);
    if (
      !force &&
      lastFailure &&
      Date.now() - lastFailure < Ollama.MODEL_INFO_RETRY_MS
    ) {
      return Promise.resolve();
    }

    const headers: Record<string, string> = {
      "Content-Type": "application/json",
    };

    if (this.apiKey) {
      headers.Authorization = `Bearer ${this.apiKey}`;
    }

    this.modelInfoPromise = this.fetch(this.getEndpoint("api/show"), {
      method: "POST",
      signal: AbortSignal.timeout(5000),
      headers: headers,
      body: JSON.stringify({ name: this._getModel() }),
    })
      .then(async (response) => {
        if (response?.status !== 200) {
          this.modelInfoPromise = undefined;
          Ollama.modelInfoFailures.set(failureKey, Date.now());
          return;
        }
        Ollama.modelInfoFailures.delete(failureKey);
        const body = await response.json();
        this.trainedLimit =
          this.trainedContextFromInfo(body.model_info) ?? this.trainedLimit;
        this.modelDefault = this.contextLengthFromShow(body);
        if (Array.isArray(body.capabilities)) {
          const reported = body.capabilities;
          this.capabilities = {
            ...this.capabilities,
            // Server metadata fills unspecified capabilities. A user
            // override already present wins over the server report.
            tools: this.capabilities?.tools ?? reported.includes("tools"),
            uploadImage:
              this.capabilities?.uploadImage ?? reported.includes("vision"),
            reasoning:
              this.capabilities?.reasoning ?? reported.includes("thinking"),
            autocomplete:
              this.capabilities?.autocomplete ?? reported.includes("insert"),
            fim: this.capabilities?.fim ?? reported.includes("insert"),
          };
        }
        if (body.parameters) {
          const params = [];
          for (const line of body.parameters.split("\n")) {
            let parts = line.match(/^(\S+)\s+((?:".*")|\S+)$/);
            if (!parts || parts.length < 2) {
              continue;
            }
            let key = parts[1];
            let value = parts[2];
            switch (key) {
              case "stop":
                if (!this.completionOptions.stop) {
                  this.completionOptions.stop = [];
                }
                try {
                  this.completionOptions.stop.push(JSON.parse(value));
                } catch (e) {
                  console.warn(
                    `Error parsing stop parameter value "{value}: ${e}`,
                  );
                }
                break;
              default:
                break;
            }
          }
        }

        /**
         * There is no API to get the model's FIM capabilities, so we have to
         * make an educated guess. If a ".Suffix" variable appears in the template
         * it's a good indication the model supports FIM.
         */
        this.fimSupported = !!body?.template?.includes(".Suffix");
      })
      .catch((e) => {
        this.modelInfoPromise = undefined;
        const firstFailure = !Ollama.modelInfoFailures.has(failureKey);
        Ollama.modelInfoFailures.set(failureKey, Date.now());
        if (firstFailure) {
          console.warn(
            "Ollama at " +
              this.apiBase +
              " unreachable (" +
              (e?.code ?? e?.message ?? e) +
              ") — is Ollama running, or the SSH tunnel up? " +
              "ssh -N -L 11435:localhost:11434 ai-pc@ai-pc",
          );
        }
      });

    return this.modelInfoPromise;
  }

  // Map of "continue model name" to Ollama actual model name
  private modelMap: Record<string, string> = {
    "mistral-7b": "mistral:7b",
    "mixtral-8x7b": "mixtral:8x7b",
    "llama2-7b": "llama2:7b",
    "llama2-13b": "llama2:13b",
    "codellama-7b": "codellama:7b",
    "codellama-13b": "codellama:13b",
    "codellama-34b": "codellama:34b",
    "codellama-70b": "codellama:70b",
    "llama3-8b": "llama3:8b",
    "llama3-70b": "llama3:70b",
    "llama3.1-8b": "llama3.1:8b",
    "llama3.1-70b": "llama3.1:70b",
    "llama3.1-405b": "llama3.1:405b",
    "llama3.2-1b": "llama3.2:1b",
    "llama3.2-3b": "llama3.2:3b",
    "llama3.2-11b": "llama3.2:11b",
    "llama3.2-90b": "llama3.2:90b",
    "phi-2": "phi:2.7b",
    "phind-codellama-34b": "phind-codellama:34b-v2",
    "qwen2.5-coder-0.5b": "qwen2.5-coder:0.5b",
    "qwen2.5-coder-1.5b": "qwen2.5-coder:1.5b",
    "qwen2.5-coder-3b": "qwen2.5-coder:3b",
    "qwen2.5-coder-7b": "qwen2.5-coder:7b",
    "qwen2.5-coder-14b": "qwen2.5-coder:14b",
    "qwen2.5-coder-32b": "qwen2.5-coder:32b",
    "wizardcoder-7b": "wizardcoder:7b-python",
    "wizardcoder-13b": "wizardcoder:13b-python",
    "wizardcoder-34b": "wizardcoder:34b-python",
    "zephyr-7b": "zephyr:7b",
    "codeup-13b": "codeup:13b",
    "deepseek-1b": "deepseek-coder:1.3b",
    "deepseek-7b": "deepseek-coder:6.7b",
    "deepseek-33b": "deepseek-coder:33b",
    "neural-chat-7b": "neural-chat:7b-v3.3",
    "starcoder-1b": "starcoder:1b",
    "starcoder-3b": "starcoder:3b",
    "starcoder2-3b": "starcoder2:3b",
    "stable-code-3b": "stable-code:3b",
    "granite-code-3b": "granite-code:3b",
    "granite-code-8b": "granite-code:8b",
    "granite-code-20b": "granite-code:20b",
    "granite-code-34b": "granite-code:34b",
  };

  private _getModel() {
    return this.modelMap[this.model] ?? this.model;
  }

  saveChatWindow(window: ChatContextWindow) {
    const id = uuidv4();
    this.windows.set(id, window);
    setTimeout(() => this.windows.delete(id), 60_000).unref();
    return id;
  }

  async resolveChatWindow(
    messages: ChatMessage[],
    options: LLMFullCompletionOptions,
    signal: AbortSignal,
    ide?: Pick<IDE, "requestContextGrowth">,
    planId?: string,
  ): Promise<ChatContextWindow> {
    signal.throwIfAborted();
    if (this.unavailable) {
      throw new Error(
        `Ollama model ${this._getModel()} is unavailable because SSH machine ${this.originName ?? "for this model"} is not activated. Activate ${this.originName ?? "the machine"} in Settings, then retry.`,
      );
    }
    if (planId) {
      const window = this.windows.get(planId);
      this.windows.delete(planId);
      if (window) return window;
      // Expired plan, engine restart, tunnel reconnect, or model switch:
      // no request was sent yet, so recomputing the window is a safe
      // automatic resend with no duplicate message or tool execution.
      console.warn(
        "Model loading or stale context plan; recomputing request window.",
      );
      recordFailure({
        report: describeError(
          "llm/model-loading",
          new Error("Model loading cold start recovered automatically"),
        ),
        severity: "info",
        recovery: "recovered",
        providerKind: "ollama",
      });
    }
    const { current, loaded, limit, digest } =
      await this.currentContext(signal);
    signal.throwIfAborted();
    const params = this.chatParameters(messages, options);
    // An explicit contextLength in config is the user's chosen window and
    // consent to allocate it: it must win over Ollama's loaded default
    // (8192), capped only by the model's trained limit. Without this,
    // a config of 32768 still ran at 8192 until a growth approval.
    const explicitTarget = this.configuredLimit
      ? Math.min(
          this.configuredLimit,
          this.trainedLimit ?? this.configuredLimit,
        )
      : undefined;
    const effective = explicitTarget ?? current;
    const maxTokens =
      options.maxTokens ??
      this.configuredOutput ??
      ollamaDefaultMaxTokens(options.reasoning, effective);
    const window: ChatContextWindow = {
      contextLength: effective,
      maxTokens,
      numCtx: explicitTarget ?? (loaded ? current : undefined),
      source: explicitTarget
        ? "configured"
        : loaded
          ? "loaded"
          : this.modelDefault
            ? "model-default"
            : "unknown-default",
      trainedContextLength: this.trainedLimit,
      ...(explicitTarget && loaded && explicitTarget > loaded
        ? { increased: true }
        : {}),
    };
    if (explicitTarget) return window;
    if (loaded && (!this.trainedLimit || limit <= current)) return window;
    const { requiredTokens, minimumTokens, systemTokens, toolTokens } =
      measureChatDemand({
        ...params,
        knownContextLength: current,
        maxTokens,
      });
    if (!loaded && !this.trainedLimit && !this.modelDefault) {
      if (
        messages.some((message) => message.metadata?.contextRequired) ||
        requiredTokens + maxTokens + getTokenCountingBufferSafety(current) >
          current
      )
        throw new Error(
          `Ollama model ${this._getModel()} at ${this.apiBase} did not report its context length via /api/ps, /api/show, or /api/tags. Check the endpoint is reachable, load the model and retry, set contextLength in config, or shorten this request.`,
        );
      return window;
    }
    const required =
      requiredTokens + maxTokens + getTokenCountingBufferSafety(limit) <= limit
        ? requiredTokens + maxTokens
        : minimumTokens + maxTokens;
    if (required + getTokenCountingBufferSafety(current) <= current)
      return window;
    let proposed = current;
    while (
      proposed < limit &&
      required + getTokenCountingBufferSafety(proposed) > proposed
    ) {
      proposed = Math.min(proposed * 2, limit);
    }
    const label = this.originName
      ? `${this._getModel()} on ${this.originName}`
      : this._getModel();
    const counts =
      `context ${current} tokens (${loaded ? "loaded window from /api/ps" : "current window, model not loaded"}), ` +
      `trained context ${this.trainedLimit}, tools about ${toolTokens}, ` +
      `system prompt about ${systemTokens}, required input about ` +
      `${Math.ceil(required - maxTokens)}, output reserve ${maxTokens}`;
    if (required + getTokenCountingBufferSafety(proposed) > proposed)
      throw new Error(
        `Not enough context for ${label}: ${counts}. ` +
          `Even the trained context cannot fit this request. ` +
          `Choose a model with a larger context or shorten the request, then resubmit.`,
      );
    // No approval channel (unattended stream, or a consumed context
    // plan being recomputed for a precompiled request): return the
    // loaded window and let compile be the guard. It throws the
    // named counts error if the request truly does not fit, and a
    // precompiled approved request is not re-litigated here.
    if (!ide?.requestContextGrowth) return window;
    const approved = await ide.requestContextGrowth(
      {
        apiBase: this.apiBase!,
        model: this._getModel(),
        current,
        proposed,
        required: Math.ceil(required + getTokenCountingBufferSafety(proposed)),
        digest,
      },
      signal,
    );
    signal.throwIfAborted();
    if (!approved)
      throw new Error(
        `Not enough context for ${label}: ${counts}. ` +
          `Context growth to ${proposed} tokens was not approved, so ` +
          `the request was not sent. Resubmit and choose Allow once or ` +
          `Remember up to this size, set contextLength for this model ` +
          `in your config, or choose a model with a larger loaded context.`,
      );
    return {
      contextLength: proposed,
      maxTokens,
      numCtx: proposed,
      increased: true,
      source: "approved-growth",
      trainedContextLength: this.trainedLimit,
    };
  }

  async currentContext(signal?: AbortSignal) {
    const model = this._getModel();
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
    };
    if (this.apiKey) headers.Authorization = `Bearer ${this.apiKey}`;
    const runningModel = () =>
      this.fetch(this.getEndpoint("api/ps"), { signal, headers })
        .then(async (response) => {
          const { models } = await response.json();
          if (!Array.isArray(models)) return undefined;
          return (
            models.find(
              (entry: { name?: string; model?: string }) =>
                (entry.model ?? entry.name)?.replace(/:latest$/, "") ===
                model.replace(/:latest$/, ""),
            ) ?? null
          );
        })
        .catch(() => undefined);
    let [running] = await Promise.all([runningModel(), this.ensureModelInfo()]);
    if (!running && !this.modelDefault && !this.trainedLimit) {
      // The model object may have been created before an SSH tunnel came
      // up, so the first /api/show failure must not poison this request.
      // Retry metadata on the same endpoint, then fall back to /api/tags
      // details.context_length before declaring the context unknown.
      await this.ensureModelInfo(true);
      if (!this.modelDefault && !this.trainedLimit) {
        {
          // No cross-reconnect cache: changed metadata must win.
          try {
            const response = await this.fetch(this.getEndpoint("api/tags"), {
              signal,
              headers,
            });
            const data = await response.json();
            const entry = Array.isArray(data?.models)
              ? data.models.find(
                  (candidate: { name?: string; model?: string }) =>
                    (candidate.model ?? candidate.name)?.replace(
                      /:latest$/,
                      "",
                    ) === model.replace(/:latest$/, ""),
                )
              : undefined;
            const value = entry?.details?.context_length;
            if (Number.isSafeInteger(value) && value > 0) {
              this.trainedLimit = value;
            }
          } catch {
            signal?.throwIfAborted();
          }
        }
      }
      if (running === undefined) running = await runningModel();
    }
    if (signal && running === null && this.trainedLimit) {
      signal.throwIfAborted();
      const load = await this.fetch(this.getEndpoint("api/chat"), {
        signal,
        method: "POST",
        headers,
        body: JSON.stringify({
          model,
          messages: [],
          stream: false,
          ...(this.configuredLimit
            ? {
                options: {
                  num_ctx: Math.min(
                    this.configuredLimit,
                    this.trainedLimit ?? this.configuredLimit,
                  ),
                },
              }
            : {}),
        }),
      });
      await load.text();
      running = await runningModel();
    }
    const loaded =
      Number.isSafeInteger(running?.context_length) &&
      running.context_length > 0
        ? Number(running.context_length)
        : undefined;
    const limit = Math.min(
      this.configuredLimit ?? Infinity,
      this.trainedLimit ?? Infinity,
    );
    this.loadedLimit = loaded;
    const current = Math.min(
      loaded ?? this.modelDefault ?? this.contextLength,
      limit,
    );
    const digest =
      typeof running?.digest === "string" ? running.digest : undefined;
    return { current, loaded, limit, digest };
  }

  get trainedContextLength(): number | undefined {
    return this.trainedLimit;
  }

  get loadedContextLength(): number | undefined {
    return this.loadedLimit;
  }

  override get configuredContextLength(): number | undefined {
    return this.configuredLimit;
  }

  /** Effective window only: configured, loaded, or Modelfile default. */
  get knownContextLength(): number | undefined {
    return this.configuredLimit ?? this.loadedLimit ?? this.modelDefault;
  }

  override get effectiveContextLength(): number | undefined {
    return this.knownContextLength;
  }

  get contextLength() {
    const DEFAULT_OLLAMA_CONTEXT_LENGTH = 8192; // twice of https://github.com/ollama/ollama/blob/29ddfc2cab7f5a83a96c3133094f67b22e4f27d1/envconfig/config.go#L185
    // Internal arithmetic fallback only. Display and serialization
    // use knownContextLength, so unknown is never presented as 8192
    // or capped at 32768.
    return this.knownContextLength ?? DEFAULT_OLLAMA_CONTEXT_LENGTH;
  }

  private _getModelFileParams(
    options: CompletionOptions,
    window?: ChatContextWindow,
  ): OllamaModelFileParams {
    return {
      temperature: options.temperature,
      top_p: options.topP,
      top_k: options.topK,
      num_predict: options.maxTokens,
      stop: options.stop,
      num_ctx: window?.numCtx,
      mirostat: options.mirostat,
      num_thread: options.numThreads,
      use_mmap: options.useMmap,
      min_p: options.minP,
      num_gpu: options.numGpu,
    };
  }

  private _convertToOllamaMessage(
    message: ChatMessage,
    toolNames?: Map<string, string>,
  ): OllamaChatMessage {
    const ollamaMessage: OllamaChatMessage = {
      role: message.role,
      content: "",
    };

    ollamaMessage.content = renderChatMessage(message);
    if (message.role === "tool") {
      const name =
        toolNames?.get(message.toolCallId) ??
        (typeof message.metadata?.toolName === "string"
          ? message.metadata.toolName
          : undefined) ??
        (typeof message.metadata?.name === "string"
          ? message.metadata.name
          : undefined);
      if (message.toolCallId) ollamaMessage.tool_call_id = message.toolCallId;
      ollamaMessage.tool_name = name ?? "tool";
      if (!message.toolCallId && !name) {
        ollamaMessage.role = "user";
        ollamaMessage.content = "Tool result: " + ollamaMessage.content;
        delete ollamaMessage.tool_name;
      }
    }

    // Convert assistant tool calls to Ollama format, stripping unsupported
    // fields like `index` (which causes errors on Gemma3 models).
    if (
      message.role === "assistant" &&
      "toolCalls" in message &&
      message.toolCalls?.length
    ) {
      ollamaMessage.tool_calls = message.toolCalls
        .filter((tc) => tc.function?.name)
        .map((tc) => {
          let args: JSONSchema7Object;
          if (typeof tc.function!.arguments === "string") {
            try {
              args = JSON.parse(tc.function!.arguments!);
            } catch (e) {
              console.warn(
                `Failed to parse tool call arguments for "${tc.function!.name}": ${e}`,
              );
              args = {};
            }
          } else {
            args = tc.function!.arguments
              ? (tc.function!.arguments as unknown as JSONSchema7Object)
              : {};
          }
          return {
            ...(tc.id ? { id: tc.id } : {}),
            function: {
              name: tc.function!.name!,
              arguments: args,
            },
          };
        });
    }

    if (Array.isArray(message.content)) {
      const images: string[] = [];
      message.content.forEach((part) => {
        if (part.type === "imageUrl" && part.imageUrl) {
          const image = part.imageUrl?.url
            ? extractBase64FromDataUrl(part.imageUrl.url)
            : undefined;
          if (image) {
            images.push(image);
          } else if (part.imageUrl?.url) {
            console.warn(
              "Ollama: skipping image with invalid data URL format",
              part.imageUrl.url,
            );
          }
        }
      });
      if (images.length > 0) {
        ollamaMessage.images = images;
      }
    }

    return ollamaMessage;
  }

  private _getGenerateOptions(
    options: CompletionOptions,
    prompt: string,
    suffix?: string,
    window?: ChatContextWindow,
  ): OllamaRawOptions {
    return {
      model: this._getModel(),
      prompt,
      suffix,
      raw: options.raw,
      options: this._getModelFileParams(options, window),
      keep_alive: options.keepAlive ?? 60 * 30, // 30 minutes
      stream: options.stream,
      // Not supported yet: context, images, system, template, format
    };
  }

  private getEndpoint(endpoint: string): URL {
    let base = this.apiBase;
    if (process.env.IS_BINARY) {
      base = base?.replace("localhost", "127.0.0.1");
    }

    return new URL(endpoint, base);
  }

  protected async *_streamComplete(
    prompt: string,
    signal: AbortSignal,
    options: CompletionOptions,
    window?: ChatContextWindow,
  ): AsyncGenerator<string> {
    await this.ensureModelInfo();
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
    };

    if (this.apiKey) {
      headers.Authorization = `Bearer ${this.apiKey}`;
    }
    const response = await this.fetch(this.getEndpoint("api/generate"), {
      method: "POST",
      headers: headers,
      body: JSON.stringify(
        this._getGenerateOptions(options, prompt, undefined, window),
      ),
      signal,
    });

    let buffer = "";
    for await (const value of streamResponse(response)) {
      // Append the received chunk to the buffer
      buffer += value;
      // Split the buffer into individual JSON chunks
      const chunks = buffer.split("\n");
      buffer = chunks.pop() ?? "";

      for (let i = 0; i < chunks.length; i++) {
        const chunk = chunks[i];
        if (chunk.trim() !== "") {
          let text: string;
          try {
            const j = JSON.parse(chunk) as OllamaRawResponse;
            if ("error" in j) {
              throw new Error(j.error);
            }
            text = j.response ?? "";
          } catch (e) {
            throw new Error(`Error parsing Ollama response: ${e} ${chunk}`);
          }
          // Yield outside the parse try so a consumer abort thrown into
          // this generator is not masked as a parse error.
          yield text;
        }
      }
    }
  }

  /**
   * Reorder messages so that system messages never appear directly after tool
   * messages. Some Ollama models (Mistral, Ministral) reject the sequence
   * `tool → system` with "Unexpected role 'system' after role 'tool'".
   * This moves such system messages to just before the preceding
   * assistant+tool block.
   */
  private _reorderMessagesForToolCompat(
    messages: OllamaChatMessage[],
  ): OllamaChatMessage[] {
    const result: OllamaChatMessage[] = [...messages];

    for (let i = 1; i < result.length; i++) {
      if (result[i].role === "system" && result[i - 1].role === "tool") {
        // Find the start of the tool block (assistant tool_call + tool results)
        let insertIdx = i - 1;
        while (insertIdx > 0 && result[insertIdx - 1].role === "tool") {
          insertIdx--;
        }
        // Also skip past the assistant message that triggered the tool calls
        if (insertIdx > 0 && result[insertIdx - 1].role === "assistant") {
          insertIdx--;
        }

        const [sysMsg] = result.splice(i, 1);
        result.splice(insertIdx, 0, sysMsg);
        // Don't increment i — re-check current position after splice
      }
    }

    return result;
  }

  protected async *_streamChat(
    messages: ChatMessage[],
    signal: AbortSignal,
    options: CompletionOptions,
    window?: ChatContextWindow,
  ): AsyncGenerator<ChatMessage> {
    // Some Ollama models emit tool calls as XML that the server parses
    // itself. A truncated or malformed call ends the turn with a server
    // error such as "XML syntax error on line 24: unexpected EOF"
    // instead of a reply, and nothing was executed. Retry that turn
    // once, with a repair note so a low-temperature model does not
    // repeat the same malformed output. Never retry after assistant
    // content or a tool call was yielded, and never retry other errors.
    let yieldedAssistant = false;
    const emptyKey = this.getEndpoint("api/chat") + "|" + this._getModel();
    const thinkOffUntil = Ollama.emptyLengthThinkOffUntil.get(emptyKey) ?? 0;
    const learnedThinkOff = thinkOffUntil > Date.now();
    if (!learnedThinkOff && thinkOffUntil) {
      Ollama.emptyLengthThinkOffUntil.delete(emptyKey);
    }
    const firstOptions = learnedThinkOff
      ? { ...options, reasoning: false }
      : options;
    try {
      for await (const msg of this._streamChatOnce(
        messages,
        signal,
        firstOptions,
        window,
      )) {
        if (
          msg.role === "assistant" &&
          ((typeof msg.content === "string" && msg.content.trim()) ||
            msg.toolCalls?.length)
        ) {
          yieldedAssistant = true;
        }
        yield msg;
      }
    } catch (error) {
      if (yieldedAssistant || signal.aborted) {
        throw error;
      }
      const tried = new Set<string>();
      let current: unknown = error;
      while (true) {
        const message =
          current instanceof Error ? current.message : String(current);
        const kind =
          (current as { code?: string }).code === "ollama_empty_length"
            ? "empty"
            : /XML syntax error/i.test(message)
              ? "xml"
              : isOllamaToolNotFoundError(message)
                ? "tool"
                : null;
        if (!kind || tried.has(kind) || signal.aborted) {
          throw current;
        }
        tried.add(kind);
        try {
          const retry =
            kind === "empty"
              ? this._emptyLengthRetry(
                  messages,
                  signal,
                  options,
                  window,
                  emptyKey,
                  learnedThinkOff,
                )
              : kind === "xml"
                ? this._xmlRepairRetry(
                    messages,
                    signal,
                    options,
                    window,
                    message,
                  )
                : this._clientParsedToolRetry(
                    messages,
                    signal,
                    options,
                    window,
                  );
          for await (const msg of retry) {
            if (
              msg.role === "assistant" &&
              ((typeof msg.content === "string" && msg.content.trim()) ||
                msg.toolCalls?.length)
            ) {
              yieldedAssistant = true;
            }
            yield msg;
          }
          return;
        } catch (retryError) {
          if (yieldedAssistant) {
            throw retryError;
          }
          current = retryError;
        }
      }
    }
  }

  private async *_emptyLengthRetry(
    messages: ChatMessage[],
    signal: AbortSignal,
    options: CompletionOptions,
    window: ChatContextWindow | undefined,
    emptyKey: string,
    learnedThinkOff: boolean,
  ): AsyncGenerator<ChatMessage> {
    const wanted = Math.min(
      Math.max((options.maxTokens ?? window?.maxTokens ?? 4096) * 2, 8192),
      16384,
    );
    // Cap output at half the window so the retry is not truncated again.
    const halfWindow = window?.contextLength
      ? Math.floor(window.contextLength / 2)
      : undefined;
    if (halfWindow !== undefined && halfWindow < 128) {
      const error = new Error(
        `Ollama model ${this._getModel()} hit its output limit with no reply, and its ${window!.contextLength} token context window is too small for a useful retry budget. Increase the context window or switch models.`,
      );
      (error as { code?: string }).code = "ollama_empty_length";
      throw error;
    }
    const retryMaxTokens =
      halfWindow !== undefined ? Math.min(wanted, halfWindow) : wanted;
    if (!learnedThinkOff && options.reasoning !== false) {
      Ollama.emptyLengthThinkOffUntil.set(
        emptyKey,
        Date.now() + Ollama.EMPTY_LENGTH_THINK_OFF_MS,
      );
      console.warn(
        `Ollama model ${this._getModel()}${this.originName ? ` on ${this.originName}` : ""} hit its output limit with no reply; retrying once with maxTokens ${retryMaxTokens} and thinking off; thinking is being skipped for this model for the next 30 minutes because it burned the budget with no reply.`,
      );
    } else if (!learnedThinkOff) {
      console.warn(
        `Ollama model ${this._getModel()}${this.originName ? ` on ${this.originName}` : ""} hit its output limit with no reply; retrying once with maxTokens ${retryMaxTokens} and thinking off.`,
      );
    }
    yield* this._streamChatOnce(
      [
        ...messages,
        {
          role: "user",
          content:
            "Your previous reply hit the output limit before producing any answer. Reply now directly and concisely, without thinking or repetition, or make one complete tool call if a tool is needed.",
        },
      ],
      signal,
      { ...options, maxTokens: retryMaxTokens, reasoning: false },
      window ? { ...window, maxTokens: retryMaxTokens } : window,
    );
  }

  private async *_xmlRepairRetry(
    messages: ChatMessage[],
    signal: AbortSignal,
    options: CompletionOptions,
    window: ChatContextWindow | undefined,
    message: string,
  ): AsyncGenerator<ChatMessage> {
    console.warn(
      `Ollama could not parse the model reply (${message}); retrying once with a repair note.`,
    );
    yield* this._streamChatOnce(
      [
        ...messages,
        {
          role: "user",
          content:
            "Your previous reply could not be parsed because its tool call markup was incomplete or malformed, so nothing was executed. Reply again with one complete, well-formed tool call, or plain text if no tool is needed. Keep argument values free of unescaped angle brackets and placeholder text.",
        },
      ],
      signal,
      options,
      window,
    );
  }

  private async *_clientParsedToolRetry(
    messages: ChatMessage[],
    signal: AbortSignal,
    options: CompletionOptions,
    window?: ChatContextWindow,
  ): AsyncGenerator<ChatMessage> {
    console.warn(
      "Ollama rejected a native tool call; retrying once with client-parsed tool markup.",
    );
    const names = (options.tools ?? [])
      .map((tool) => tool.function.name)
      .filter(Boolean);
    const catalog = names.length
      ? ` Use only these exact tool names: ${names.join(", ")}.`
      : "";
    yield* this._streamChatOnce(
      [
        ...messages,
        {
          role: "user",
          content:
            "Ollama rejected the native tool call, so nothing was executed. Reply with one complete tool call as assistant text using a <tool_call> block (or [TOOL_CALLS] if that is your format), or plain text if no tool is needed." +
            catalog,
        },
      ],
      signal,
      options,
      window,
      true,
    );
  }

  private async *_streamChatOnce(
    messages: ChatMessage[],
    signal: AbortSignal,
    options: CompletionOptions,
    window?: ChatContextWindow,
    omitNativeTools = false,
  ): AsyncGenerator<ChatMessage> {
    await this.ensureModelInfo();
    const toolNames = new Map<string, string>();
    for (const message of messages) {
      if (message.role !== "assistant" && message.role !== "thinking") continue;
      for (const call of message.toolCalls ?? []) {
        if (call.id && call.function?.name)
          toolNames.set(call.id, call.function.name);
      }
    }
    const thinkingCap = ollamaThinkingCap(options);
    const latestThinking = messages.findLastIndex(
      (message) => message.role === "thinking",
    );
    const ollamaMessages = this._reorderMessagesForToolCompat(
      messages.flatMap((message, index) => {
        if (message.role === "thinking") return [];
        const converted = this._convertToOllamaMessage(message, toolNames);
        const previous = messages[index - 1];
        if (
          message.role === "assistant" &&
          previous?.role === "thinking" &&
          index - 1 === latestThinking
        ) {
          const thinking = renderChatMessage(previous);
          let resent = thinking;
          if (this.countTokens(thinking) > thinkingCap) {
            resent = thinking.slice(-thinkingCap * 4);
            let tokens = this.countTokens(resent);
            while (tokens > thinkingCap && resent.length > 1) {
              const keep = Math.min(
                resent.length - 1,
                Math.max(1, Math.floor((resent.length * thinkingCap) / tokens)),
              );
              resent = resent.slice(-keep);
              tokens = this.countTokens(resent);
            }
          }
          converted.thinking = resent;
        }
        return [converted];
      }),
    );
    const chatOptions: OllamaChatOptions = {
      model: this._getModel(),
      messages: ollamaMessages,
      options: this._getModelFileParams(options, window),
      // High thinking generally; lowered only on an explicit
      // tool-call phase signal, never merely because tools are
      // available. See ollamaThinkOption.
      think: ollamaThinkOption(
        this._getModel(),
        options.reasoning,
        isForcedToolChoice(options.toolChoice) ||
          options.reasoningLevel === "low",
      ),
      keep_alive: options.keepAlive ?? 60 * 30, // 30 minutes
      stream: options.stream,
      format: options.responseSchema,
    };
    if (options.tools?.length && !omitNativeTools) {
      chatOptions.tools = options.tools.map((tool) => ({
        type: "function",
        function: {
          name: tool.function.name,
          description: tool.function.description,
          parameters: tool.function.parameters,
        },
      }));
    }
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
    };

    if (this.apiKey) {
      headers.Authorization = `Bearer ${this.apiKey}`;
    }
    const capController = new AbortController();
    const response = await this.fetch(this.getEndpoint("api/chat"), {
      method: "POST",
      headers: headers,
      body: JSON.stringify(chatOptions),
      signal: AbortSignal.any([signal, capController.signal]),
    }).catch((error) => {
      if (!window?.increased || signal.aborted) throw error;
      throw new Error(
        `Ollama could not run with ${window.contextLength} tokens. Retry with Keep current or a smaller request. ${error}`,
      );
    });
    let isThinking: boolean = false;
    let sawContent = false;
    let sawToolCalls = false;
    let sawThinking = false;
    let doneReason: string | undefined;
    const noteMessage = (msg: ChatMessage) => {
      if (msg.role === "thinking" && msg.content) {
        sawThinking = true;
      }
      if (msg.role === "assistant") {
        if (typeof msg.content === "string" && msg.content.trim()) {
          sawContent = true;
        }
        if (msg.toolCalls?.length) {
          sawToolCalls = true;
        }
      }
    };
    const throwIfEmpty = () => {
      if (signal.aborted) {
        // An abort with no content yet is still an abort, not an
        // empty reply; do not mask it.
        throw signal.reason ?? new Error("Aborted");
      }
      if (!sawContent && !sawToolCalls) {
        throw emptyOllamaResponseError(doneReason, sawThinking, {
          title: this.title,
          model: this._getModel(),
          originName: this.originName,
          contextLength: window?.contextLength,
          maxTokens: options.maxTokens ?? window?.maxTokens,
          reasoning: options.reasoning,
        });
      }
    };

    let thinkingText = "";
    const checkThinkingCap = (text: string, hasReply: boolean) => {
      if (!text || hasReply || sawContent || sawToolCalls) return;
      thinkingText += text;
      if (
        thinkingText.length <= thinkingCap ||
        this.countTokens(thinkingText) <= thinkingCap
      )
        return;
      capController.abort();
      throw emptyOllamaResponseError("length", true, {
        title: this.title,
        model: this._getModel(),
        originName: this.originName,
        contextLength: window?.contextLength,
        maxTokens: options.maxTokens ?? window?.maxTokens,
        reasoning: options.reasoning,
      });
    };

    function convertChatMessage(res: OllamaChatResponse): ChatMessage[] {
      if ("error" in res) {
        throw new Error(res.error);
      }
      if ("done" in res && res.done) {
        doneReason = res.done_reason;
      }

      if ("type" in res) {
        const { content } = res;

        if (content === "<think>") {
          isThinking = true;
        }

        if (isThinking && content) {
          // TODO better support for streaming thinking chunks, or remove this and depend on redux <think/> parsing logic
          const thinkingMessage: ThinkingChatMessage = {
            role: "thinking",
            content: content,
          };

          if (thinkingMessage) {
            // could cause issues with termination if chunk doesn't match this exactly
            if (content === "</think>") {
              isThinking = false;
            }
            // When Streaming you can't have both thinking and content
            return [thinkingMessage];
          }
        }

        if (content) {
          const chatMessage: ChatMessage = {
            role: "assistant",
            content: content,
          };
          return [chatMessage];
        }
        return [];
      }

      const { role, content, thinking, tool_calls: toolCalls } = res.message;

      if (role === "tool") {
        throw new Error(
          "Unexpected message received from Ollama with role = tool",
        );
      }

      if (role === "assistant") {
        const thinkingMessage: ThinkingChatMessage | null = thinking
          ? { role: "thinking", content: thinking }
          : null;

        if (thinkingMessage && !content && !toolCalls?.length) {
          // When Streaming you can't have both thinking and content
          return [thinkingMessage];
        }
        // Either not thinking, or not streaming
        const chatMessage: ChatMessage = { role: "assistant", content };
        if (
          res.done &&
          Number.isSafeInteger(res.prompt_eval_count) &&
          Number.isSafeInteger(res.eval_count)
        ) {
          chatMessage.usage = {
            promptTokens: res.prompt_eval_count,
            completionTokens: res.eval_count,
          };
        }

        if (
          !options.responseSchema &&
          !toolCalls?.length &&
          typeof content === "string"
        ) {
          const parsed = parseXmlToolCalls(content);
          if (parsed.toolCalls.length || parsed.transformed) {
            // Terminate/question become final text with no tool call;
            // never leak the raw computer_use block as content.
            chatMessage.content = parsed.text;
            if (parsed.toolCalls.length) {
              chatMessage.toolCalls = parsed.toolCalls;
            }
          }
        }
        if (toolCalls?.length) {
          if (typeof content === "string" && content.includes("[TOOL_CALLS]")) {
            // Native call already carries the invocation; the marker in
            // content is a duplicate leak, not visible assistant text.
            chatMessage.content = parseMistralToolCalls(content).text.trim();
          }
          // Continue handles the response as a tool call delta but
          // But ollama returns the full object in one response with no streaming
          const nativeCalls: NonNullable<AssistantChatMessage["toolCalls"]> =
            [];
          for (const tc of toolCalls) {
            if (tc.function.name === "computer_use") {
              const translated = translateNativeComputerUse(
                (tc.function.arguments ?? {}) as Record<string, unknown>,
              );
              nativeCalls.push(...translated.toolCalls);
              if (translated.text) chatMessage.content = translated.text;
            } else {
              nativeCalls.push({
                type: "function",
                id: `tc_${uuidv4()}`,
                function: {
                  name: tc.function.name,
                  arguments: JSON.stringify(tc.function.arguments),
                },
              });
            }
          }
          if (nativeCalls.length) chatMessage.toolCalls = nativeCalls;
        }

        // Return both thinking and chat messages if applicable
        return thinkingMessage ? [thinkingMessage, chatMessage] : [chatMessage];
      }

      // Fallback for all other roles
      return [{ role, content }];
    }

    if (chatOptions.stream === false) {
      if (response.status === 499) {
        return; // Aborted by user
      }
      const json = (await response.json()) as OllamaChatResponse;
      const converted = convertChatMessage(json);
      const hasReply = converted.some(
        (msg) =>
          msg.role === "assistant" &&
          ((typeof msg.content === "string" && msg.content.trim()) ||
            msg.toolCalls?.length),
      );
      for (const msg of converted) {
        if (msg.role === "thinking" && typeof msg.content === "string") {
          checkThinkingCap(msg.content, !!hasReply);
        }
        noteMessage(msg);
        yield msg;
      }
      throwIfEmpty();
    } else {
      let buffer = "";
      // Buffer XML text tool calls that arrive split across stream chunks
      let xmlPending = "";
      let pendingThinking = "";
      let pendingUsage: AssistantChatMessage["usage"];
      const flushXml = function* (all = false): Generator<ChatMessage> {
        const split = all
          ? { complete: xmlPending, remainder: "" }
          : splitCompleteToolBuffer(xmlPending);
        if (!split.complete) return;
        xmlPending = split.remainder;
        const parsed = parseXmlToolCalls(split.complete);
        if (pendingThinking) {
          const thinkingMsg: ChatMessage = {
            role: "thinking",
            content: pendingThinking,
          } as ChatMessage;
          pendingThinking = "";
          noteMessage(thinkingMsg);
          yield thinkingMsg;
        }
        if (parsed.toolCalls.length) {
          const msg: ChatMessage = {
            role: "assistant",
            content: parsed.text,
            toolCalls: parsed.toolCalls,
            ...(pendingUsage ? { usage: pendingUsage } : {}),
          };
          pendingUsage = undefined;
          noteMessage(msg);
          yield msg;
        } else if (parsed.text) {
          const msg: ChatMessage = {
            role: "assistant",
            content: parsed.text,
            ...(pendingUsage ? { usage: pendingUsage } : {}),
          };
          pendingUsage = undefined;
          noteMessage(msg);
          yield msg;
        }
      };
      for await (const value of streamResponse(response)) {
        // Append the received chunk to the buffer
        buffer += value;
        // Split the buffer into individual JSON chunks
        const chunks = buffer.split("\n");
        buffer = chunks.pop() ?? "";

        for (let i = 0; i < chunks.length; i++) {
          const chunk = chunks[i];
          if (!chunk.trim()) continue;
          let j: OllamaChatResponse;
          try {
            j = JSON.parse(chunk) as OllamaChatResponse;
          } catch (e) {
            throw new Error(`Error parsing Ollama response: ${e} ${chunk}`);
          }
          // Conversion and yields stay outside the parse try: a
          // server error from convertChatMessage surfaces verbatim,
          // and a consumer abort thrown into this generator must not
          // be masked as a parse error (nor as an empty reply:
          // throwIfEmpty rethrows aborts).
          {
            const rawThinking =
              "message" in j && j.message?.thinking
                ? j.message.thinking
                : "type" in j &&
                    j.content &&
                    (isThinking || j.content === "<think>")
                  ? j.content
                  : "";
            const rawHasReply =
              ("message" in j &&
                ((typeof j.message?.content === "string" &&
                  !!j.message.content.trim()) ||
                  !!j.message?.tool_calls?.length)) ||
              ("type" in j &&
                !!j.content &&
                !isThinking &&
                j.content !== "<think>" &&
                j.content !== "</think>");
            checkThinkingCap(rawThinking, !!rawHasReply);
            // Buffer raw chunk text before conversion when a tool
            // marker may be split across chunks: converting a
            // fragment first would transform half a block and lose
            // the assembled whole.
            const rawContent =
              "message" in j && j.message?.role === "assistant"
                ? j.message.content
                : undefined;
            if (
              !options.responseSchema &&
              typeof rawContent === "string" &&
              rawContent &&
              !("message" in j && j.message?.tool_calls?.length) &&
              (xmlPending || couldBeToolMarker(rawContent))
            ) {
              if ("done" in j && j.done) doneReason = j.done_reason;
              if ("message" in j && j.message?.thinking)
                pendingThinking += j.message.thinking;
              if (
                "done" in j &&
                j.done &&
                Number.isSafeInteger(j.prompt_eval_count) &&
                Number.isSafeInteger(j.eval_count)
              ) {
                pendingUsage = {
                  promptTokens: j.prompt_eval_count,
                  completionTokens: j.eval_count,
                };
              }
              xmlPending += rawContent;
              yield* flushXml();
              continue;
            }
            for (const msg of convertChatMessage(j)) {
              if (
                !options.responseSchema &&
                msg.role === "assistant" &&
                typeof msg.content === "string" &&
                !msg.toolCalls?.length &&
                (xmlPending || couldBeToolMarker(msg.content))
              ) {
                xmlPending += msg.content;
                yield* flushXml();
                continue;
              }
              noteMessage(msg);
              yield msg;
            }
          }
        }
      }
      if (xmlPending) {
        yield* flushXml(true);
      }
      throwIfEmpty();
    }
  }

  supportsFim(): boolean {
    return this.fimSupported;
  }

  protected async *_streamFim(
    prefix: string,
    suffix: string,
    signal: AbortSignal,
    options: CompletionOptions,
  ): AsyncGenerator<string> {
    await this.ensureModelInfo();
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
    };

    if (this.apiKey) {
      headers.Authorization = `Bearer ${this.apiKey}`;
    }
    const response = await this.fetch(this.getEndpoint("api/generate"), {
      method: "POST",
      headers: headers,
      body: JSON.stringify(this._getGenerateOptions(options, prefix, suffix)),
      signal,
    });

    let buffer = "";
    for await (const value of streamResponse(response)) {
      // Append the received chunk to the buffer
      buffer += value;
      // Split the buffer into individual JSON chunks
      const chunks = buffer.split("\n");
      buffer = chunks.pop() ?? "";

      for (let i = 0; i < chunks.length; i++) {
        const chunk = chunks[i];
        if (chunk.trim() !== "") {
          let text: string | undefined;
          try {
            const j = JSON.parse(chunk);
            if ("response" in j) {
              text = j.response;
            } else if ("error" in j) {
              throw new Error(j.error);
            }
          } catch (e) {
            throw new Error(`Error parsing Ollama response: ${e} ${chunk}`);
          }
          if (text !== undefined) {
            yield text;
          }
        }
      }
    }
  }

  detectedCapabilities: Record<string, string[]> = {};
  detectedContextLengths: Record<string, number> = {};

  private trainedContextFromInfo(info?: Record<string, unknown>) {
    const value =
      info?.[`${info["general.architecture"]}.context_length`] ??
      Object.entries(info ?? {}).find(([key]) =>
        key.endsWith(".context_length"),
      )?.[1];
    return typeof value === "number" && Number.isSafeInteger(value) && value > 0
      ? value
      : undefined;
  }

  /**
   * Capabilities Ollama reports for one model (e.g. ["completion",
   * "vision", "tools"]), or undefined when unreachable/unknown.
   * Short timeout: config loading must not hang on a dead tunnel.
   */
  async detectModelCapabilities(model: string): Promise<string[] | undefined> {
    if (this.detectedCapabilities[model]) {
      return this.detectedCapabilities[model];
    }
    try {
      const headers: Record<string, string> = {
        "Content-Type": "application/json",
      };
      if (this.apiKey) {
        headers.Authorization = `Bearer ${this.apiKey}`;
      }
      const response = await this.fetch(this.getEndpoint("api/show"), {
        method: "POST",
        headers,
        body: JSON.stringify({ model }),
        signal: AbortSignal.timeout(3000),
      });
      if (!response.ok) {
        return undefined;
      }
      const info = await response.json();
      const capabilities: string[] | undefined = info?.capabilities;
      if (capabilities) {
        this.detectedCapabilities[model] = capabilities;
      }
      const trained = this.trainedContextFromInfo(info.model_info);
      if (trained) {
        this.detectedContextLengths[model] = trained;
      }
      if (model === this._getModel()) {
        this.trainedLimit = trained ?? this.trainedLimit;
        this.modelDefault = this.contextLengthFromShow(info);
      }
      return capabilities;
    } catch {
      return undefined;
    }
  }

  private contextLengthFromShow(body: {
    parameters?: string;
    model_info?: Record<string, unknown>;
  }): number | undefined {
    const numCtx = Number(body.parameters?.match(/^num_ctx\s+(\d+)\s*$/m)?.[1]);
    // Modelfile num_ctx is a model default window. Trained context
    // from model_info is only a maximum, handled separately.
    return Number.isSafeInteger(numCtx) && numCtx > 0 ? numCtx : undefined;
  }

  async listModels(): Promise<string[]> {
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
    };

    if (this.apiKey) {
      headers.Authorization = `Bearer ${this.apiKey}`;
    }
    const response = await this.fetch(
      // localhost was causing fetch failed in pkg binary only for this Ollama endpoint
      this.getEndpoint("api/tags"),
      {
        method: "GET",
        headers: headers,
      },
    );
    const data = await response.json();
    if (response.ok) {
      // Rediscovery replaces, never accumulates, stale names or
      // metadata from a previous connection.
      this.detectedCapabilities = {};
      this.detectedContextLengths = {};
      const tagsContext = new Map<string, number>();
      for (const model of data.models ?? []) {
        const value = model?.details?.context_length;
        if (model?.name && Number.isSafeInteger(value) && value > 0) {
          tagsContext.set(model.name, value);
        }
      }
      const names: string[] = data.models.map((model: any) => model.name);
      const canComplete = await Promise.all(
        names.map(async (name) => {
          try {
            const show = await this.fetch(this.getEndpoint("api/show"), {
              method: "POST",
              headers,
              body: JSON.stringify({ model: name }),
            });
            const info = show.ok ? await show.json() : undefined;
            const capabilities: string[] | undefined = info?.capabilities;
            if (capabilities) {
              this.detectedCapabilities[name] = capabilities;
            }
            const trained =
              (info && this.trainedContextFromInfo(info.model_info)) ??
              tagsContext.get(name);
            if (trained) {
              this.detectedContextLengths[name] = trained;
            }
            return !capabilities || capabilities.includes("completion");
          } catch {
            return true;
          }
        }),
      );
      return names.filter((_, index) => canComplete[index]);
    } else {
      throw new Error(
        "Failed to list Ollama models. Make sure Ollama is running.",
      );
    }
  }

  protected async _embed(chunks: string[]): Promise<number[][]> {
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
    };

    if (this.apiKey) {
      headers.Authorization = `Bearer ${this.apiKey}`;
    }
    const resp = await this.fetch(new URL("api/embed", this.apiBase), {
      method: "POST",
      body: JSON.stringify({
        model: this.model,
        input: chunks,
      }),
      headers: headers,
    });

    if (!resp.ok) {
      throw new Error(`Failed to embed chunk: ${await resp.text()}`);
    }

    const data = await resp.json();
    const embedding: number[][] = data.embeddings;

    if (!embedding || embedding.length === 0) {
      throw new Error("Ollama generated empty embedding");
    }
    return embedding;
  }

  public async installModel(
    modelName: string,
    signal: AbortSignal,
    progressReporter?: (task: string, increment: number, total: number) => void,
  ): Promise<any> {
    const modelInfo = await getRemoteModelInfo(modelName, signal);
    if (!modelInfo) {
      throw new Error(`'${modelName}' not found in the Ollama registry!`);
    }

    const release = await Ollama.modelsBeingInstalledMutex.acquire();
    try {
      if (Ollama.modelsBeingInstalled.has(modelName)) {
        throw new Error(`Model '${modelName}' is already being installed.`);
      }
      Ollama.modelsBeingInstalled.add(modelName);
    } finally {
      release();
    }

    try {
      const response = await fetch(this.getEndpoint("api/pull"), {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${this.apiKey}`,
        },
        body: JSON.stringify({ name: modelName }),
        signal,
      });

      const reader = response.body?.getReader();
      //TODO: generate proper progress based on modelInfo size
      while (true) {
        const { done, value } = (await reader?.read()) || {
          done: true,
          value: undefined,
        };
        if (done) {
          break;
        }

        const chunk = new TextDecoder().decode(value);
        const lines = chunk.split("\n").filter(Boolean);
        for (const line of lines) {
          try {
            const data = JSON.parse(line);
            progressReporter?.(data.status, data.completed, data.total);
          } catch (e) {
            console.warn(`Error parsing Ollama pull response: ${e}`);
          }
        }
      }
    } finally {
      const release = await Ollama.modelsBeingInstalledMutex.acquire();
      try {
        Ollama.modelsBeingInstalled.delete(modelName);
      } finally {
        release();
      }
    }
  }

  public async isInstallingModel(modelName: string): Promise<boolean> {
    const release = await Ollama.modelsBeingInstalledMutex.acquire();
    try {
      return Ollama.modelsBeingInstalled.has(modelName);
    } finally {
      release();
    }
  }
}

export default Ollama;
