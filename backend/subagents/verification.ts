import type { ContinueConfig } from "@continuedev/shared";
import type { CriticVerdict } from "@continuedev/shared/subagents/verification";

import {
  CloudApprovalHandler,
  selectRoutedChatConfigWithApproval,
} from "../config/chatModelRouting";

/**
 * Routed critic for deterministic verification (issue #19, M3.S2).
 *
 * The critic model is selected through the M1 capability router,
 * including cloud approval, never by model name. Its verdict is
 * inferred evidence only: the shared verifier records it in its
 * own check record and it cannot upgrade a deterministic check.
 * Any routing, model, or parse failure is NOT RUN, never PASS.
 */
export function createRoutedCritic(input: {
  config: ContinueConfig;
  requestApproval: CloudApprovalHandler;
  signal?: AbortSignal;
}): (criterion: string, evidenceSummary: string) => Promise<CriticVerdict> {
  return async (criterion, evidenceSummary) => {
    const boundedEvidence = evidenceSummary.slice(0, 8000);
    let selection;
    try {
      selection = await selectRoutedChatConfigWithApproval(
        input.config,
        undefined,
        {
          requiresTools: false,
          requiresVision: false,
          estimatedInputTokens:
            Math.ceil((criterion.length + boundedEvidence.length) / 4) + 256,
          outputReserveTokens: 512,
          taskType: "standard",
          risk: "normal",
        },
        input.requestApproval,
      );
    } catch (error) {
      return {
        outcome: "NOT RUN",
        reason: `Critic routing failed: ${error instanceof Error ? error.message : String(error)}`,
      };
    }
    const model = selection.config.selectedModelByRole.chat;
    if (!model) {
      return {
        outcome: "NOT RUN",
        reason: "No chat model is configured for the critic.",
      };
    }
    const candidate = selection.decision?.trace.candidates.find(
      (entry) => entry.id === selection.decision?.modelId,
    );
    const critic = {
      modelId: selection.decision?.modelId ?? model.model,
      ...(candidate ? { origin: candidate.origin } : {}),
      ...(selection.decision?.estimatedCost !== undefined
        ? { costUsd: selection.decision.estimatedCost }
        : {}),
    };
    try {
      const message = await model.chat(
        [
          {
            role: "system",
            content:
              "You are a verification critic. Judge only the stated criterion against the supplied evidence. Reply with exactly PASS or FAIL on the first line, then one short reason. Missing evidence is FAIL, never PASS.",
          },
          {
            role: "user",
            content: `Criterion: ${criterion}\n\nEvidence:\n${boundedEvidence}`,
          },
        ],
        input.signal ?? new AbortController().signal,
        { maxTokens: 512 },
      );
      const text = typeof message.content === "string" ? message.content : "";
      const first = text.trim().split("\n")[0]?.trim().toUpperCase();
      if (first !== "PASS" && first !== "FAIL") {
        return {
          outcome: "NOT RUN",
          output: text.slice(0, 1000),
          reason: "Critic reply did not contain a PASS or FAIL verdict.",
          critic,
        };
      }
      return {
        outcome: first,
        output: text.slice(0, 1000),
        critic,
      };
    } catch (error) {
      return {
        outcome: "NOT RUN",
        reason: `Critic model failed: ${error instanceof Error ? error.message : String(error)}`,
        critic,
      };
    }
  };
}
