import { beforeEach, describe, expect, it } from "vitest";
import {
  legacyContextEntryErrors,
  legacyContextEntryMessage,
  legacyDocsEntryErrors,
  resetLegacyContextEntryWarnings,
} from "./legacyContextEntries";

describe("legacy context config entries", () => {
  beforeEach(() => resetLegacyContextEntryWarnings());

  it("warns once per entry and names the Agent tool migration", () => {
    const first = legacyContextEntryErrors(["codebase", "codebase", "web"]);
    expect(first).toHaveLength(2);
    expect(first[0].fatal).toBe(false);
    expect(first[0].severity).toBe("info");
    expect(first[0].message).toContain("codebase");
    expect(legacyContextEntryErrors(["codebase", "web"])).toEqual([]);
  });

  it("warns for unknown entries without failing", () => {
    const errors = legacyContextEntryErrors(["something-custom", undefined]);
    expect(errors).toHaveLength(1);
    expect(errors[0].message).toContain("Agent tools");
  });

  it("names the source config file and notices once per source", () => {
    const first = legacyContextEntryErrors(
      ["codebase"],
      "file:///ws/.continue/config.yaml",
    );
    expect(first).toHaveLength(1);
    expect(first[0].severity).toBe("info");
    expect(first[0].uri).toBe("file:///ws/.continue/config.yaml");
    expect(first[0].message).toContain(
      "Source: file:///ws/.continue/config.yaml",
    );
    expect(
      legacyContextEntryErrors(
        ["codebase"],
        "file:///ws/.continue/config.yaml",
      ),
    ).toEqual([]);
    expect(
      legacyContextEntryErrors(["codebase"], "file:///other/config.yaml"),
    ).toHaveLength(1);
  });

  it("warns once for legacy docs entries", () => {
    expect(legacyDocsEntryErrors([{ name: "x" }])).toHaveLength(1);
    expect(legacyDocsEntryErrors([{ name: "y" }])).toEqual([]);
    expect(legacyDocsEntryErrors([])).toEqual([]);
    expect(legacyContextEntryMessage("docs")).toContain("search_web");
  });
});
