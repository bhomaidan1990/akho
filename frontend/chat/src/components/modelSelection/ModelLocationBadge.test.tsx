import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { ModelLocationBadge } from "./ModelLocationBadge";

describe("ModelLocationBadge", () => {
  it("renders the SSH PC name as a yellow outline badge aligned with cloud and local", () => {
    render(
      <>
        <ModelLocationBadge
          provider="ollama"
          origin="ssh"
          originName="gpu-box"
        />
        <ModelLocationBadge provider="gemini" />
        <ModelLocationBadge provider="ollama" />
      </>,
    );
    const badges = screen.getAllByTestId("model-location-badge");
    expect(badges.map((badge) => badge.textContent)).toEqual([
      "gpu-box",
      "Cloud·Gemini",
      "Local·Ollama",
    ]);
    for (const badge of badges) {
      expect(badge).toHaveClass("min-w-20", "justify-center");
    }
    expect(badges[0]).toHaveClass(
      "border-yellow-500/60",
      "text-yellow-700",
      "dark:border-yellow-400/60",
      "dark:text-yellow-300",
    );
    expect(badges[0].className).not.toContain("bg-amber-400");
    expect(badges[0].className).not.toContain("w-8");
  });
});
