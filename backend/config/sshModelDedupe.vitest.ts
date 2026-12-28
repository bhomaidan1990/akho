import { describe, expect, it } from "vitest";

import { dedupeSshDuplicates, markTunnelModels } from "./sshModelDedupe";

const model = (over: Record<string, unknown>) =>
  ({
    providerName: "ollama",
    model: "bonsai-2:latest",
    apiBase: "http://localhost:11435",
    roles: ["chat"],
    capabilities: {},
    ...over,
  }) as never;

describe("dedupeSshDuplicates", () => {
  it("drops the config copy of an SSH model on the same endpoint", () => {
    const ssh = model({
      title: "bonsai-2:latest (SSH: ai-pc)",
      apiBase: "http://127.0.0.1:11435",
      origin: "ssh",
      originName: "ai-pc",
      roles: [],
    });
    const local = model({
      title: "Bonsai 2 (ai-pc)",
      contextLength: 32768,
      knownContextLength: 32768,
      capabilities: { tools: true },
    });
    const other = model({ model: "lfm3-vl:latest", title: "LFM3 VL (ai-pc)" });
    const result = dedupeSshDuplicates([local, ssh, other] as never[]);
    expect(result).toHaveLength(2);
    expect((result[0] as { origin?: string }).origin).toBe("ssh");
    expect((result[0] as { roles?: string[] }).roles).toContain("chat");
    expect((result[0] as { _contextLength?: number })._contextLength).toBe(
      32768,
    );
  });

  it("drops manual-tunnel copy when tunnel port differs", () => {
    const ssh = model({
      title: "bonsai-2:latest (SSH: ai-pc)",
      apiBase: "http://127.0.0.1:34161",
      origin: "ssh",
      originName: "ai-pc",
    });
    const local = model({ title: "Bonsai 2 (ai-pc)" });
    const result = dedupeSshDuplicates([local, ssh] as never[]);
    expect(result).toHaveLength(1);
    expect((result[0] as { origin?: string }).origin).toBe("ssh");
  });

  it("marks manual tunnel entries as ssh with clean name", () => {
    const local = model({ title: "Bonsai 2 (ai-pc)" });
    const [marked] = markTunnelModels([local] as never[]) as unknown as {
      origin?: string;
      originName?: string;
      title?: string;
    }[];
    expect(marked.origin).toBe("ssh");
    expect(marked.originName).toBe("ai-pc");
    expect(marked.title).toBe("Bonsai 2");
  });

  it("keeps local and tunnel config models with no managed SSH overlay", () => {
    const local = model({
      title: "Local One",
      model: "local-one:latest",
      apiBase: undefined,
    });
    const tunnel = model({ title: "Tunnel One", model: "remote-one:latest" });
    const result = markTunnelModels(
      dedupeSshDuplicates([local, tunnel] as never[]),
    ) as unknown as { title?: string; origin?: string }[];
    expect(result).toHaveLength(2);
    expect(result[0].origin).toBeUndefined();
    expect(result[1].origin).toBe("ssh");
  });

  it("keeps genuinely local models", () => {
    const local = model({ apiBase: "http://localhost:11434" });
    expect(dedupeSshDuplicates([local] as never[])).toHaveLength(1);
  });
});

describe("duplicate model name across local and SSH", () => {
  it("keeps both, contexts isolated, no cross-contamination either direction", () => {
    const local = model({
      model: "same:latest",
      title: "same:latest",
      apiBase: "http://localhost:11434",
      knownContextLength: 4096,
      completionOptions: { maxTokens: 1024 },
    });
    const ssh = model({
      model: "same:latest",
      title: "same:latest",
      apiBase: "http://127.0.0.1:36489",
      origin: "ssh",
      originName: "Manha",
      knownContextLength: 131072,
      completionOptions: { maxTokens: 4096 },
    });
    const result = dedupeSshDuplicates([local, ssh] as never[]) as unknown as {
      origin?: string;
      knownContextLength?: number;
      completionOptions?: { maxTokens?: number };
    }[];
    expect(result).toHaveLength(2);
    expect(result[0].knownContextLength).toBe(4096);
    expect(result[0].completionOptions?.maxTokens).toBe(1024);
    expect(result[1].origin).toBe("ssh");
    expect(result[1].knownContextLength).toBe(131072);
    expect(result[1].completionOptions?.maxTokens).toBe(4096);
  });
});
