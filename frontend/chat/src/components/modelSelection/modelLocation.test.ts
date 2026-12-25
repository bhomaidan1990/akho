import { describe, expect, it } from "vitest";
import { classifyModelLocation } from "./modelLocation";

describe("classifyModelLocation", () => {
  it("distinguishes SSH Ollama from a local server on a forwarded port", () => {
    expect(
      classifyModelLocation(
        "ollama",
        "http://127.0.0.1:11435",
        "qwen (SSH: GPU)",
      ),
    ).toMatchObject({ kind: "ssh", badgeLabel: "GPU" });
    // Explicit origin marker from the desktop SSH overlay, even when
    // the title carries no SSH suffix.
    expect(
      classifyModelLocation(
        "ollama",
        "http://127.0.0.1:38949",
        "qwen",
        "ssh",
        "GPU",
      ),
    ).toMatchObject({ kind: "ssh", badgeLabel: "GPU" });
    // Unknown origin values never claim SSH.
    expect(
      classifyModelLocation("ollama", "http://127.0.0.1:11434", "qwen", "cloud")
        .kind,
    ).toBe("local");
  });

  describe("local", () => {
    it.each([
      ["ollama", "http://localhost:11434"],
      ["ollama", "http://127.0.0.1:11434"],
      ["ollama", "http://127.0.0.2:11434"],
      ["ollama", "http://[::1]:11434"],
      ["ollama", undefined],
      ["lmstudio", "http://localhost:1234/v1"],
      ["lm-studio", "http://localhost:1234/v1"],
      ["llama.cpp", "http://localhost:8080/v1"],
      ["lemonade", "http://localhost:8000/api/v1/"],
    ])("%s at %s is local", (provider, apiBase) => {
      const location = classifyModelLocation(provider, apiBase);
      expect(location.kind).toBe("local");
      expect(location.isTunnelCandidate).toBe(false);
      expect(location.badgeLabel).toMatch(/^Local·/);
    });

    it("labels provider names in the badge", () => {
      expect(classifyModelLocation("ollama").badgeLabel).toBe("Local·Ollama");
      expect(
        classifyModelLocation("lmstudio", "http://localhost:1234/v1")
          .badgeLabel,
      ).toBe("Local·LM Studio");
    });

    it("badges a non-default loopback port Local, tooltip notes tunnel ambiguity", () => {
      // A custom local port is at least as likely as an SSH tunnel, so
      // the badge must not claim "Local/tunnel" for a legit local server.
      const location = classifyModelLocation(
        "ollama",
        "http://localhost:11435",
      );
      expect(location.kind).toBe("local");
      expect(location.isTunnelCandidate).toBe(true);
      expect(location.badgeLabel).toBe("Local·Ollama");
      expect(location.tooltip).toContain("SSH tunnel");
    });

    it("flags an OpenAI-compatible loopback endpoint as a tunnel candidate", () => {
      // e.g. Ollama on another machine forwarded over SSH to localhost.
      const location = classifyModelLocation(
        "openai",
        "http://localhost:11434/v1",
      );
      expect(location.kind).toBe("local");
      expect(location.isTunnelCandidate).toBe(true);
      expect(location.badgeLabel).toBe("Local·OpenAI");
      expect(location.tooltip).toContain("SSH tunnel");
    });
  });

  describe("cloud", () => {
    it.each([
      ["gemini", undefined, "Cloud·Gemini"],
      ["google", undefined, "Cloud·Gemini"],
      ["groq", undefined, "Cloud·Groq"],
      ["mistral", undefined, "Cloud·Mistral"],
      ["openai", undefined, "Cloud·OpenAI"],
      ["openrouter", undefined, "Cloud·OpenRouter"],
      ["anthropic", undefined, "Cloud·Anthropic"],
      ["openai", "https://api.openai.com/v1", "Cloud·OpenAI"],
      [
        "gemini",
        "https://generativelanguage.googleapis.com/v1beta",
        "Cloud·Gemini",
      ],
    ])("%s at %s is %s", (provider, apiBase, badgeLabel) => {
      const location = classifyModelLocation(provider, apiBase);
      expect(location.kind).toBe("cloud");
      expect(location.badgeLabel).toBe(badgeLabel);
    });

    it("does not assume an arbitrary public https endpoint is a cloud API", () => {
      const location = classifyModelLocation(
        "custom",
        "https://api.example.com/v1",
      );
      expect(location.kind).toBe("remote");
      expect(location.badgeLabel).toBe("Remote·api.example.com");
    });

    it("classifies a public https self-hosted Ollama endpoint as remote", () => {
      const location = classifyModelLocation(
        "ollama",
        "https://models.example.com:11434",
      );
      expect(location.kind).toBe("remote");
      expect(location.badgeLabel).toBe("Remote·models.example.com");
    });

    it("derives provider metadata from the AddNewModel registry", () => {
      // Registered with RequiresApiKey/Local tags + default apiBase;
      // none of these need a hardcoded entry in modelLocation.ts.
      expect(classifyModelLocation("cometapi").badgeLabel).toBe(
        "Cloud·CometAPI",
      );
      expect(classifyModelLocation("zAI").badgeLabel).toBe("Cloud·Z.ai");
      expect(classifyModelLocation("xAI").badgeLabel).toBe("Cloud·xAI");
      expect(classifyModelLocation("clawrouter").kind).toBe("local");
      // Registry default apiBase host identifies the cloud service.
      expect(
        classifyModelLocation(
          "openai",
          "https://inference-api.nousresearch.com/v1",
        ).badgeLabel,
      ).toBe("Cloud·Nous Research");
      expect(
        classifyModelLocation("custom", "https://api.asksage.ai/server/")
          .badgeLabel,
      ).toBe("Cloud·Ask Sage");
    });

    it("falls back for backend providers with no registry entry", () => {
      expect(classifyModelLocation("bedrock").badgeLabel).toBe("Cloud·Bedrock");
      expect(classifyModelLocation("vllm").badgeLabel).toBe("Local·vLLM");
      expect(
        classifyModelLocation("vllm", "http://localhost:8001/v1")
          .isTunnelCandidate,
      ).toBe(true);
    });

    it("labels an OpenAI-compatible config by the cloud host it uses", () => {
      const location = classifyModelLocation(
        "openai",
        "https://api.groq.com/openai/v1",
      );
      expect(location.kind).toBe("cloud");
      expect(location.badgeLabel).toBe("Cloud·Groq");
    });
  });

  describe("remote", () => {
    it.each([
      ["ollama", "http://ai-pc:11434", "Remote·ai-pc"],
      [
        "ollama",
        "http://ai-pc.tail1234.ts.net:11434",
        "Remote·ai-pc.tail1234.ts.net",
      ],
      ["ollama", "http://192.168.1.50:11434", "Remote·192.168.1.50"],
      ["openai", "http://10.0.0.5:11434/v1", "Remote·10.0.0.5"],
      ["custom", "http://100.101.102.103:8080/v1", "Remote·100.101.102.103"],
      ["ollama", "http://alienware.local:11434", "Remote·alienware.local"],
      ["ollama", "ai-pc:11434", "Remote·ai-pc"],
    ])("%s at %s is %s", (provider, apiBase, badgeLabel) => {
      const location = classifyModelLocation(provider, apiBase);
      expect(location.kind).toBe("remote");
      expect(location.badgeLabel).toBe(badgeLabel);
      expect(location.tooltip).toContain("Remote/SSH-tunnel");
    });

    it("treats a public plain-http self-hosted endpoint as remote", () => {
      const location = classifyModelLocation(
        "ollama",
        "http://203.0.113.5:11434",
      );
      expect(location.kind).toBe("remote");
      expect(location.badgeLabel).toBe("Remote·203.0.113.5");
    });

    it("endpoint wins over a cloud provider name", () => {
      const location = classifyModelLocation("openai", "http://ai-pc:11434/v1");
      expect(location.kind).toBe("remote");
    });
  });

  describe("unknown / malformed", () => {
    it("is unknown with no provider and no apiBase", () => {
      const location = classifyModelLocation(undefined, undefined);
      expect(location.kind).toBe("unknown");
    });

    it("falls back to the provider when apiBase is unparseable", () => {
      const location = classifyModelLocation("ollama", "not a url");
      expect(location.kind).toBe("local");
      expect(location.tooltip).toContain("could not be parsed");
    });

    it("explicit ssh origin wins without loopback apiBase", () => {
      expect(
        classifyModelLocation("ollama", undefined, "m", "ssh", "ai-pc").kind,
      ).toBe("ssh");
      expect(
        classifyModelLocation(
          "ollama",
          "http://ai-pc:11434",
          "m",
          "ssh",
          "ai-pc",
        ).kind,
      ).toBe("ssh");
      expect(
        classifyModelLocation("ollama", "http://127.0.0.1:11434", "m").kind,
      ).toBe("local");
    });

    it("raw IP origin name falls back to SSH badge", () => {
      const location = classifyModelLocation(
        "ollama",
        "http://127.0.0.1:41755",
        "mistral-5-nano:latest",
        "ssh",
        "100.64.0.1",
      );
      expect(location.badgeLabel).toBe("SSH");
      expect(location.tooltip).not.toContain("100.64.0.1");
    });

    it("never echoes credentials or query strings from the apiBase", () => {
      const location = classifyModelLocation(
        "openai",
        "https://user:secret@api.example.com/v1?key=secret",
      );
      expect(location.badgeLabel).not.toContain("secret");
      expect(location.tooltip).not.toContain("secret");
      expect(location.host).toBe("api.example.com");
    });
  });
});
