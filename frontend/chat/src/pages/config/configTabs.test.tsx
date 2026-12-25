import { describe, expect, it } from "vitest";

import { getAllTabs } from "./configTabs";

describe("config tabs", () => {
  it("has no Recipes or Skills tab; skills stay in chat", () => {
    const tabs = getAllTabs();
    expect(tabs.map((t) => t.id)).not.toContain("recipes");
    expect(tabs.map((t) => t.id)).not.toContain("skills");
    expect(tabs.map((t) => t.label)).not.toContain("Recipes");
    expect(tabs.map((t) => t.label)).not.toContain("Skills");
  });
});
