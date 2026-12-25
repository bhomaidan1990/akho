import { describe, expect, it } from "vitest";
import {
  duplicateBlockedMessage,
  hashToolArguments,
  McpDuplicateGuard,
} from "./mcpDuplicateGuard";

describe("McpDuplicateGuard", () => {
  it("blocks an identical retry in the same session", () => {
    const guard = new McpDuplicateGuard();
    guard.arm("s1", "inventory", "create_item", { name: "a", qty: 1 });
    expect(
      guard.isBlocked("s1", "inventory", "create_item", { qty: 1, name: "a" }),
    ).toBe(true);
  });

  it("does not block different arguments, tool, server, or session", () => {
    const guard = new McpDuplicateGuard();
    guard.arm("s1", "inventory", "create_item", { name: "a" });
    expect(
      guard.isBlocked("s1", "inventory", "create_item", { name: "b" }),
    ).toBe(false);
    expect(
      guard.isBlocked("s1", "inventory", "update_item", { name: "a" }),
    ).toBe(false);
    expect(guard.isBlocked("s1", "other", "create_item", { name: "a" })).toBe(
      false,
    );
    expect(
      guard.isBlocked("s2", "inventory", "create_item", { name: "a" }),
    ).toBe(false);
  });

  it("clears after verification on the same server and session only", () => {
    const guard = new McpDuplicateGuard();
    guard.arm("s1", "inventory", "create_item", { name: "a" });
    guard.arm("s1", "other", "create_item", { name: "a" });
    guard.arm("s2", "inventory", "create_item", { name: "a" });
    guard.clearForServer("s1", "inventory");
    expect(
      guard.isBlocked("s1", "inventory", "create_item", { name: "a" }),
    ).toBe(false);
    expect(guard.isBlocked("s1", "other", "create_item", { name: "a" })).toBe(
      true,
    );
    expect(
      guard.isBlocked("s2", "inventory", "create_item", { name: "a" }),
    ).toBe(true);
  });

  it("clears only the deleted session, and all sessions on clearAll", () => {
    const guard = new McpDuplicateGuard();
    guard.arm("s1", "inventory", "create_item", { name: "a" });
    guard.arm("s2", "inventory", "create_item", { name: "a" });
    guard.clearSession("s1");
    expect(
      guard.isBlocked("s1", "inventory", "create_item", { name: "a" }),
    ).toBe(false);
    expect(
      guard.isBlocked("s2", "inventory", "create_item", { name: "a" }),
    ).toBe(true);
    guard.clearAll();
    expect(guard.size).toBe(0);
  });

  it("hashes arguments canonically without storing them", () => {
    expect(hashToolArguments({ b: 1, a: { d: 2, c: 3 } })).toBe(
      hashToolArguments({ a: { c: 3, d: 2 }, b: 1 }),
    );
    expect(hashToolArguments({ name: "secret-value" })).not.toContain("secret");
  });

  it("stays bounded", () => {
    const guard = new McpDuplicateGuard();
    for (let i = 0; i < 250; i++) {
      guard.arm("s1", "inventory", "create_item", { name: `item-${i}` });
    }
    expect(guard.size).toBeLessThanOrEqual(200);
    expect(
      guard.isBlocked("s1", "inventory", "create_item", { name: "item-249" }),
    ).toBe(true);
  });

  it("blocked message names the tool and the verify-first rule, no arguments", () => {
    const message = duplicateBlockedMessage("inventory", "create_item");
    expect(message).toContain("create_item");
    expect(message).toContain("verify with a read-only tool first");
  });
});
