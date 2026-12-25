import assert from "node:assert/strict";
import { test } from "node:test";
import { sidebarModelLocation } from "./modelLocation.ts";

const labels = { ollama: "Ollama", groq: "Groq", openai: "OpenAI" };
const ollamaUrl = "http://localhost:11434";

test("sidebar model location: local, ssh, remote and cloud are distinct", () => {
  assert.deepEqual(
    sidebarModelLocation("ollama", undefined, ollamaUrl, labels),
    { kind: "local", where: "Local · port 11434", badge: "Local" },
  );
  assert.equal(
    sidebarModelLocation(
      "ollama",
      "http://localhost:11435",
      ollamaUrl,
      labels,
      [{ title: "ai-pc", apiBase: "http://localhost:11435", ssh: {} }],
    ).kind,
    "ssh",
  );
  // Explicit overlay origin wins over the loopback endpoint, with no
  // provider list needed; local loopback stays green.
  assert.deepEqual(
    sidebarModelLocation(
      "ollama",
      "http://127.0.0.1:38949",
      ollamaUrl,
      labels,
      [],
      "ssh",
      "GPU",
    ),
    { kind: "ssh", where: "GPU · :38949", badge: "" },
  );
  // LAN / tailnet endpoints are remote, not cloud (regression: every
  // non-Ollama remote endpoint used to be labelled Cloud).
  for (const apiBase of [
    "http://ai-pc:11434/v1",
    "http://ai-pc.tail1234.ts.net:11434/v1",
    "http://192.168.1.50:11434/v1",
    "http://100.101.102.103:8080/v1",
  ]) {
    assert.equal(
      sidebarModelLocation("openai", apiBase, ollamaUrl, labels).kind,
      "remote",
      apiBase,
    );
  }
  // Self-hosted Ollama at a public address is remote; a cloud provider
  // at its public API is cloud.
  assert.equal(
    sidebarModelLocation(
      "ollama",
      "https://models.example.com:11434",
      ollamaUrl,
      labels,
    ).kind,
    "remote",
  );
  assert.deepEqual(sidebarModelLocation("groq", undefined, ollamaUrl, labels), {
    kind: "cloud",
    where: "Cloud · Groq",
    badge: "Cloud",
  });
  assert.equal(
    sidebarModelLocation(
      "ollama",
      undefined,
      ollamaUrl,
      labels,
      [],
      "ssh",
      "ai-pc",
    ).kind,
    "ssh",
  );
  assert.equal(
    sidebarModelLocation(
      "ollama",
      undefined,
      ollamaUrl,
      labels,
      [],
      "ssh",
      "ai-pc",
    ).kind,
    "ssh",
  );
  assert.equal(
    sidebarModelLocation(
      "openai",
      "https://api.openai.com/v1",
      ollamaUrl,
      labels,
    ).kind,
    "cloud",
  );
});
