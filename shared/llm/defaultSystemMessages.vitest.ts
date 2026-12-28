import { describe, expect, it } from "vitest";
import {
  COMPOSITION_PATTERNS,
  DEFAULT_AGENT_SYSTEM_MESSAGE,
  DEFAULT_CHAT_SYSTEM_MESSAGE,
  DEFAULT_PLAN_SYSTEM_MESSAGE,
} from "./defaultSystemMessages";

describe("Phase 5 composition patterns in agent system message (#433)", () => {
  it("exports COMPOSITION_PATTERNS with the four documented shapes", () => {
    expect(COMPOSITION_PATTERNS).toContain(
      "investigate-inspect-test-summarize",
    );
    expect(COMPOSITION_PATTERNS).toContain("act-then-verify");
    expect(COMPOSITION_PATTERNS).toContain("terminal multi-step");
    expect(COMPOSITION_PATTERNS).toContain("MCP state honesty");
  });

  it("requires verification from tool results, not chat text alone", () => {
    expect(COMPOSITION_PATTERNS).toMatch(/tool results/i);
    expect(COMPOSITION_PATTERNS).toMatch(/not from\s+chat text alone/i);
  });

  it("forbids inventing tools and silent enable of disabled or untrusted servers", () => {
    expect(COMPOSITION_PATTERNS).toMatch(/Never invent a tool name/i);
    expect(COMPOSITION_PATTERNS).toMatch(/do\s+not\s+silently enable/i);
  });

  it("states that cancellation stops the whole chain", () => {
    expect(COMPOSITION_PATTERNS).toMatch(
      /Cancellation of the\s+chat stops the whole chain/i,
    );
  });

  it("embeds composition guidance only in the agent system message", () => {
    expect(DEFAULT_AGENT_SYSTEM_MESSAGE).toContain(COMPOSITION_PATTERNS);
    expect(DEFAULT_CHAT_SYSTEM_MESSAGE).not.toContain(
      "investigate-inspect-test-summarize",
    );
    expect(DEFAULT_PLAN_SYSTEM_MESSAGE).not.toContain(
      "investigate-inspect-test-summarize",
    );
  });

  it("does not introduce a workflow engine, registry, or Code Mode wording", () => {
    const banned = [
      "workflow engine",
      "pattern registry",
      "Code Mode",
      "standing permission",
    ];
    for (const phrase of banned) {
      expect(DEFAULT_AGENT_SYSTEM_MESSAGE.toLowerCase()).not.toContain(
        phrase.toLowerCase(),
      );
    }
  });
});

describe("Narration rule in agent system message (#148)", () => {
  it("requires one intent sentence before the first tool batch and on direction changes", () => {
    expect(DEFAULT_AGENT_SYSTEM_MESSAGE).toMatch(/Narration:/);
    expect(DEFAULT_AGENT_SYSTEM_MESSAGE).toMatch(
      /one short sentence of intent before the first tool batch/i,
    );
    expect(DEFAULT_AGENT_SYSTEM_MESSAGE).toMatch(/not before every call/i);
  });

  it("keeps the narration rule out of the chat and plan system messages", () => {
    expect(DEFAULT_CHAT_SYSTEM_MESSAGE).not.toContain("Narration:");
    expect(DEFAULT_PLAN_SYSTEM_MESSAGE).not.toContain("Narration:");
  });
});
