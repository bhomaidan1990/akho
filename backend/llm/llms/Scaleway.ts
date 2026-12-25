import OpenAI from "./OpenAI";

import { LLMOptions } from "../../index.js";

class Scaleway extends OpenAI {
  static providerName = "scaleway";
  static defaultOptions: Partial<LLMOptions> = {
    apiBase: "https://api.scaleway.ai/v1/",
    model: "qwen3-coder-30b-a3b-instruct",
    useLegacyCompletionsEndpoint: false,
  };

  private static MODEL_IDS: { [name: string]: string } = {
    "llama3.1-8b": "llama-3.1-8b-instruct",
    "llama3.3-70b": "llama-3.3-70b-instruct",
    "pixtral-12b": "pixtral-12b-2409",
    "mistral-small3.1": "mistral-small-3.1-24b-instruct-2503",
    "mistral-small3.2": "mistral-small-3.2-24b-instruct-2506",
    "devstral-small": "devstral-small-2505",
    "deepseek-r1-distill-llama-70b": "deepseek-r1-distill-llama-70b",
    "qwen2.5-coder-32b": "qwen2.5-coder-32b-instruct",
    "qwen3-coder-30b-a3b": "qwen3-coder-30b-a3b-instruct",
    "qwen3-235b-a22b": "qwen3-235b-a22b-instruct-2507",
    "gemma-3-27b": "gemma-3-27b-it",
    "gpt-oss-120b": "gpt-oss-120b",
  };

  protected _convertModelName(model: string) {
    return Scaleway.MODEL_IDS[model] || this.model;
  }
}

export default Scaleway;
