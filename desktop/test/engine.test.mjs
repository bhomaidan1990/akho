import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

import { selectChatModel, selectEmbedModel } from "./modelSelection.mjs";

const appDir = join(dirname(fileURLToPath(import.meta.url)), "..");
const ollamaUrl = process.env.OLLAMA_HOST ?? "http://localhost:11434";

async function listOllamaModels() {
  try {
    const response = await fetch(`${ollamaUrl}/api/tags`, {
      signal: AbortSignal.timeout(5000),
    });
    return (await response.json()).models.map((m) => m.name);
  } catch {
    return [];
  }
}

// Never auto-pick muse-glimmer (or any first-listed chat model): honour
// TEST_CHAT_MODEL, else prefer lfm3-vl, else the deterministic mock
// provider. A pin that matches nothing installed skips the suite with
// the reason instead of silently testing a different model. See
// modelSelection.mjs.
const models = await listOllamaModels();
const chat = selectChatModel({
  pin: process.env.TEST_CHAT_MODEL,
  models,
});
const embed = selectEmbedModel({
  pin: process.env.TEST_EMBED_MODEL,
  models,
});
const chatModel = chat.model;
const embedModel = embed.model;
const skip =
  chat.source === "pin-missing"
    ? chat.reason
    : embed.source === "pin-missing"
      ? embed.reason
      : false;
const indexSkip =
  skip ||
  (!embedModel &&
    "needs an embedding model on Ollama (or TEST_EMBED_MODEL) to index");
console.error(
  `engine test models: chat=${chatModel ?? (chat.source === "mock" ? "mock" : "none")} (${chat.source}), ` +
    `embed=${embedModel ?? "none"} (${embed.source}), ` +
    `ollama=[${models.join(", ")}]`,
);

// MCP workspace-trust prompts this suite expects and auto-answers.
const TRUSTED_SERVERS = ["echo", "echo-yaml"];

class EngineClient {
  constructor(workspace, globalDir) {
    this.pending = new Map();
    this.events = [];
    this.eventWaiters = [];
    this.trustPrompts = [];
    this.buffer = "";
    this.stderr = "";
    this.exit = undefined;
    const executable = process.env.TEST_DESKTOP_EXECUTABLE;
    const appRoot = executable
      ? join(dirname(executable), "resources", "app.asar")
      : appDir;
    this.child = spawn(
      executable ?? process.execPath,
      [join(appRoot, "out", "engine.cjs"), workspace],
      {
        env: {
          ...process.env,
          ...(executable && { ELECTRON_RUN_AS_NODE: "1" }),
          HOME: dirname(globalDir),
          USERPROFILE: dirname(globalDir),
          CONTINUE_GLOBAL_DIR: globalDir,
          CONTINUE_USER_DATA_DIR: join(globalDir, "user-data"),
        },
      },
    );
    this.child.stderr.on("data", (data) => {
      this.stderr = (this.stderr + data.toString()).slice(-16000);
    });
    this.child.stdout.on("data", (data) => this.onData(data.toString()));
    this.child.on("exit", (code, signal) => {
      this.exit = { code, signal };
      const error = new Error(
        `engine exited (code=${code} signal=${signal})\n${this.diagnostics()}`,
      );
      for (const { reject, timer } of this.pending.values()) {
        clearTimeout(timer);
        reject(error);
      }
      this.pending.clear();
      for (const waiter of this.eventWaiters.splice(0)) {
        clearTimeout(waiter.timer);
        waiter.reject(error);
      }
    });
  }

  diagnostics() {
    const lastConfig = [...this.events]
      .reverse()
      .find((m) => m.messageType === "configUpdate");
    const statuses = lastConfig?.data?.result?.config?.mcpServerStatuses ?? [];
    const counts = {};
    for (const event of this.events) {
      counts[event.messageType] = (counts[event.messageType] ?? 0) + 1;
    }
    return [
      `events seen: ${JSON.stringify(counts)}`,
      `trust prompts: ${JSON.stringify(
        this.trustPrompts.map((p) => ({
          name: p.name,
          notStartedAtArrival: p.notStartedAtArrival,
        })),
      )}`,
      `last mcpServerStatuses: ${JSON.stringify(statuses)}`,
      `engine exit: ${JSON.stringify(this.exit ?? null)}`,
      `--- engine stderr (tail) ---\n${this.stderr.slice(-4000)}`,
    ].join("\n");
  }

  onData(chunk) {
    this.buffer += chunk;
    const lines = this.buffer.split("\r\n");
    this.buffer = lines.pop();
    for (const line of lines.filter(Boolean)) {
      const message = JSON.parse(line);
      const handler = this.pending.get(message.messageId);
      if (handler) {
        handler.onMessage(message.data);
        continue;
      }
      this.events.push(message);
      this.eventWaiters = this.eventWaiters.filter((waiter) => {
        if (!waiter.predicate(message)) {
          return true;
        }
        clearTimeout(waiter.timer);
        waiter.resolve(message);
        return false;
      });
      this.maybeAnswerTrustPrompt(message);
    }
  }

  // Answer MCP workspace-trust toasts the moment they arrive. The
  // engine's IPC request behind showToast times out after 120s
  // (PendingRequests), so answering in the last test — after the slow
  // index/chat tests — replied to a dead request: trust was never
  // stored, no config reload followed, and the suite hung until the
  // outer harness killed it at 600s (2026-12-15 verification).
  // The not-started assertion is captured here, before answering:
  // at prompt time no configUpdate may list the server yet.
  maybeAnswerTrustPrompt(message) {
    if (message.messageType !== "showToast" || !Array.isArray(message.data)) {
      return;
    }
    const match =
      /This workspace defines ([^.]+)\. It has not started yet/.exec(
        message.data[1] ?? "",
      );
    if (!match || !TRUSTED_SERVERS.includes(match[1])) {
      return;
    }
    const name = match[1];
    const notStartedAtArrival = !this.events.some((m) =>
      m.data?.result?.config?.mcpServerStatuses?.some(
        (server) => server.name === name,
      ),
    );
    this.trustPrompts.push({ name, message, notStartedAtArrival });
    this.send("showToast", "Trust and start", message.messageId);
  }

  send(messageType, data, messageId = randomUUID()) {
    this.child.stdin.write(
      JSON.stringify({ messageType, data, messageId }) + "\r\n",
    );
    return messageId;
  }

  request(messageType, data, timeoutMs = 120_000) {
    if (this.exit) {
      return Promise.reject(
        new Error(
          `engine already exited before ${messageType} request\n${this.diagnostics()}`,
        ),
      );
    }
    return new Promise((resolve, reject) => {
      const chunks = [];
      const messageId = randomUUID();
      const timer = setTimeout(() => {
        this.pending.delete(messageId);
        reject(
          new Error(
            `engine request ${messageType} timed out after ${timeoutMs}ms\n${this.diagnostics()}`,
          ),
        );
      }, timeoutMs);
      timer.unref?.();
      this.pending.set(messageId, {
        reject,
        timer,
        onMessage: (response) => {
          if (response.status === "error") {
            clearTimeout(timer);
            this.pending.delete(messageId);
            reject(new Error(response.error));
            return;
          }
          chunks.push(response.content);
          if (response.done) {
            clearTimeout(timer);
            this.pending.delete(messageId);
            resolve(chunks);
          }
        },
      });
      this.send(messageType, data, messageId);
    });
  }

  waitForEvent(predicate, { timeoutMs = 60_000, label = "event" } = {}) {
    const seen = this.events.find(predicate);
    if (seen) {
      return Promise.resolve(seen);
    }
    if (this.exit) {
      return Promise.reject(
        new Error(
          `engine already exited while waiting for ${label}\n${this.diagnostics()}`,
        ),
      );
    }
    return new Promise((resolve, reject) => {
      const waiter = { predicate, resolve, reject, timer: undefined };
      waiter.timer = setTimeout(() => {
        this.eventWaiters = this.eventWaiters.filter((w) => w !== waiter);
        reject(
          new Error(
            `timed out after ${timeoutMs}ms waiting for ${label}\n${this.diagnostics()}`,
          ),
        );
      }, timeoutMs);
      waiter.timer.unref?.();
      this.eventWaiters.push(waiter);
    });
  }

  async close() {
    if (this.exit) return;
    const exited = once(this.child, "exit");
    this.child.stdin.end();
    this.child.kill();
    await exited;
  }
}

let root;
let workspace;
let globalDir;
let client;

function toolCall(name, args) {
  return {
    toolCall: {
      id: randomUUID(),
      type: "function",
      function: { name, arguments: JSON.stringify(args) },
    },
  };
}

before(async () => {
  if (skip) {
    return;
  }
  root = mkdtempSync(join(tmpdir(), "continue-engine-"));
  workspace = join(root, "workspace");
  globalDir = join(root, "global");
  mkdirSync(workspace);
  mkdirSync(globalDir);
  for (const source of ["agents", "claude"]) {
    const dir = join(root, `.${source}`, "skills", source);
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, "SKILL.md"),
      `---\nname: ${source}\ndescription: User skill\n---\nRead the guide.`,
    );
  }
  mkdirSync(join(workspace, "src"));
  writeFileSync(
    join(workspace, "calc.py"),
    "def add(a, b):\n    return a - b\n",
  );
  writeFileSync(
    join(workspace, ".mcp.json"),
    JSON.stringify({
      mcpServers: {
        echo: {
          command: process.execPath,
          args: [join(appDir, "test", "fixtures", "mcp-echo.mjs")],
        },
      },
    }),
  );
  const blockDir = join(workspace, ".continue", "mcpServers");
  mkdirSync(blockDir, { recursive: true });
  writeFileSync(
    join(blockDir, "echo-yaml.yaml"),
    [
      "name: Echo block",
      "version: 0.0.1",
      "schema: v1",
      "mcpServers:",
      "  - name: echo-yaml",
      `    command: ${JSON.stringify(process.execPath)}`,
      `    args: [${JSON.stringify(join(appDir, "test", "fixtures", "mcp-echo.mjs"))}]`,
      "",
    ].join("\n"),
  );
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: workspace });
  execFileSync(
    "git",
    [
      "-c",
      "user.name=t",
      "-c",
      "user.email=t@t",
      "commit",
      "-qam",
      "init",
      "--allow-empty",
    ],
    { cwd: workspace },
  );
  execFileSync("git", ["add", "."], { cwd: workspace });
  const chatLines = chatModel
    ? [
        "  - name: chat",
        "    provider: ollama",
        `    model: ${chatModel}`,
        ...(/^lfm3-vl\b/.test(chatModel)
          ? ["    capabilities: [image_input, tool_use]"]
          : []),
        "    roles: [chat]",
      ]
    : [
        "  - name: chat",
        "    provider: mock",
        "    model: mock",
        "    capabilities: [image_input, tool_use]",
        "    roles: [chat]",
        "    contextLength: 8192",
        "    requestOptions:",
        "      extraBodyProperties:",
        "        chatStream:",
        "          - - role: assistant",
        "              content: PONG",
      ];
  const nextEditLines = [
    "  - name: next-edit",
    "    provider: mock",
    "    model: instinct",
    "    roles: [autocomplete]",
    "    requestOptions:",
    "      extraBodyProperties:",
    "        chatStream:",
    "          - - REPEAT_LAST_MSG",
  ];
  const embedLines = embedModel
    ? [
        "  - name: embed",
        "    provider: ollama",
        `    model: ${embedModel}`,
        "    roles: [embed]",
      ]
    : [];
  writeFileSync(
    join(globalDir, "config.yaml"),
    [
      "name: engine-test",
      "version: 0.0.1",
      "schema: v1",
      "models:",
      ...chatLines,
      ...embedLines,
      ...nextEditLines,
      ...(process.env.TEST_WEB_SEARCH ? ["context:", "  - provider: web"] : []),
      "",
    ].join("\n"),
  );
  client = new EngineClient(workspace, globalDir);
});

after(async () => {
  await client?.close();
  if (root) {
    rmSync(root, { recursive: true, force: true });
  }
});

test("engine answers ping", { skip, timeout: 60_000 }, async () => {
  assert.deepEqual(await client.request("ping", "ping"), ["pong"]);
});

test(
  "engine reports the free page reader without a key",
  { skip },
  async () => {
    const free = { hasKey: false, mode: "free" };
    assert.deepEqual(await client.request("webReader/setKey", { apiKey: "" }), [
      free,
    ]);
    assert.deepEqual(await client.request("webReader/getStatus"), [free]);
  },
);

test("unavailable tools do not interrupt the engine", { skip }, async () => {
  const toolName = "code_browse";
  const [preprocessed] = await client.request("tools/preprocessArgs", {
    toolName,
    args: {},
  });
  assert.match(preprocessed.errorMessage, /code_browse.*unavailable/);
  const [result] = await client.request("tools/call", toolCall(toolName, {}));
  assert.equal(result.errorMessage, preprocessed.errorMessage);
  assert.deepEqual(result.contextItems, []);
  const [listing] = await client.request(
    "tools/call",
    toolCall("ls", { dirPath: "." }),
  );
  assert.match(
    listing.contextItems.map((item) => item.content).join("\n"),
    /calc\.py/,
  );
  assert.doesNotMatch(client.stderr, /"source":"tools\//);
});

test(
  "web preset survives restart and serves both search entry points",
  { skip: skip || !process.env.TEST_WEB_SEARCH, timeout: 60_000 },
  async () => {
    const preset = process.env.TEST_WEB_SEARCH;
    assert.equal(process.env.CONTINUE_WEB_SEARCH_PROVIDER, undefined);
    assert.equal(process.env.CONTINUE_DDGS_ENGINES, undefined);
    const globalDir = join(root, "global");
    const query = "TypeScript";
    await client.request("config/updateSharedConfig", {
      webSearchPreset: preset,
    });
    await client.close();
    client = new EngineClient(workspace, globalDir);
    const [web] = await client.request("context/getContextItems", {
      name: "web",
      fullInput: query,
      query,
      selectedCode: [],
      isInAgentMode: false,
    });
    const [tool] = await client.request(
      "tools/call",
      toolCall("search_web", { query }),
    );
    const audit = readFileSync(
      join(globalDir, "audit", "permission-audit.jsonl"),
      "utf8",
    )
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line))
      .filter((row) => row.reason === "web-search");
    const provider = preset === "exa" ? "exa" : "ddgs";
    const requests = audit.filter((row) =>
      row.argSummary.includes(`provider=${provider}`),
    );
    console.log(
      "Search audit",
      audit.map((row) => row.argSummary),
    );
    assert.equal(requests.length, 2);
    if (provider === "ddgs") {
      const engines =
        preset === "ddgs-duckduckgo"
          ? "duckduckgo"
          : "duckduckgo,brave,wikipedia";
      for (const row of requests) {
        assert.ok(row.argSummary.includes(`engines=${engines} `));
      }
    }
    let fallbacks = 0;
    for (const items of [web, tool.contextItems]) {
      const fallback = items?.some((item) =>
        item.content.includes("Used the configured Exa fallback."),
      );
      if (fallback) {
        assert.equal(process.env.CONTINUE_DDGS_FALLBACK, "exa");
        fallbacks++;
      }
      const results = (items ?? []).filter((item) =>
        /^https?:\/\//.test(item.description),
      );
      console.log(
        preset,
        results.map((item) => [item.content.split("\n")[0], item.description]),
      );
      assert.ok(results.length, tool.errorMessage || "No live results");
      for (const item of results) {
        assert.match(
          item.content,
          fallback || preset === "exa"
            ? /^Source: Exa/
            : preset === "ddgs-duckduckgo"
              ? /^Source: DDGS \(duckduckgo\)/
              : /^Source: DDGS/,
        );
      }
    }
    assert.equal(audit.length, 2 + fallbacks);
  },
);

test(
  "image reads handle denied paths, oversized results and mistaken text edits",
  { skip: skip || (chatModel && !/^lfm3-vl\b/.test(chatModel)) },
  async () => {
    const read = (filepath) =>
      client.request("tools/call", toolCall("read_image", { filepath }), 10000);
    const outsideImageDirectory = join(root, "photos");
    mkdirSync(outsideImageDirectory, { recursive: true });
    const outsideImagePath = join(outsideImageDirectory, "outside.jpeg");
    writeFileSync(outsideImagePath, Buffer.from([0xff, 0xd8, 0xff, 0xd9]));
    const denied = read(outsideImagePath);
    const prompt = await client.waitForEvent(
      (message) =>
        message.messageType === "showToast" &&
        message.data[1]?.includes("outside.jpeg"),
      { label: "external image approval", timeoutMs: 5000 },
    );
    client.send("showToast", "Deny", prompt.messageId);
    assert.match(
      (await denied)[0].errorMessage,
      /outside every registered root/,
    );
    assert.ok(
      !client.events.some(
        (message) =>
          message.messageType === "showToast" && message.data[0] === "D",
      ),
    );

    const filepath = "photo.JPEG";
    const file = join(workspace, filepath);
    const bytes = Buffer.from([0xff, 0xd8, 0xff, 0xda, 0, 2, 0xff, 0xd9]);
    writeFileSync(file, bytes);
    const [readResult] = await read(`./${filepath}`);
    assert.equal(readResult.errorMessage, undefined);
    assert.match(
      readResult.contextItems[0].imageUrl,
      /^data:image\/jpeg;base64,/,
    );
    await assert.rejects(
      client.request(
        "applyToFile",
        { streamId: "image", filepath, text: "new.jpeg" },
        5000,
      ),
      /cannot modify or rename images/,
    );
    assert.deepEqual(readFileSync(file), bytes);
    writeFileSync(file, Buffer.concat([bytes, Buffer.alloc(7 * 1024 * 1024)]));
    await assert.rejects(read(filepath), /IPC limit/);
    rmSync(file);
  },
);

test(
  "engine refreshes capabilities after an instruction change",
  { skip },
  async () => {
    const menu = async () => {
      const [items] = await client.request("context/loadSubmenuItems", {
        title: "capabilities",
      });
      return items.map((item) => item.title);
    };
    const titles = await menu();
    assert.ok(titles.includes("skill: agents"));
    assert.ok(!titles.includes("skill: claude"));
    const instruction = join(workspace, "src", "AGENTS.md");
    for (const name of ["Initial", "Updated"]) {
      writeFileSync(instruction, `---\nname: ${name}\n---\nRun the tests.`);
      await client.waitForEvent(
        (event) =>
          event.messageType === "configUpdate" &&
          event.data.result.config?.rules.some((rule) => rule.name === name),
        { label: `nested instruction ${name}`, timeoutMs: 15000 },
      );
      assert.ok((await menu()).includes(`rule: ${name}`));
    }
    rmSync(instruction);
  },
);

test(
  "engine loads config.yaml with both models",
  { skip, timeout: 120_000 },
  async () => {
    const update = await client.waitForEvent(
      (m) => m.messageType === "configUpdate",
      { label: "configUpdate" },
    );
    const config = update.data.result.config;
    assert.ok(
      config,
      `config failed: ${JSON.stringify(update.data.result.errors)}`,
    );
    assert.deepEqual(
      config.modelsByRole.chat.map((m) => m.title),
      ["chat"],
    );
    if (embedModel) {
      // The built-in Transformers.js embedder is always registered
      // alongside configured embed models.
      assert.deepEqual(
        config.modelsByRole.embed.map((m) => m.title).sort(),
        ["Transformers.js (Built-In)", "embed"].sort(),
      );
    }
  },
);

test(
  "engine indexes the workspace with sqlite, lancedb and ollama embeddings",
  { skip: indexSkip, timeout: 330_000 },
  async () => {
    const done = client.waitForEvent(
      (m) =>
        m.messageType === "indexProgress" &&
        ["done", "failed"].includes(m.data.status),
      { timeoutMs: 300_000, label: "indexProgress done/failed" },
    );
    await client.request("index/forceReIndex", undefined);
    const progress = await done;
    assert.equal(progress.data.status, "done", JSON.stringify(progress.data));

    const [retrieved] = await client.request(
      "tools/call",
      toolCall("codebase", { query: "function that adds two numbers" }),
    );
    assert.ok(
      retrieved.contextItems.some((item) =>
        item.uri?.value.endsWith("/calc.py"),
      ),
    );
    assert.match(
      retrieved.contextItems.map((c) => c.name + c.content).join("\n"),
      /calc\.py/,
    );
  },
);

test(
  "live codebase and folder search respect the indexing toggle",
  { skip, timeout: 30000 },
  async () => {
    await client.waitForEvent((event) => event.messageType === "configUpdate");
    const inside = join(workspace, "src", "live.py");
    const outside = join(workspace, "other.py");
    const folderSearch = async () => {
      const [items] = await client.request("context/getContextItems", {
        name: "folder",
        query: pathToFileURL(join(workspace, "src")).href,
        fullInput: "Where is liveMarker?",
        selectedCode: [],
        isInAgentMode: false,
      });
      return items.map((item) => item.content).join("\n");
    };
    try {
      await client.request("index/forceReIndex", undefined);
      writeFileSync(inside, "liveMarker = 'inside'\n");
      writeFileSync(outside, "liveMarker = 'outside'\n");
      const unindexed = await folderSearch();
      assert.match(unindexed, /Live keyword matches/);
      assert.match(unindexed, /inside/);
      assert.doesNotMatch(unindexed, /outside/);
      await client.request("config/updateSharedConfig", {
        disableIndexing: true,
      });
      const [result] = await client.request(
        "tools/call",
        toolCall("codebase", { query: "Where is liveMarker?" }),
      );
      const text = result.contextItems.map((item) => item.content).join("\n");
      assert.match(text, /Live keyword matches/);
      assert.match(text, /inside/);
      assert.match(text, /outside/);
      const scoped = await folderSearch();
      assert.match(scoped, /inside/);
      assert.doesNotMatch(scoped, /outside/);
      rmSync(inside);
      assert.equal(await folderSearch(), "");
    } finally {
      rmSync(inside, { force: true });
      rmSync(outside, { force: true });
    }
    const previous = new Set(client.events);
    await client.request("config/updateSharedConfig", {
      disableIndexing: false,
    });
    await client.waitForEvent(
      (event) =>
        !previous.has(event) &&
        event.messageType === "indexProgress" &&
        event.data.status === "done",
      { label: "re-index after enabling", timeoutMs: 15000 },
    );
  },
);

test(
  "engine streams a chat reply from ollama",
  { skip, timeout: 330_000 },
  async () => {
    const chunks = await client.request(
      "llm/streamChat",
      {
        title: "chat",
        completionOptions: { maxTokens: 2000 },
        messages: [
          { role: "user", content: "Reply with the single word PONG." },
        ],
      },
      chatModel ? 300_000 : 30_000,
    );
    const text = chunks
      .filter(Boolean)
      .flatMap((c) => (Array.isArray(c) ? c : [c]))
      .map((m) => (typeof m.content === "string" ? m.content : ""))
      .join("");
    assert.match(text, /PONG/i);
  },
);

test(
  "engine tools read, search and write files and run git and commands",
  { skip, timeout: 120_000 },
  async () => {
    const [read] = await client.request(
      "tools/call",
      toolCall("read_file", { filepath: "calc.py" }),
    );
    assert.match(read.contextItems[0].content, /return a - b/);

    const [grep] = await client.request(
      "tools/call",
      toolCall("grep_search", { query: "def add" }),
    );
    assert.match(
      grep.contextItems.map((c) => c.content).join("\n"),
      /calc\.py/,
    );

    for (const dir of [".git", join("node_modules", "pkg")]) {
      mkdirSync(join(workspace, dir), { recursive: true });
      writeFileSync(join(workspace, dir, "ignored.py"), "");
    }
    const [glob] = await client.request(
      "tools/call",
      toolCall("file_glob_search", { pattern: "*.py" }),
    );
    const globbed = glob.contextItems.map((c) => c.content).join("\n");
    assert.match(globbed, /calc\.py/);
    assert.doesNotMatch(globbed, /ignored\.py/);

    const media = ["figure.jpg", "manual.pdf", "debug.log", "server.pem"];
    for (const name of media) writeFileSync(join(workspace, name), "");
    try {
      const [all] = await client.request(
        "tools/call",
        toolCall("file_glob_search", { pattern: "*" }),
      );
      const listed = all.contextItems.map((c) => c.content).join("\n");
      assert.match(listed, /figure\.jpg/);
      assert.match(listed, /manual\.pdf/);
      assert.doesNotMatch(listed, /debug\.log/);
      assert.doesNotMatch(listed, /server\.pem/);
    } finally {
      for (const name of media) rmSync(join(workspace, name));
    }

    const [created] = await client.request(
      "tools/call",
      toolCall("create_new_file", {
        filepath: "fixed.py",
        contents: "def add(a, b):\n    return a + b\n",
      }),
    );
    assert.equal(created.errorMessage, undefined);
    assert.equal(
      readFileSync(join(workspace, "fixed.py"), "utf8"),
      "def add(a, b):\n    return a + b\n",
    );

    const [diff] = await client.request(
      "tools/call",
      toolCall("view_diff", {}),
    );
    assert.match(
      diff.contextItems.map((c) => c.content).join("\n"),
      /calc\.py/,
    );
    const calc = join(workspace, "calc.py");
    const original = readFileSync(calc, "utf8");
    try {
      writeFileSync(calc, original.replace("a - b", "a + b"));
      const [updated] = await client.request(
        "tools/call",
        toolCall("view_diff", {}),
      );
      assert.match(
        updated.contextItems.map((c) => c.content).join("\n"),
        /^\+    return a \+ b$/m,
      );
    } finally {
      writeFileSync(calc, original);
    }

    const [command] = await client.request(
      "tools/call",
      toolCall("run_terminal_command", {
        command: "python3 -c 'import fixed; print(fixed.add(2, 3))'",
        waitForCompletion: true,
      }),
    );
    assert.match(
      command.contextItems.map((c) => c.content).join("\n"),
      /\b5\b/,
    );
    assert.ok(existsSync(join(workspace, "fixed.py")));
  },
);

test(
  "a tool call interrupted by a killed engine stays recorded without a result",
  { skip, timeout: 60_000 },
  async (t) => {
    const crashRoot = join(root, "crash");
    const workspace = join(crashRoot, "workspace");
    const crashGlobal = join(crashRoot, "global");
    mkdirSync(workspace, { recursive: true });
    mkdirSync(crashGlobal);
    copyFileSync(
      join(globalDir, "config.yaml"),
      join(crashGlobal, "config.yaml"),
    );
    let client = new EngineClient(workspace, crashGlobal);
    t.after(() => client.close());
    const sessionId = randomUUID();
    const marker = join(workspace, "interrupted.txt");
    const file = join(crashGlobal, "tool-journal", `${sessionId}.jsonl`);
    const journal = () =>
      readFileSync(file, "utf8")
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line));
    const run = (command) => ({
      ...toolCall("run_terminal_command", { command, waitForCompletion: true }),
      sessionId,
      taskId: "task",
    });

    const finished = run("echo finished");
    await client.request("tools/call", finished);
    const interrupted = run(`echo once >> ${marker} && sleep 10`);
    const lost = client.request("tools/call", interrupted).catch(() => {});
    const deadline = Date.now() + 20_000;
    while (!existsSync(marker) && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    assert.ok(existsSync(marker));
    const exited = once(client.child, "exit");
    client.child.kill("SIGKILL");
    await exited;
    await lost;

    client = new EngineClient(workspace, crashGlobal);
    await client.request("ping", "ping");
    const entries = journal();
    assert.deepEqual(
      entries.map(({ toolCallId, taskId, endedAt }) => [
        toolCallId,
        taskId,
        endedAt !== undefined,
      ]),
      [
        [finished.toolCall.id, "task", false],
        [finished.toolCall.id, undefined, true],
        [interrupted.toolCall.id, "task", false],
      ],
    );
    assert.match(JSON.stringify(entries[1].contextItems), /finished/);
    assert.equal(readFileSync(marker, "utf8"), "once\n");

    assert.deepEqual(
      (await client.request("tools/journal", { sessionId }))[0].map(
        ({ toolCallId, effect, endedAt }) => [toolCallId, effect, !!endedAt],
      ),
      [
        [finished.toolCall.id, "side-effecting", true],
        [interrupted.toolCall.id, "side-effecting", false],
      ],
    );

    const save = (running, ...calls) =>
      client.request("history/save", {
        sessionId,
        title: "Interrupted",
        running,
        workspaceState: "recorded",
        workspaceDirectory: workspace,
        history: [
          {
            message: { role: "assistant", content: "" },
            contextItems: [],
            toolCallStates: calls.map(([{ toolCall }, status]) => ({
              toolCallId: toolCall.id,
              toolCall,
              status,
              parsedArgs: {},
            })),
          },
        ],
      });
    const isListedAsRunning = async () =>
      !!(await client.request("history/list", {}))[0].find(
        (saved) => saved.sessionId === sessionId,
      ).running;
    await save(false, [finished, "done"], [interrupted, "calling"]);
    assert.equal(await isListedAsRunning(), false);
    await save(true, [finished, "done"], [interrupted, "calling"]);
    assert.equal(await isListedAsRunning(), true);
    const [loaded] = await client.request("history/load", { id: sessionId });
    assert.equal(loaded.running, true);
    assert.equal(loaded.workspaceState, "recorded");
    assert.deepEqual(
      journal().map(({ toolCallId }) => toolCallId),
      [interrupted.toolCall.id],
    );
    await client.request("history/delete", { id: sessionId });
    assert.equal(existsSync(file), false);
  },
);

test(
  "external reads never unlock secret directories and range reads ask first",
  { skip, timeout: 60_000 },
  async () => {
    const call = (name, args) =>
      client.request("tools/call", toolCall(name, args), 10000);
    const secretDir = join(root, ".ssh");
    mkdirSync(secretDir, { recursive: true });
    const secretFile = join(secretDir, "config");
    writeFileSync(secretFile, "Host secret-host\n");
    for (const [name, args] of [
      ["ls", { dirPath: secretDir }],
      ["read_file", { filepath: secretFile }],
      ["read_file_range", { filepath: secretFile, startLine: 1, endLine: 1 }],
    ]) {
      const [result] = await call(name, args);
      assert.ok(result.errorMessage, name);
      assert.ok(!JSON.stringify(result).includes("secret-host"), name);
    }
    assert.ok(
      !client.events.some(
        (message) =>
          message.messageType === "showToast" &&
          message.data[1]?.includes(secretDir),
      ),
    );

    const linkToSecrets = join(root, "harmless-link");
    symlinkSync(secretDir, linkToSecrets);
    for (const [name, args] of [
      ["ls", { dirPath: linkToSecrets }],
      ["read_file", { filepath: join(linkToSecrets, "config") }],
    ]) {
      const [result] = await call(name, args);
      assert.ok(result.errorMessage, name);
    }
    assert.ok(
      !client.events.some(
        (message) =>
          message.messageType === "showToast" &&
          message.data[1]?.includes(linkToSecrets),
      ),
    );

    const linkedDir = join(root, "linked-target");
    mkdirSync(linkedDir);
    writeFileSync(join(linkedDir, "plain.txt"), "plain\n");
    const link = join(root, "other-link");
    symlinkSync(linkedDir, link);
    const listed = call("ls", { dirPath: link });
    const linkPrompt = await client.waitForEvent(
      (message) =>
        message.messageType === "showToast" &&
        message.data[1]?.includes(linkedDir),
      { label: "approval names the real folder", timeoutMs: 5000 },
    );
    client.send("showToast", "Allow", linkPrompt.messageId);
    assert.match(JSON.stringify(await listed), /plain\.txt/);

    const outsideFile = join(root, "notes", "outside.txt");
    mkdirSync(dirname(outsideFile), { recursive: true });
    writeFileSync(outsideFile, "one\ntwo\nthree\n");
    const ranged = call("read_file_range", {
      filepath: outsideFile,
      startLine: 1,
      endLine: 2,
    });
    const prompt = await client.waitForEvent(
      (message) =>
        message.messageType === "showToast" &&
        message.data[1]?.includes("outside.txt"),
      { label: "external range read approval", timeoutMs: 5000 },
    );
    client.send("showToast", "Deny", prompt.messageId);
    assert.match(
      (await ranged)[0].errorMessage,
      /outside every registered root/,
    );
  },
);

test(
  "engine answers IDE requests from the GUI",
  { skip, timeout: 60_000 },
  async () => {
    const [content] = await client.request("readFile", {
      filepath: pathToFileURL(join(workspace, "calc.py")).href,
    });
    assert.match(content, /def add/);
    const [info] = await client.request("getIdeInfo");
    assert.equal(info.ideType, "desktop");
    assert.equal(info.name, "Continue Desktop");
  },
);

test(
  "model tools cannot read global config or sessions",
  { skip, timeout: 60_000 },
  async () => {
    const secret = "session-private-marker";
    mkdirSync(join(globalDir, "sessions"), { recursive: true });
    const session = join(globalDir, "sessions", "private.json");
    writeFileSync(session, secret);
    for (const [name, args] of [
      ["read_file", { filepath: join(globalDir, "config.yaml") }],
      ["read_file", { filepath: session }],
      ["read_file_range", { filepath: session, startLine: 1, endLine: 1 }],
      ["ls", { dirPath: join(globalDir, "sessions") }],
    ]) {
      const [result] = await client.request(
        "tools/call",
        toolCall(name, args),
        10000,
      );
      assert.ok(result.errorMessage, name);
      assert.ok(!JSON.stringify(result).includes(secret), name);
    }
    const parentClient = new EngineClient(root, globalDir);
    try {
      await assert.rejects(
        parentClient.request("getSearchResults", {
          query: secret,
          directoryUri: globalDir,
        }),
        /inside the workspace/,
      );
    } finally {
      await parentClient.close();
    }
    rmSync(session);
  },
);

test(
  "engine applies, accepts and rejects edits",
  { skip, timeout: 120_000 },
  async () => {
    const file = join(workspace, "calc.py");
    const original = readFileSync(file, "utf8");
    const fixed = original.replace("a - b", "a + b");
    const states = (streamId, status) =>
      client.waitForEvent(
        (m) =>
          m.messageType === "updateApplyState" &&
          m.data.streamId === streamId &&
          m.data.status === status,
        { label: `updateApplyState ${streamId}/${status}` },
      );

    await client.request("applyToFile", {
      streamId: "accept",
      filepath: "calc.py",
      text: fixed,
      isSearchAndReplace: true,
    });
    const done = await states("accept", "done");
    assert.equal(done.data.fileContent, fixed);
    assert.equal(readFileSync(file, "utf8"), original);
    await client.request("acceptDiff", { streamId: "accept" });
    await states("accept", "closed");
    assert.equal(readFileSync(file, "utf8"), fixed);

    const twoChanges = `# top\n${fixed}# bottom\n`;
    await client.request("applyToFile", {
      streamId: "partial",
      filepath: "calc.py",
      text: twoChanges,
      isSearchAndReplace: true,
    });
    const { txId } = (await states("partial", "done")).data;
    const reviewed = client.waitForEvent(
      (m) => m.messageType === "updateApplyState" && m.data.partial === true,
      { label: "updateApplyState partial" },
    );
    const kept = `# top\n${fixed}`;
    await client.request("editTx/review", { txId, content: kept });
    assert.equal((await reviewed).data.fileContent, kept);
    assert.equal(readFileSync(file, "utf8"), fixed);
    await client.request("acceptDiff", { txId });
    assert.equal((await states("partial", "closed")).data.partial, true);
    assert.equal(readFileSync(file, "utf8"), kept);
    writeFileSync(file, fixed);

    await client.request("applyToFile", {
      streamId: "reject",
      filepath: "calc.py",
      text: "broken\n",
      isSearchAndReplace: true,
    });
    await states("reject", "done");
    await client.request("rejectDiff", { streamId: "reject" });
    await states("reject", "closed");
    assert.equal(readFileSync(file, "utf8"), fixed);
  },
);

test(
  "an edit of selected lines waits for review and keeps the rest of the file",
  { skip: skip || (chatModel && "needs the mock model"), timeout: 60000 },
  async () => {
    const file = join(workspace, "edit.txt");
    const original = "one\r\ntwo\r\nthree\r\n";
    writeFileSync(file, original);
    const edit = (contents) =>
      client.request("edit/sendPrompt", {
        prompt: "Rename it",
        sessionId: "edit-session",
        range: {
          filepath: pathToFileURL(file).href,
          range: {
            start: { line: 1, character: 0 },
            end: { line: 1, character: 3 },
          },
          contents,
        },
      });
    await assert.rejects(edit("stale"), /file changed since you selected/);
    await edit("two");
    const done = await client.waitForEvent(
      (m) =>
        m.messageType === "updateApplyState" &&
        m.data.streamId === "edit-mode" &&
        m.data.status === "done",
      { label: "edit-mode done" },
    );
    const expected = "one\r\nTest Completion\r\nthree\r\n";
    assert.equal(done.data.fileContent, expected);
    assert.equal(done.data.sessionId, "edit-session");
    assert.equal(readFileSync(file, "utf8"), original);
    await client.request("acceptDiff", { txId: done.data.txId });
    assert.equal(readFileSync(file, "utf8"), expected);
    rmSync(file);
  },
);

test(
  "a next edit model sees the recent edit and suggests replacing the lines around the cursor",
  { skip, timeout: 60000 },
  async () => {
    const complete = (name) =>
      client.request("autocomplete/complete", {
        isUntitledFile: false,
        completionId: name,
        filepath: pathToFileURL(join(workspace, name)).href,
        pos: { line: 0, character: 4 },
        recentlyVisitedRanges: [],
        recentlyEditedRanges: [],
        manuallyPassFileContents: "size = 1\nprint(count)\n",
      });
    const edit = {
      filepath: pathToFileURL(join(workspace, "next.py")).href,
      range: {
        start: { line: 0, character: 0 },
        end: { line: 0, character: 5 },
      },
      fileContentsBefore: "count = 1\nprint(count)\n",
      fileContents: "size = 1\nprint(count)\n",
      editText: "size",
      beforeCursorPos: { line: 0, character: 0 },
      afterCursorPos: { line: 0, character: 4 },
      workspaceDir: pathToFileURL(workspace).href,
    };
    await client.request("files/smallEdit", { actions: [edit] });
    const [[suggestion]] = await complete("next.py");
    assert.deepEqual(suggestion.replaces, {
      startLine: 0,
      text: "size = 1\nprint(count)\n",
    });
    assert.match(suggestion.text, /-count = 1\n\+size = 1/);
    assert.deepEqual(await complete(".env"), [[]]);
  },
);

test(
  "engine asks before connecting MCP servers from workspace files",
  { skip, timeout: 180_000 },
  async () => {
    // Prompts were auto-answered on arrival (see maybeAnswerTrustPrompt);
    // wait for any still outstanding, then assert on the recorded ones.
    for (const name of TRUSTED_SERVERS) {
      await client.waitForEvent(
        (m) =>
          m.messageType === "showToast" &&
          Array.isArray(m.data) &&
          m.data[1]?.includes(`defines ${name}.`),
        { label: `MCP trust prompt for "${name}"` },
      );
    }
    for (const name of TRUSTED_SERVERS) {
      const prompts = client.trustPrompts.filter((p) => p.name === name);
      assert.equal(
        prompts.length,
        1,
        `expected exactly one trust prompt for "${name}"\n${client.diagnostics()}`,
      );
      const [prompt] = prompts;
      assert.deepEqual(prompt.message.data.slice(2, 4), [
        "Not now",
        "Trust and start",
      ]);
      assert.ok(
        prompt.message.data[4]?.detail?.includes(
          "Local command (arguments hidden)",
        ),
      );
      assert.ok(!prompt.message.data[4]?.detail?.includes("mcp-echo.mjs"));
      assert.ok(
        prompt.message.data[4]?.notice?.dedupeKey?.startsWith(
          `mcp-trust:${name}`,
        ),
      );
      assert.ok(
        prompt.notStartedAtArrival,
        `"${name}" was already listed in mcpServerStatuses before its ` +
          `trust prompt was answered\n${client.diagnostics()}`,
      );
    }
    const update = await client.waitForEvent(
      (m) =>
        TRUSTED_SERVERS.every((name) =>
          m.data?.result?.config?.mcpServerStatuses?.some(
            (server) => server.name === name && server.status === "connected",
          ),
        ),
      {
        timeoutMs: 120_000,
        label: "configUpdate with echo and echo-yaml connected",
      },
    );
    for (const name of TRUSTED_SERVERS) {
      const server = update.data.result.config.mcpServerStatuses.find(
        (s) => s.name === name,
      );
      assert.deepEqual(
        server.tools.map((tool) => tool.name),
        ["echo"],
      );
    }
    const [discovery] = await client.request(
      "tools/call",
      toolCall("search_mcp_tools", { query: "echo" }),
    );
    const { tools } = JSON.parse(discovery.contextItems[0].content);
    for (const name of TRUSTED_SERVERS) {
      const match = tools.find((tool) => tool.server_name === name);
      assert.equal(match?.tool_name, "echo");
      const text = randomUUID();
      const [result] = await client.request(
        "tools/call",
        toolCall("call_mcp_tool", {
          server_id: match.server_id,
          tool_name: match.tool_name,
          arguments: { text },
        }),
      );
      assert.equal(result.errorMessage, undefined);
      assert.equal(result.contextItems[0].content, `echo: ${text}`);
    }
  },
);
