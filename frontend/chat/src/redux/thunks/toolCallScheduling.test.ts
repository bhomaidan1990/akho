import { describe, expect, it } from "vitest";

import {
  groupToolCallsForExecution,
  MAX_PARALLEL_READONLY_CALLS,
  runToolCallsInOrder,
} from "./toolCallScheduling";

interface Call {
  id: string;
  safe: boolean;
  key?: string;
}

const call = (id: string, safe: boolean, key = id): Call => ({ id, safe, key });
const options = {
  isParallelSafe: (c: Call) => c.safe,
  canonicalKey: (c: Call) => c.key ?? c.id,
};

const deferred = <T>() => {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
};

describe("groupToolCallsForExecution", () => {
  it("groups consecutive parallel-safe calls and isolates barriers", () => {
    const calls = [
      call("read1", true),
      call("read2", true),
      call("write", false),
      call("read3", true),
      call("terminal", false),
      call("read4", true),
    ];
    expect(
      groupToolCallsForExecution(calls, options).map((group) =>
        group.map((c) => c.id),
      ),
    ).toEqual([
      ["read1", "read2"],
      ["write"],
      ["read3"],
      ["terminal"],
      ["read4"],
    ]);
  });

  it("splits identical parallel-safe calls so the repeat sees the previous result", () => {
    const calls = [
      call("a", true, "same"),
      call("b", true, "other"),
      call("c", true, "same"),
    ];
    expect(
      groupToolCallsForExecution(calls, options).map((group) =>
        group.map((c) => c.id),
      ),
    ).toEqual([["a", "b"], ["c"]]);
  });

  it("caps a parallel group", () => {
    const calls = Array.from(
      { length: MAX_PARALLEL_READONLY_CALLS + 2 },
      (_, i) => call("read" + i, true),
    );
    const groups = groupToolCallsForExecution(calls, options);
    expect(groups.map((group) => group.length)).toEqual([
      MAX_PARALLEL_READONLY_CALLS,
      2,
    ]);
  });
});

describe("runToolCallsInOrder", () => {
  it("runs parallel-safe calls concurrently and settles results in call order", async () => {
    const gates = new Map([
      ["read1", deferred<string>()],
      ["read2", deferred<string>()],
    ]);
    const started: string[] = [];
    const settled: string[] = [];
    const run = runToolCallsInOrder(
      [call("read1", true), call("read2", true)],
      options,
      async (c) => {
        started.push(c.id);
        return gates.get(c.id)!.promise;
      },
      async (c, result) => {
        settled.push(c.id + ":" + result);
      },
    );
    await Promise.resolve();
    expect(started).toEqual(["read1", "read2"]);
    gates.get("read2")!.resolve("second");
    await Promise.resolve();
    expect(settled).toEqual([]);
    gates.get("read1")!.resolve("first");
    await expect(run).resolves.toEqual(["first", "second"]);
    expect(settled).toEqual(["read1:first", "read2:second"]);
  });

  it("does not start a side-effecting barrier or later reads until earlier group settles", async () => {
    const events: string[] = [];
    const gate = deferred<string>();
    const run = runToolCallsInOrder(
      [call("read1", true), call("write", false), call("read2", true)],
      options,
      async (c) => {
        events.push("start:" + c.id);
        if (c.id === "read1") {
          return gate.promise;
        }
        events.push("end:" + c.id);
        return c.id;
      },
      async (c) => {
        events.push("settle:" + c.id);
      },
    );
    await Promise.resolve();
    expect(events).toEqual(["start:read1"]);
    gate.resolve("read1");
    await expect(run).resolves.toEqual(["read1", "write", "read2"]);
    expect(events).toEqual([
      "start:read1",
      "settle:read1",
      "start:write",
      "end:write",
      "settle:write",
      "start:read2",
      "end:read2",
      "settle:read2",
    ]);
  });

  it("settles fulfilled calls in order, then throws the first error in call order and stops later groups", async () => {
    const settled: string[] = [];
    const started: string[] = [];
    await expect(
      runToolCallsInOrder(
        [call("read1", true), call("read2", true), call("write", false)],
        options,
        async (c) => {
          started.push(c.id);
          if (c.id === "read1") {
            throw new Error("first failure");
          }
          if (c.id === "read2") {
            return "ok";
          }
          return c.id;
        },
        async (c) => {
          settled.push(c.id);
        },
      ),
    ).rejects.toThrow("first failure");
    expect(started).toEqual(["read1", "read2"]);
    expect(settled).toEqual(["read2"]);
  });
});
