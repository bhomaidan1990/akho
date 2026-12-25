import { describe, expect, it, vi } from "vitest";
import { collectMcpPages } from "./mcpPagination";

describe("collectMcpPages", () => {
  it("collects items from every page in order", async () => {
    const fetchPage = vi
      .fn()
      .mockResolvedValueOnce({ items: ["tool-a"], nextCursor: "page-2" })
      .mockResolvedValueOnce({ items: ["tool-b", "tool-c"] });

    await expect(collectMcpPages(fetchPage)).resolves.toEqual([
      "tool-a",
      "tool-b",
      "tool-c",
    ]);
    expect(fetchPage).toHaveBeenNthCalledWith(1, undefined, undefined);
    expect(fetchPage).toHaveBeenNthCalledWith(2, "page-2", undefined);
  });

  it("returns an empty result when the first page is empty", async () => {
    const fetchPage = vi.fn().mockResolvedValue({ items: [] });

    await expect(collectMcpPages(fetchPage)).resolves.toEqual([]);
    expect(fetchPage).toHaveBeenCalledTimes(1);
  });

  it("passes the abort signal to each page request", async () => {
    const controller = new AbortController();
    const fetchPage = vi
      .fn()
      .mockResolvedValueOnce({ items: [1], nextCursor: "next" })
      .mockResolvedValueOnce({ items: [2] });

    await expect(
      collectMcpPages(fetchPage, { signal: controller.signal }),
    ).resolves.toEqual([1, 2]);
    expect(fetchPage).toHaveBeenNthCalledWith(1, undefined, controller.signal);
    expect(fetchPage).toHaveBeenNthCalledWith(2, "next", controller.signal);
  });

  it("stops before making a request when already aborted", async () => {
    const controller = new AbortController();
    controller.abort();
    const fetchPage = vi.fn();

    await expect(
      collectMcpPages(fetchPage, { signal: controller.signal }),
    ).rejects.toMatchObject({ name: "AbortError" });
    expect(fetchPage).not.toHaveBeenCalled();
  });

  it("rejects repeated cursors instead of looping forever", async () => {
    const fetchPage = vi
      .fn()
      .mockResolvedValueOnce({ items: [1], nextCursor: "same" })
      .mockResolvedValueOnce({ items: [2], nextCursor: "same" });

    await expect(collectMcpPages(fetchPage)).rejects.toThrow(
      "MCP pagination returned a repeated cursor",
    );
    expect(fetchPage).toHaveBeenCalledTimes(2);
  });

  it("rejects a result that exceeds the configured page limit", async () => {
    const fetchPage = vi
      .fn()
      .mockResolvedValue({ items: [1], nextCursor: "next" });

    await expect(collectMcpPages(fetchPage, { maxPages: 2 })).rejects.toThrow(
      "MCP pagination exceeded the 2-page safety limit",
    );
    expect(fetchPage).toHaveBeenCalledTimes(2);
  });

  it("rejects invalid page limits", async () => {
    await expect(collectMcpPages(vi.fn(), { maxPages: 0 })).rejects.toThrow(
      "maxPages must be a positive safe integer",
    );
  });
});
