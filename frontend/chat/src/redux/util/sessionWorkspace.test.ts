import { describe, expect, it } from "vitest";
import {
  decideSessionWorkspace,
  normalizeWorkspaceDirectory,
} from "./sessionWorkspace";

describe("normalizeWorkspaceDirectory", () => {
  it("treats file URLs and plain paths of one folder as equal", () => {
    expect(
      normalizeWorkspaceDirectory("file:///home/belal/workspace/continue"),
    ).toBe("/home/belal/workspace/continue");
    expect(normalizeWorkspaceDirectory("/home/belal/Deutsch/vokable/")).toBe(
      "/home/belal/Deutsch/vokable",
    );
    expect(normalizeWorkspaceDirectory("file:///home/belal/My%20Photos")).toBe(
      "/home/belal/My Photos",
    );
  });

  it("keeps empty and root values stable", () => {
    expect(normalizeWorkspaceDirectory("")).toBe("");
    expect(normalizeWorkspaceDirectory(undefined)).toBe("");
    expect(normalizeWorkspaceDirectory("/")).toBe("/");
  });
});

describe("decideSessionWorkspace", () => {
  const base = {
    sessionWorkspaceDirectory: "file:///home/belal/workspace/continue",
    currentWorkspaceDirectory: "file:///home/belal/workspace/continue",
    historyLength: 4,
    explicitLoad: false,
  };

  it("loads a session recorded in the current workspace", () => {
    expect(decideSessionWorkspace(base)).toEqual({ action: "load" });
    expect(
      decideSessionWorkspace({
        ...base,
        sessionWorkspaceDirectory: "/home/belal/workspace/continue/",
      }),
    ).toEqual({ action: "load" });
  });

  it("starts fresh when history belongs to another workspace", () => {
    expect(
      decideSessionWorkspace({
        ...base,
        currentWorkspaceDirectory: "file:///home/belal/Deutsch/vokable",
      }),
    ).toEqual({
      action: "fresh",
      reason: "different-workspace",
      fromWorkspace: "/home/belal/workspace/continue",
      toWorkspace: "/home/belal/Deutsch/vokable",
    });
    expect(
      decideSessionWorkspace({
        ...base,
        currentWorkspaceDirectory: "file:///home/belal/Deutsch/vokable",
        historyLength: 0,
      }).action,
    ).toBe("fresh");
  });

  it("never loads another workspace's history here, even when opened from history", () => {
    expect(
      decideSessionWorkspace({
        ...base,
        currentWorkspaceDirectory: "file:///home/belal/Deutsch/vokable",
        explicitLoad: true,
      }).action,
    ).toBe("fresh");
  });

  it("loads empty sessions and sessions without workspace context", () => {
    expect(decideSessionWorkspace({ ...base, historyLength: 0 })).toEqual({
      action: "load",
    });
    expect(
      decideSessionWorkspace({ ...base, currentWorkspaceDirectory: "" }),
    ).toEqual({ action: "load" });
  });

  it("does not guess the workspace of a legacy session on automatic restore", () => {
    expect(
      decideSessionWorkspace({ ...base, sessionWorkspaceDirectory: "" }),
    ).toEqual({
      action: "fresh",
      reason: "unknown-workspace",
      fromWorkspace: "",
      toWorkspace: "/home/belal/workspace/continue",
    });
  });

  it("adopts a legacy session into the current workspace on explicit open", () => {
    expect(
      decideSessionWorkspace({
        ...base,
        sessionWorkspaceDirectory: "",
        explicitLoad: true,
      }),
    ).toEqual({
      action: "adopt",
      workspaceDirectory: "/home/belal/workspace/continue",
    });
  });
});
