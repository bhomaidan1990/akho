import { SlashCommandDescWithSource } from "@continuedev/shared";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { MockIdeMessenger } from "../../../../context/MockIdeMessenger";
import { renderPromptV2 } from "./renderPromptv2";

function getTestPromptV2Command(body: string): SlashCommandDescWithSource {
  return {
    prompt: body,
    name: "test-prompt-name",
    description: "test-prompt-description",
    source: "prompt-file-v2",
  };
}

describe("renderPromptV2", () => {
  const ideMessenger = new MockIdeMessenger();
  beforeEach(async () => {
    vi.clearAllMocks();
    ideMessenger.resetMocks();
  });

  it("renders a prompt file with no attachments unchanged", async () => {
    const rendered = await renderPromptV2(
      ideMessenger,
      getTestPromptV2Command("Simple prompt with no attachments"),
    );
    expect(rendered).toBe("Simple prompt with no attachments");
  });

  it("leaves URL attachments as plain text for Agent tools", async () => {
    const rendered = await renderPromptV2(
      ideMessenger,
      getTestPromptV2Command("Content with URL @https://example.com"),
    );
    expect(rendered).toBe("Content with URL @https://example.com");
  });

  it("inlines plain file attachments", async () => {
    ideMessenger.responses["readFile"] = "Attached contents";
    const rendered = await renderPromptV2(
      ideMessenger,
      getTestPromptV2Command("Content with file attachment @test.txt"),
    );
    expect(rendered).toContain("[Attached file: test.txt]");
    expect(rendered).toContain("Attached contents");
    expect(rendered).not.toContain("@test.txt");
  });

  it("inlines nested prompt files and their attachments", async () => {
    ideMessenger.responses["readFile"] = "Contents @myfile.txt";
    const rendered = await renderPromptV2(
      ideMessenger,
      getTestPromptV2Command("Main prompt with nested @test.prompt"),
    );
    expect(rendered).toContain("[Attached file: test.prompt]");
    expect(rendered).toContain("Contents");
    expect(rendered).toContain("[Attached file: myfile.txt]");
  });

  it("leaves unknown names as plain text", async () => {
    ideMessenger.responses["fileExists"] = false;
    const rendered = await renderPromptV2(
      ideMessenger,
      getTestPromptV2Command("Content with legacy name @unsupported"),
    );
    expect(rendered).toBe("Content with legacy name @unsupported");
  });
});
