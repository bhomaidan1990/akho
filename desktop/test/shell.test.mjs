import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

import { connect, openCdp, waitFor } from "./cdp.mjs";
import { selectChatModel } from "./modelSelection.mjs";

const appDir = join(dirname(fileURLToPath(import.meta.url)), "..");
const ollamaUrl = process.env.OLLAMA_HOST ?? "http://localhost:11434";
const screenshotTest = process.env.TEST_SCREENSHOT === "1";
if (screenshotTest) {
  assert.ok(
    !process.env.DISPLAY && process.platform === "linux",
    "requires isolated Xvfb",
  );
  assert.equal(ollamaUrl, "http://localhost:11434");
}
const port = 9400 + Math.floor(Math.random() * 500);

// Default: deterministic fake provider (core MockLLM, provider "mock"), so the
// shell suite needs no Ollama, no model download and no idle-model warm-up.
// Opt in to a real model with TEST_OLLAMA=1 or by pinning TEST_CHAT_MODEL.
// Selection never auto-picks muse-glimmer (or any first-listed model):
// pin wins, else lfm3-vl, else no Ollama chat model. See
// modelSelection.mjs.
const useOllama =
  process.env.TEST_OLLAMA === "1" || Boolean(process.env.TEST_CHAT_MODEL);
const FAKE_REPLY = "BANANA";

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

function hasCommand(command) {
  try {
    execFileSync("which", [command], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

const chatSelection = useOllama
  ? selectChatModel({
      pin: process.env.TEST_CHAT_MODEL,
      models: await listOllamaModels(),
    })
  : { model: undefined, source: "mock" };
const chatModel = chatSelection.model;
console.error(
  `shell test chat model: ${chatModel ?? (chatSelection.source === "mock" ? "mock" : "none")} (${chatSelection.source})`,
);
const headless = !process.env.DISPLAY;
if (screenshotTest && useOllama) assert.equal(chatModel, "lfm3-vl:latest");
const skip =
  chatSelection.source === "pin-missing"
    ? chatSelection.reason
    : useOllama && !chatModel
      ? "TEST_OLLAMA=1 needs lfm3-vl on Ollama or a TEST_CHAT_MODEL pin " +
        "(never auto-picks muse-glimmer or another first-listed model)"
      : headless && !hasCommand("xvfb-run")
        ? "needs a display or xvfb-run"
        : false;

let root;
let shell;
let shellOutput = "";
let cdp;
let workbench;
let workspace;
let relaunch;

function diagnostics(bodyText) {
  const tail = shellOutput.slice(-4000);
  return tail
    ? `${bodyText}\n--- shell stdout/stderr (tail) ---\n${tail}`
    : bodyText;
}

before(async () => {
  if (skip) {
    return;
  }
  root = mkdtempSync(join(tmpdir(), "continue-shell-"));
  workspace = join(root, "workspace");
  const globalDir = join(root, "global");
  mkdirSync(workspace);
  mkdirSync(globalDir);
  const second = join(root, "second");
  mkdirSync(second);
  mkdirSync(join(root, "user-data"));
  writeFileSync(
    join(root, "user-data", "settings.json"),
    JSON.stringify({ recent: [second] }),
  );
  writeFileSync(
    join(workspace, "calc.py"),
    "def add(a, b):\n    return a - b\n",
  );
  const modelLines = useOllama
    ? [
        "  - name: chat",
        "    provider: ollama",
        `    model: ${chatModel}`,
        "    roles: [chat, apply]",
      ]
    : [
        "  - name: chat",
        "    provider: mock",
        "    model: mock",
        "    roles: [chat, apply, autocomplete]",
        "    contextLength: 16384",
        "    requestOptions:",
        "      extraBodyProperties:",
        "        chatStream:",
        "          - - role: assistant",
        `              content: ${FAKE_REPLY}`,
      ];
  if (screenshotTest) {
    if (useOllama) {
      modelLines.push(
        "    apiBase: http://localhost:11434/",
        "    defaultCompletionOptions: {maxTokens: 128, temperature: 0}",
      );
    } else {
      modelLines.push(
        "          - - role: assistant",
        '              content: ""',
        "              toolCalls:",
        "                - id: repeat",
        "                  type: function",
        '                  function: {name: take_screenshot, arguments: "{}"}',
        "          - []",
        "          - - role: assistant",
        "              content: Captured",
      );
    }
    modelLines.push("    capabilities: [image_input, tool_use]");
  }
  writeFileSync(
    join(globalDir, "config.yaml"),
    [
      "name: shell-test",
      "version: 0.0.1",
      "schema: v1",
      "models:",
      ...modelLines,
      "  - name: next-edit",
      "    provider: mock",
      "    model: instinct",
      '    capabilities: [next_edit, "next_edit_template:instinct"]',
      "    roles: [autocomplete]",
      "    requestOptions:",
      "      extraBodyProperties:",
      "        chatStream:",
      "          - - role: assistant",
      '              content: "size = 1\\nprint(size)\\n"',
      "",
    ].join("\n"),
  );
  const launcher = process.env.DESKTOP_EXECUTABLE
    ? [process.env.DESKTOP_EXECUTABLE]
    : [
        join(appDir, "node_modules", ".bin", "electron"),
        join(appDir, "out", "main.cjs"),
      ];
  const electronArgs = [
    ...launcher,
    ...(screenshotTest ? ["--ozone-platform=x11"] : []),
    "--no-sandbox",
    `--remote-debugging-port=${port}`,
    `--user-data-dir=${join(root, "user-data")}`,
    workspace,
  ];
  const [command, ...args] = headless
    ? ["xvfb-run", "-a", ...electronArgs]
    : electronArgs;
  relaunch = (folder) =>
    spawn(
      command,
      [
        ...args.filter(
          (arg) => arg !== workspace && !arg.startsWith("--remote-debugging"),
        ),
        folder,
      ],
      {
        env: { ...process.env, CONTINUE_GLOBAL_DIR: globalDir },
        stdio: "ignore",
      },
    );
  shell = spawn(command, args, {
    env: {
      ...process.env,
      CONTINUE_GLOBAL_DIR: globalDir,
      ...(!useOllama || screenshotTest ? { HOME: root } : {}),
      ...(screenshotTest
        ? {
            WAYLAND_DISPLAY: "",
            XDG_SESSION_TYPE: "x11",
            DBUS_SESSION_BUS_ADDRESS: `unix:path=${root}/bus`,
          }
        : {}),
    },
    stdio: ["ignore", "pipe", "pipe"],
    detached: true,
  });
  for (const stream of [shell.stdout, shell.stderr]) {
    stream.on("data", (data) => {
      shellOutput = (shellOutput + data.toString()).slice(-16000);
    });
    // Diagnostics only; never keep the test process alive for the shell.
    stream.unref?.();
  }
  cdp = await openCdp(await connect(port, "gui/index.html", diagnostics));
  workbench = await openCdp(
    await connect(port, "workbench/index.html", diagnostics),
  );
});

after(() => {
  cdp?.close();
  workbench?.close();
  if (shell) {
    try {
      process.kill(-shell.pid);
    } catch {
      // Already exited.
    }
  }
  if (root) {
    // Electron may still be flushing user-data after SIGKILL to the
    // process group; retry instead of failing the suite on cleanup.
    rmSync(root, {
      recursive: true,
      force: true,
      maxRetries: 20,
      retryDelay: 250,
    });
  }
});

test("shell loads the GUI with the configured model", { skip }, async () => {
  const loaded = await waitFor(
    async () =>
      (await cdp.evaluate(`!!document.querySelector(".ProseMirror")`)) &&
      (await cdp.evaluate(`document.body.innerText.includes("chat")`)),
    30000,
  );
  assert.ok(loaded, diagnostics(await cdp.evaluate("document.body.innerText")));
});

test(
  "isolated screenshot approval, inline preview and reload",
  { skip: skip || !screenshotTest, timeout: 90000 },
  async (t) => {
    const check = async (expression, timeout = 10000) => {
      if (!(await waitFor(() => cdp.evaluate(expression), timeout))) {
        assert.fail(
          `${expression}\n${diagnostics((await cdp.evaluate("document.body.innerText")).slice(-1200))}`,
        );
      }
    };
    await check(
      `!!document.querySelector(".ProseMirror") && document.body.textContent.includes("Last Session")`,
      20000,
    );
    const sessions = join(root, "global", "sessions");
    mkdirSync(sessions, { recursive: true });
    const previews = `[...document.querySelectorAll(".tool-call-card img")]`;
    t.after(async () => {
      await workbench.evaluate(`document.getElementById("test-marker")?.remove();
        desktop.sendToChat("newSession", {})`);
      await check(`!document.querySelector('[data-testid="user-bubble"], .tool-call-card') &&
        document.querySelector(".ProseMirror")?.textContent.trim() === ""`);
    });
    const prompt =
      "What large word is displayed on the left of this screenshot? Reply with that word only.";
    const open = async (id) => {
      const toolCall = {
        id,
        type: "function",
        function: { name: "take_screenshot", arguments: "{}" },
      };
      const pending = {
        toolCall,
        toolCallId: id,
        status: "generated",
        parsedArgs: {},
      };
      writeFileSync(
        join(sessions, `${id}.json`),
        JSON.stringify({
          sessionId: id,
          title: id,
          workspaceDirectory: workspace,
          history: [
            {
              message: { role: "user", id: "question", content: prompt },
              contextItems: [],
            },
            {
              message: {
                role: "assistant",
                id: "capture",
                content: "",
                toolCalls: [toolCall],
              },
              contextItems: [],
              toolCallStates: [pending],
            },
          ],
        }),
      );
      await workbench.evaluate(
        `desktop.sendToChat("focusContinueSessionId", {sessionId: "${id}"})`,
      );
      await check(
        `!!document.querySelector('[data-testid="tool-approval-${id}"]')`,
      );
    };
    await cdp.evaluate(`window.toolResults = [];
      window.addEventListener("message", ({data: {messageType, messageId, data}}) => {
        if (messageType === "tools/call") window.toolResults.push(data.content?.contextItems.map(item => item.imageUrl));
        if (messageType === "llm/compileChat") window.compiled = data.content?.compiledChatMessages;
        if (messageId === "oversized") window.oversized = data;
      })`);
    await workbench.evaluate(`(() => {
      const marker = document.createElement("div");
      marker.id = "test-marker";
      marker.style.cssText = "position:fixed;inset:0;z-index:99999;background:yellow;color:black;font:bold 12vw sans-serif;display:flex;align-items:center;padding-left:3vw";
      marker.textContent = "TIGER";
      document.body.append(marker);
    })()`);
    await open("deny");
    await cdp.evaluate(
      `document.querySelector('[data-testid="reject-tool-call-button-deny"]').click()`,
    );
    await check(
      `document.body.innerText.includes("Canceled:") && !${previews}.length && !window.toolResults.length`,
    );
    await open("allow");
    await cdp.evaluate(
      `document.querySelector('[data-testid="accept-tool-call-button-allow"]').click()`,
    );
    if (!useOllama) {
      const repeat = `document.querySelector('[data-testid="accept-tool-call-button-repeat"]')`;
      await check(`!!${repeat} || window.toolResults.length === 2`);
      await cdp.evaluate(`${repeat}?.click()`);
    }
    await check(
      useOllama
        ? `/TIGER/i.test(document.body.innerText)`
        : `document.body.innerText.includes("Captured")`,
      45000,
    );
    const captures = await cdp.evaluate("window.toolResults");
    assert.equal(captures.length, useOllama ? 1 : 2);
    const images = captures.flat();
    assert.equal(images.length, captures.length);
    assert.equal(new Set(images).size, images.length);
    for (const image of images)
      assert.match(image, /^data:image\/jpeg;base64,/);
    const assertOrdered = (actual, location) => {
      assert.equal(actual.length, images.length, location);
      assert.ok(
        images.every((src, i) => src === actual[i]),
        location,
      );
    };
    assertOrdered(
      await cdp.evaluate(`window.compiled.flatMap(m => Array.isArray(m.content) ?
        m.content.filter(p => p.type === "imageUrl").map(p => p.imageUrl.url) : [])`),
      "compiled image order",
    );
    const visible = `(img => {
      if (!img?.naturalWidth || !img.checkVisibility({opacityProperty: true, visibilityProperty: true})) return false;
      const {x, y, width, height} = img.getBoundingClientRect();
      return width > 100 && height > 50 && document.elementFromPoint(x + width / 2, y + height / 2) === img;
    })`;
    const latestVisible = `${visible}(${previews}.at(-1))`;
    const checkPreviews = async () => {
      await check(
        `!window.beforeReload && ${previews}.length === ${images.length} && ${latestVisible}`,
        15000,
      );
      assertOrdered(
        await cdp.evaluate(`${previews}.map(img => img.src)`),
        "preview order",
      );
      await check(`${previews}.every(img => {
        img.scrollIntoView({block: "center", behavior: "instant"});
        if (!${visible}(img)) return false;
        const ctx = document.createElement("canvas").getContext("2d");
        ctx.drawImage(img, 0, 0, 100, 100);
        const [r, g, b] = ctx.getImageData(25, 30, 1, 1).data;
        return r > 240 && g > 240 && b < 20;
      })`);
    };
    await checkPreviews();
    const toggle = `[...document.querySelectorAll('[data-testid="context-items-peek"]')].at(-1).click()`;
    await cdp.evaluate(toggle);
    await check(`!${latestVisible}`);
    await cdp.evaluate(toggle);
    await check(latestVisible);
    assert.ok(
      await waitFor(() => {
        const { history } = JSON.parse(
          readFileSync(join(sessions, "allow.json"), "utf8"),
        );
        const saved = history
          .flatMap((item) => item.toolCallStates ?? [])
          .flatMap((call) => call.output?.map((item) => item.imageUrl) ?? []);
        return (
          saved.length === images.length &&
          images.every((src, i) => src === saved[i])
        );
      }, 5000),
      "screenshots not saved in order in the same session",
    );
    await cdp.evaluate(`(() => {
      const url = "data:image/jpeg;base64," + "A".repeat(8 * 1024 * 1024);
      const content = [{ type: "imageUrl", imageUrl: { url } }];
      vscode.postMessage({
        messageId: "oversized", messageType: "llm/compileChat",
        data: { messages: [{ role: "user", content }] },
      });
    })()`);
    await check(
      `window.oversized?.done && window.oversized.status === "error" && window.oversized.error.includes("IPC limit")`,
    );
    await cdp.evaluate("window.beforeReload = true");
    await cdp.call("Page.reload");
    await checkPreviews();
  },
);

test("shell sends a chat message and shows the reply", { skip }, async () => {
  // Never retry a lost first message: a retry hides startup restore races.
  assert.ok(
    await sendChatAndAwaitReply(),
    diagnostics(await cdp.evaluate("document.body.innerText")),
  );
});

async function sendChatAndAwaitReply() {
  const composer = '[data-testid="editor-input-main"]';
  const submit =
    '[data-testid="continue-input-box-main-editor-input"] [data-testid="submit-input-button"]';
  await cdp.evaluate(`document.querySelector('${composer}').focus()`);
  await cdp.call("Input.insertText", {
    text: "Reply with only the word banana in uppercase letters.",
  });
  // Submit via the button, not a synthetic Enter key event: CDP Enter
  // dispatch intermittently never reaches TipTap's submit handler, leaving
  // the prompt in the composer (the original shell flake).
  const buttonReady = await waitFor(
    () =>
      cdp.evaluate(
        `(() => { const b = document.querySelector('${submit}'); return !!b && !b.disabled; })()`,
      ),
    15000,
  );
  assert.ok(
    buttonReady,
    diagnostics(await cdp.evaluate("document.body.innerText")),
  );
  await cdp.evaluate(`document.querySelector('${submit}').click()`);
  // Distinguish "never submitted" (composer still holds the prompt) from
  // "submitted but no reply yet".
  const submitted = await waitFor(
    () =>
      cdp.evaluate(
        `document.querySelector('${composer}')?.textContent.trim() === ""`,
      ),
    15000,
  );
  if (!submitted) return false;
  const replied = await waitFor(
    () =>
      cdp.evaluate(
        useOllama
          ? `/BAN+A+NA/.test(document.body.innerText)`
          : `document.body.innerText.includes(${JSON.stringify(FAKE_REPLY)})`,
      ),
    useOllama ? 300000 : 60000,
  );
  return replied;
}

const insertCode = (text) =>
  cdp.evaluate(
    `vscode.postMessage({
      messageType: "insertAtCursor",
      messageId: "insert-" + Date.now(),
      data: { text: ${JSON.stringify(text)} },
    })`,
  );

test("Insert Code asks for an open text file", { skip }, async () => {
  await insertCode("x = 1");
  const warned = await waitFor(
    () =>
      workbench.evaluate(
        `document.body.innerText.includes("Open a text file in the editor to insert code.")`,
      ),
    10000,
  );
  assert.ok(warned, "no notice was shown without an open file");
  await workbench.evaluate(
    `[...document.querySelectorAll("button")].find((button) => button.textContent === "OK")?.click()`,
  );
});

test(
  "workbench explorer opens a file in the editor",
  { skip, timeout: 120000 },
  async () => {
    const explorerState = () =>
      workbench.evaluate(
        `JSON.stringify({
          title: document.title,
          workspace: document.getElementById("workspace-name")?.textContent,
          nodes: [...document.querySelectorAll(".node")].map(
            (n) => n.dataset.path,
          ),
          tree: document.getElementById("tree")?.innerText?.slice(0, 500),
          body: document.body.innerText.slice(0, 1000),
        })`,
      );
    const listed = (path) =>
      waitFor(
        () =>
          workbench.evaluate(
            `!!document.querySelector('.node[data-path="${path}"]')`,
          ),
        15000,
      );
    assert.ok(
      await waitFor(
        () =>
          workbench.evaluate(
            `!!document.querySelector('.node[data-path="calc.py"]')`,
          ),
        60000,
      ),
      `calc.py is not listed in the explorer:\n` +
        `${await explorerState()}\n${diagnostics("")}`,
    );
    writeFileSync(join(workspace, "added-later.txt"), "new\n");
    assert.ok(
      await listed("added-later.txt"),
      `A new file did not appear without a manual refresh:\n${await explorerState()}`,
    );
    mkdirSync(join(workspace, "later-dir"));
    assert.ok(await listed("later-dir"), await explorerState());
    await workbench.evaluate(
      `document.querySelector('.node[data-path="later-dir"]').click()`,
    );
    writeFileSync(join(workspace, "later-dir", "inner.txt"), "inner\n");
    assert.ok(
      await listed("later-dir/inner.txt"),
      `A file in an open folder did not appear:\n${await explorerState()}`,
    );
    rmSync(join(workspace, "added-later.txt"));
    assert.ok(
      await waitFor(
        () =>
          workbench.evaluate(
            `!document.querySelector('.node[data-path="added-later.txt"]') &&
             document.querySelector('.node[data-path="later-dir"]')?.getAttribute("aria-expanded") === "true" &&
             !!document.querySelector('.node[data-path="later-dir/inner.txt"]')`,
          ),
        15000,
      ),
      `Removing a file did not refresh the tree, or collapsed open folders:\n${await explorerState()}`,
    );
    rmSync(join(workspace, "later-dir"), { recursive: true });
    let opened = false;
    for (let attempt = 0; attempt < 2 && !opened; attempt++) {
      await workbench.evaluate(
        `document.querySelector('.node[data-path="calc.py"]')?.click()`,
      );
      opened = await waitFor(
        () =>
          workbench.evaluate(
            `document.querySelector(".tab.active")?.textContent.includes("calc.py") &&
             document.querySelector(".monaco-editor .view-lines")?.textContent.replace(/\\u00a0/g, " ").includes("return a - b")`,
          ),
        15000,
      );
    }
    assert.ok(
      opened,
      `calc.py did not open in the editor:\n${await explorerState()}\n` +
        diagnostics(""),
    );
  },
);

test(
  "opening one file twice at once keeps a single working tab",
  { skip, timeout: 30000 },
  async () => {
    writeFileSync(join(workspace, "twice.txt"), "twice\n");
    const node = `document.querySelector('.node[data-path="twice.txt"]')`;
    assert.ok(
      await waitFor(() => workbench.evaluate(`!!${node}`), 15000),
      "twice.txt did not appear in the explorer",
    );
    await workbench.evaluate(`window.openErrors = [];
      window.addEventListener("unhandledrejection", (event) => openErrors.push(String(event.reason)));
      ${node}.click(); ${node}.click();`);
    const tabs = `[...document.querySelectorAll("#tabs .tab")].filter((tab) => tab.textContent.includes("twice.txt"))`;
    assert.ok(
      await waitFor(
        () => workbench.evaluate(`${tabs}[0]?.classList.contains("active")`),
        5000,
      ),
    );
    await new Promise((resolve) => setTimeout(resolve, 500));
    assert.deepEqual(
      await workbench.evaluate(`[${tabs}.length, window.openErrors]`),
      [1, []],
    );
    await workbench.evaluate(`${tabs}[0].querySelector("button").click()`);
    rmSync(join(workspace, "twice.txt"));
  },
);

test("an unknown chat route falls back to the chat", { skip }, async () => {
  await workbench.evaluate(
    `desktop.sendToChat("navigateTo", { path: "/models" })`,
  );
  await new Promise((resolve) => setTimeout(resolve, 1000));
  assert.ok(
    await cdp.evaluate(
      `!!document.querySelector('[data-testid="continue-input-box-main-editor-input"] .ProseMirror')?.checkVisibility()`,
    ),
    await cdp.evaluate("document.body.innerText"),
  );
});

test("workbench renders an opened PDF as pages", { skip }, async () => {
  const content = "BT /F1 48 Tf 72 600 Td (PDF PAGE) Tj ET";
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>",
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
    `<< /Length ${content.length} >>\nstream\n${content}\nendstream`,
  ];
  let pdf = "%PDF-1.4\n";
  const offsets = objects.map((body, index) => {
    const offset = pdf.length;
    pdf += `${index + 1} 0 obj\n${body}\nendobj\n`;
    return offset;
  });
  const xref = pdf.length;
  pdf += `xref\n0 6\n0000000000 65535 f \n${offsets.map((offset) => `${String(offset).padStart(10, "0")} 00000 n \n`).join("")}trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  writeFileSync(join(workspace, "doc.pdf"), pdf, "latin1");
  try {
    assert.ok(
      await waitFor(
        () =>
          workbench.evaluate(
            `!!document.querySelector('.node[data-path="doc.pdf"]')`,
          ),
        15000,
      ),
      "doc.pdf did not appear in the explorer",
    );
    await workbench.evaluate(
      `document.querySelector('.node[data-path="doc.pdf"]').click()`,
    );
    const darkPixels = `(() => {
      const canvas = document.querySelector("#pdf-preview .pdf-page canvas");
      if (!canvas || document.getElementById("pdf-preview").hidden) return 0;
      const { data } = canvas.getContext("2d").getImageData(0, 0, canvas.width, canvas.height);
      let dark = 0;
      for (let i = 0; i < data.length; i += 4) if (data[i] < 100) dark++;
      return dark;
    })()`;
    assert.ok(
      await waitFor(
        async () => (await workbench.evaluate(darkPixels)) > 100,
        15000,
      ),
      `doc.pdf did not render: ${await workbench.evaluate(`document.getElementById("pdf-preview").innerText`)}`,
    );
    assert.deepEqual(
      await workbench.evaluate(
        `[document.getElementById("editor").style.display, document.querySelector("#pdf-preview p").textContent]`,
      ),
      ["none", "doc.pdf · 1 pages"],
    );
  } finally {
    await workbench.evaluate(`[...document.querySelectorAll("#tabs .tab")]
      .find((tab) => tab.textContent.includes("doc.pdf"))
      ?.querySelector("button")?.click()`);
    rmSync(join(workspace, "doc.pdf"));
  }
});

test(
  "workbench split keeps the editor open and resizes the chat view",
  { skip, timeout: 60000 },
  async () => {
    const layout = () =>
      workbench.evaluate(`(() => {
        const rect = (el) => el && el.getBoundingClientRect().toJSON();
        const chat = rect(document.getElementById("chat-slot"));
        const sashes = [...document.querySelectorAll('#workspace-split [class*="sash-module_sash"]')]
          .map(rect)
          .filter((r) => r.width > 0);
        return {
          editorToggle: !!document.querySelector('[data-command="toggle-editor"]'),
          editor: rect(document.getElementById("editor-pane")),
          explorer: rect(document.getElementById("explorer")),
          chat,
          chatSash: sashes.find((r) => Math.abs(r.right - chat.left) < 12),
        };
      })()`);
    const chatViewWidth = () => cdp.evaluate("window.innerWidth");
    const before = await layout();
    assert.equal(
      before.editorToggle,
      false,
      "the rail still has an Editor toggle",
    );
    assert.ok(before.editor.width >= 240, JSON.stringify(before));
    assert.ok(
      before.chatSash,
      `no sash next to the chat: ${JSON.stringify(before)}`,
    );
    assert.ok(
      before.chatSash.right <= before.chat.left,
      `the chat view covers the sash: ${JSON.stringify(before)}`,
    );
    assert.ok(
      await waitFor(
        async () => Math.abs((await chatViewWidth()) - before.chat.width) <= 1,
        5000,
      ),
      `chat view width ${await chatViewWidth()} != slot ${before.chat.width}`,
    );

    const x = before.chatSash.left + before.chatSash.width / 2;
    const y = before.chatSash.top + before.chatSash.height / 2;
    const mouse = (type, px, buttons) =>
      workbench.call("Input.dispatchMouseEvent", {
        type,
        x: px,
        y,
        button: "left",
        buttons,
        clickCount: 1,
        pointerType: "mouse",
      });
    await mouse("mouseMoved", x, 0);
    await mouse("mousePressed", x, 1);
    for (let step = 1; step <= 6; step++) {
      await mouse("mouseMoved", x - step * 20, 1);
    }
    await mouse("mouseReleased", x - 120, 0);
    const dragged = await layout();
    assert.ok(
      Math.abs(dragged.chat.width - before.chat.width - 120) <= 2,
      `drag did not widen the chat: ${JSON.stringify({ before, dragged })}`,
    );
    assert.ok(
      await waitFor(
        async () => Math.abs((await chatViewWidth()) - dragged.chat.width) <= 1,
        5000,
      ),
      `chat view did not follow the drag: ${await chatViewWidth()} != ${dragged.chat.width}`,
    );

    const explorerShown = before.explorer.width > 0;
    await workbench.evaluate(
      `document.querySelector('[data-command="toggle-explorer"]').click()`,
    );
    assert.ok(
      await waitFor(
        async () => (await layout()).explorer.width > 0 !== explorerShown,
        5000,
      ),
      `the Explorer toggle did not change the split: ${JSON.stringify(await layout())}`,
    );
    const toggled = await layout();
    assert.ok(
      Math.abs(toggled.chat.width - dragged.chat.width) <= 2,
      `toggling the explorer resized the chat: ${JSON.stringify({ dragged, toggled })}`,
    );
    await workbench.evaluate(
      `document.querySelector('[data-command="toggle-explorer"]').click()`,
    );

    await workbench.evaluate(
      `document.querySelector('[data-command="palette"]').click()`,
    );
    await workbench.evaluate(`(() => {
      const input = document.getElementById("palette-input");
      input.value = "Narrow Chat";
      input.dispatchEvent(new Event("input"));
    })()`);
    await workbench.evaluate(
      `[...document.querySelectorAll("#palette-list li")].find((li) => li.textContent.includes("Narrow Chat")).click()`,
    );
    const narrowed = await layout();
    assert.ok(
      Math.abs(dragged.chat.width - narrowed.chat.width - 32) <= 2,
      `Narrow Chat did not shrink the chat: ${JSON.stringify({ dragged, narrowed })}`,
    );
  },
);

async function ideRequest(messageType, data) {
  const reply = await cdp.evaluate(`new Promise((resolve) => {
    const messageId = crypto.randomUUID();
    function receive(event) {
      if (event.data?.messageId !== messageId) return;
      window.removeEventListener("message", receive);
      resolve(event.data.data);
    }
    window.addEventListener("message", receive);
    vscode.postMessage({ messageId, messageType: ${JSON.stringify(messageType)}, data: ${JSON.stringify(data)} });
  })`);
  assert.equal(reply.status, "success", reply.error);
  return reply.content;
}

test(
  "engine context sees the open Monaco buffer and tabs",
  { skip },
  async () => {
    const path = pathToFileURL(join(workspace, "calc.py")).href;
    assert.deepEqual(await ideRequest("getCurrentFile"), {
      path,
      isUntitled: false,
      contents: "def add(a, b):\n    return a - b\n",
    });
    assert.deepEqual(await ideRequest("getOpenFiles"), [path]);
    assert.deepEqual(await ideRequest("getProblems", {}), []);
  },
);

test(
  "Insert Code edits the open file and can be undone",
  { skip },
  async () => {
    const before = (await ideRequest("getCurrentFile")).contents;
    await insertCode("import sys\n");
    let current;
    await waitFor(async () => {
      current = (await ideRequest("getCurrentFile")).contents;
      return current !== before;
    }, 10000);
    assert.equal(current.replace("import sys\n", ""), before);
    assert.notEqual(current, before);
    await workbench.call("Input.dispatchKeyEvent", {
      type: "rawKeyDown",
      key: "z",
      code: "KeyZ",
      windowsVirtualKeyCode: 90,
      modifiers: process.platform === "darwin" ? 4 : 2,
    });
    await waitFor(async () => {
      current = (await ideRequest("getCurrentFile")).contents;
      return current === before;
    }, 10000);
    assert.equal(current, before);
    await workbench.evaluate(`document.activeElement.blur()`);
  },
);

test(
  "terminal context returns the workbench command output",
  { skip },
  async () => {
    await workbench.evaluate(`(() => {
    document.querySelector('[data-panel="terminal"]').click();
    document.getElementById("shell-input").value = "git --version";
    document.getElementById("shell-run").click();
  })()`);
    assert.ok(
      await waitFor(
        () =>
          workbench.evaluate(
            `document.getElementById("shell-output").textContent.includes("git version")`,
          ),
        10000,
      ),
    );
    assert.match(await ideRequest("getTerminalContents"), /git version/);
    await workbench.evaluate(`document.getElementById("panel-close").click()`);
  },
);

test("workbench reviews an applied edit and accepts it", { skip }, async () => {
  const fixed = "def add(a, b):\n    return a + b\n";
  await cdp.evaluate(
    `vscode.postMessage({
      messageType: "applyToFile",
      messageId: "apply-1",
      data: { streamId: "review-1", filepath: "calc.py", text: ${JSON.stringify(
        "def add(a, b):\n    return a + b\n",
      )}, isSearchAndReplace: true },
    })`,
  );
  await waitFor(
    () =>
      cdp.evaluate(
        `(() => { if (document.querySelector('aside button[aria-label^="Open review "]')) return true; document.querySelector('[aria-label^="Review "]')?.click(); return false; })()`,
      ),
    15000,
  );
  await cdp.evaluate(
    `document.querySelector('aside button[aria-label^="Open review "]').click()`,
  );
  const reviewing = await waitFor(
    () =>
      workbench.evaluate(
        `!document.getElementById("review-bar").hidden &&
         document.getElementById("review-stats").textContent === "+1-1"`,
      ),
    15000,
  );
  assert.ok(
    reviewing,
    await workbench.evaluate(`document.getElementById("review-bar").outerHTML`),
  );
  await workbench.evaluate(`document.getElementById("accept").click()`);
  const closed = await waitFor(
    () => workbench.evaluate(`document.getElementById("review-bar").hidden`),
    15000,
  );
  assert.ok(closed, "review bar did not close after accepting");
  assert.equal(readFileSync(join(workspace, "calc.py"), "utf8"), fixed);
  const { targetInfo } = await workbench.call("Target.getTargetInfo");
  const { targetInfos } = await workbench.call("Target.getTargets");
  assert.ok(
    targetInfos.some(
      (target) =>
        target.type === "worker" && target.parentId === targetInfo.targetId,
    ),
    "no Monaco worker attached to the workbench",
  );
});

test(
  "Models button opens settings with the active chat model",
  { skip },
  async () => {
    await workbench.evaluate(
      `document.querySelector('[data-command="settings"]').click()`,
    );
    const settingsOpen = await waitFor(
      () =>
        workbench.evaluate(
          `!document.getElementById("settings").hidden &&
         document.querySelector('.task-models select[data-role="chat"]')?.value === "chat"`,
        ),
      15000,
    );
    assert.ok(settingsOpen, "Models did not open settings with chat model");
    await workbench.evaluate(
      `document.querySelector(".close-overlay")?.click()`,
    );
  },
);

test(
  "an engine error the chat does not handle is shown as a notice and logged",
  { skip },
  async () => {
    await cdp.evaluate(
      `vscode.postMessage({ messageType: "history/delete", messageId: "missing-session", data: { id: "unknown-session" } })`,
    );
    assert.ok(
      await waitFor(
        () =>
          cdp.evaluate(
            `document.querySelector('[data-testid="user-notice"]')?.textContent.includes("unknown-session") ?? false`,
          ),
        10000,
      ),
      "the engine error was not shown",
    );
    assert.match(
      shellOutput,
      /\[error\] \{"category":"ipc","source":"history\/delete"/,
    );
    await cdp.evaluate(
      `[...document.querySelectorAll('[data-testid="user-notice"] button')].find((button) => button.textContent === "Dismiss" || button.getAttribute("aria-label") === "Dismiss").click()`,
    );
  },
);

test("Show Logs opens the logs tab in the bottom panel", { skip }, async () => {
  assert.equal(
    await workbench.evaluate(`document.getElementById("menubar").hidden`),
    process.platform === "darwin",
  );
  if (process.platform !== "darwin") {
    assert.deepEqual(
      await workbench.evaluate(
        "[...document.querySelectorAll('#menubar button')].map((b) => b.textContent)",
      ),
      ["File", "Edit", "View", "Browser", "Help"],
    );
  }
  const visible = (id) =>
    workbench.evaluate(`document.getElementById("${id}").checkVisibility()`);
  const chatHeight = () => cdp.evaluate("window.innerHeight");
  const before = await chatHeight();
  await cdp.evaluate(`window.desktopShowLogs()`);
  assert.ok(await waitFor(() => visible("panel-logs"), 10000));
  assert.ok(
    await waitFor(
      () =>
        workbench.evaluate(
          `document.getElementById("logs-output").textContent === "No log entries yet." ||
           document.getElementById("logs-output").textContent.includes("\\n")`,
        ),
      10000,
    ),
    "logs were not rendered",
  );
  assert.ok(await waitFor(async () => (await chatHeight()) < before, 10000));
  await workbench.evaluate(
    `document.querySelector('[data-panel="terminal"]').click()`,
  );
  assert.equal(await visible("panel-terminal"), true);
  assert.equal(await visible("panel-logs"), false);
  await workbench.evaluate(
    `document.querySelector('[data-panel="terminal"]').click()`,
  );
  assert.equal(await visible("panel-terminal"), false);
  assert.ok(await waitFor(async () => (await chatHeight()) === before, 10000));
});

test(
  "settings page shows servers, task models and compact",
  { skip },
  async () => {
    await workbench.evaluate(
      `document.querySelector('[data-command="settings"]').click()`,
    );
    const ready = await waitFor(
      () =>
        workbench.evaluate(
          `!document.getElementById("settings").hidden &&
         !!document.querySelector("#ollama-row .server-badge") &&
         document.querySelector('.task-models select[data-role="chat"]').value === "chat"`,
        ),
      15000,
    );
    assert.ok(
      ready,
      await workbench.evaluate(
        `document.getElementById("settings-main").innerText`,
      ),
    );

    const before = await workbench.evaluate(
      `document.getElementById("auto-compact").getAttribute("aria-checked")`,
    );
    await workbench.evaluate(`document.getElementById("auto-compact").click()`);
    assert.notEqual(
      await workbench.evaluate(
        `document.getElementById("auto-compact").getAttribute("aria-checked")`,
      ),
      before,
    );
    await workbench.evaluate(`document.getElementById("auto-compact").click()`);

    await workbench.evaluate(`(() => {
    const input = document.getElementById("settings-search");
    input.value = "compact";
    input.dispatchEvent(new Event("input"));
  })()`);
    assert.ok(
      await workbench.evaluate(
        `document.getElementById("section-models").classList.contains("search-hidden") &&
       !document.getElementById("auto-compact").closest(".setting-block").classList.contains("search-hidden")`,
      ),
      "search did not filter settings",
    );
    await workbench.evaluate(`(() => {
    const input = document.getElementById("settings-search");
    input.value = "";
    input.dispatchEvent(new Event("input"));
  })()`);

    await workbench.evaluate(
      `document.querySelector("#settings .settings-back").click()`,
    );
  },
);

test(
  "Settings opens the Providers dashboard and returns to chat",
  { skip },
  async (t) => {
    const composer = `document.querySelector('[data-testid="continue-input-box-main-editor-input"] .ProseMirror')`;
    assert.ok(
      await waitFor(
        async () =>
          (await cdp.evaluate(`${composer}?.checkVisibility()`)) &&
          (await workbench.evaluate(
            `!!document.querySelector('[data-command="settings"]') &&
            !!document.querySelector('.node[data-path="calc.py"]')`,
          )),
        15000,
      ),
    );
    await workbench.evaluate(
      `document.querySelector('.node[data-path="calc.py"]').click()`,
    );
    assert.ok(
      await waitFor(
        () =>
          workbench.evaluate(
            `document.querySelector(".tab.active")?.textContent.includes("calc.py")`,
          ),
        5000,
      ),
    );
    await cdp.evaluate(
      `window.originalComposer = ${composer}; window.originalComposer.focus()`,
    );
    await cdp.call("Input.insertText", { text: "Unsent settings draft" });
    const draft = await cdp.evaluate(`${composer}.textContent`);
    assert.match(draft, /Unsent settings draft/);
    const state = `["#workspace-name", ".tab.active"].map(selector => document.querySelector(selector)?.textContent)`;
    const editor = await workbench.evaluate(state);
    const bounds = `(() => {
      const rect = document.getElementById("settings-main").getBoundingClientRect();
      return [rect.x, rect.y, rect.width, rect.height].map(Math.round);
    })()`;
    const press = async (page, key, modifiers = 0) => {
      for (const type of ["rawKeyDown", "keyUp"]) {
        await page.call("Input.dispatchKeyEvent", {
          type,
          key,
          code: key,
          modifiers,
          windowsVirtualKeyCode: key === "Tab" ? 9 : undefined,
        });
      }
    };
    const focused = async (page, selector) =>
      waitFor(
        () =>
          page.evaluate(
            `document.hasFocus() && document.activeElement.matches('${selector}')`,
          ),
        5000,
      );
    const originalWidth = await cdp.evaluate("innerWidth");
    await workbench.evaluate(`document.querySelector('[data-command="settings"]').click();
      document.querySelector('#settings-nav [data-config-tab="providers"]').click()`);
    assert.ok(
      await waitFor(
        () =>
          cdp.evaluate(
            `innerWidth > ${originalWidth} && document.querySelector('main[data-config-tab="providers"]')?.checkVisibility()`,
          ),
        5000,
      ),
    );
    assert.deepEqual(
      await cdp.evaluate(
        `[window.originalComposer === ${composer}, ${composer}?.textContent]`,
      ),
      [true, draft],
    );
    await workbench.evaluate(
      `void desktop.openRecent(${JSON.stringify(join(root, "second"))})`,
    );
    assert.ok(
      await waitFor(
        () =>
          workbench.evaluate(`document.getElementById("workspace-name").textContent === "second" &&
          document.getElementById("settings").hidden && !document.getElementById("settings-main").dataset.tab`),
        15000,
      ),
      "Settings remained open in the second workspace",
    );
    const { targetInfo } = await cdp.call("Target.getTargetInfo");
    let second;
    try {
      assert.ok(
        await waitFor(async () => {
          if (!second) {
            const pages = await (
              await fetch(`http://localhost:${port}/json`)
            ).json();
            const page = pages.find(
              (p) =>
                p.type === "page" &&
                p.url.includes("gui/index.html") &&
                p.id !== targetInfo.targetId,
            );
            if (!page) return false;
            second = await openCdp(page.webSocketDebuggerUrl);
          }
          return second.evaluate(
            `innerWidth === ${originalWidth} && ${composer}?.checkVisibility()`,
          );
        }, 15000),
        `Expected second workspace with chat width ${originalWidth}; got ${await second?.evaluate(`[innerWidth, ${composer}?.checkVisibility()]`)}`,
      );
    } finally {
      second?.close();
      await workbench.evaluate(
        `void desktop.projects().then(({ activeId }) => desktop.closeProject(activeId))`,
      );
    }
    assert.ok(
      await waitFor(
        async () =>
          (await workbench.evaluate(
            `document.getElementById("workspace-name").textContent === "workspace"`,
          )) &&
          (await cdp.evaluate(`innerWidth === ${originalWidth} &&
            ${composer}?.checkVisibility() && ${composer}.textContent === ${JSON.stringify(draft)}`)),
        15000,
      ),
      "Returning to the first workspace did not restore its draft and bounds",
    );
    assert.deepEqual(await workbench.evaluate(state), editor);
    for (const narrow of [false, true]) {
      if (narrow) {
        await workbench.call("Emulation.setDeviceMetricsOverride", {
          width: 900,
          height: 600,
          deviceScaleFactor: 1,
          mobile: false,
        });
      }
      try {
        const chatWidth = await workbench.evaluate(
          `new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(() =>
            resolve(document.getElementById("chat-slot").offsetWidth))))`,
        );
        await workbench.call("Page.bringToFront");
        await workbench.evaluate(`(() => {
          const opener = document.querySelector('[data-command="settings"]');
          opener.focus();
          opener.click();
        })()`);
        const frame = await workbench.evaluate(bounds);
        const [, , width, height] = frame;
        assert.ok(width > chatWidth && height > 0, `Settings: ${frame}`);
        assert.ok(
          await focused(workbench, '#settings-nav [data-section="models"]'),
        );
        const tabs = await workbench.evaluate(
          `Array.from(document.querySelectorAll("#settings-nav button"), b => ({...b.dataset}))`,
        );
        for (const id of ["providers", "tools", "websearch", "mcp"]) {
          assert.ok(
            tabs.some((tab) => tab.configTab === id),
            id,
          );
        }
        for (const id of ["configs", "models", "help"]) {
          assert.ok(!tabs.some((tab) => tab.configTab === id), id);
        }
        assert.ok(tabs.some((tab) => tab.section === "advanced"));
        await press(workbench, "ArrowDown");
        const providers = tabs.find((tab) => tab.configTab === "providers");
        for (const tab of [
          providers,
          ...tabs.filter((item) => item !== providers),
        ]) {
          const { section, configTab } = tab;
          const selector = section
            ? `[data-section="${section}"]`
            : `[data-config-tab="${configTab}"]`;
          if (tab !== providers) {
            await workbench.evaluate(
              `document.querySelector('#settings-nav ${selector}').click()`,
            );
          }
          assert.ok(
            await workbench.evaluate(`(() => {
              const current = document.querySelector('#settings-nav ${selector}[aria-current="true"]');
              const main = document.getElementById("settings-main");
              return current?.checkVisibility() && !current.disabled &&
                main.scrollWidth <= main.clientWidth &&
                document.getElementById("settings").scrollWidth <= innerWidth;
            })()`),
            selector,
          );
          assert.deepEqual(await workbench.evaluate(bounds), frame, selector);
          if (section) {
            assert.ok(
              await workbench.evaluate(
                `document.querySelector('#settings-form ${selector}').checkVisibility()`,
              ),
              selector,
            );
            continue;
          }
          assert.ok(
            await waitFor(
              () =>
                cdp.evaluate(`(() => {
                  const main = document.querySelector('main${selector}');
                  return main?.checkVisibility() && main.scrollWidth <= main.clientWidth &&
                    main.offsetWidth === innerWidth &&
                    innerWidth === ${width} && innerHeight === ${height};
                })()`),
              10000,
            ),
            `${selector}: ${await cdp.evaluate("[innerWidth, innerHeight]")} vs ${frame}`,
          );
          if (tab === providers) {
            assert.ok(
              await waitFor(
                () =>
                  cdp.evaluate(`document.querySelector('[data-testid^="provider-card-"]')?.checkVisibility() &&
                    document.body.innerText.includes("Recorded requests")`),
                10000,
              ),
              diagnostics(await cdp.evaluate("document.body.innerText")),
            );
            await press(workbench, "Tab");
            const focusState = `[document.hasFocus(), document.activeElement.tagName, document.activeElement.dataset.configTab]`;
            assert.ok(
              await focused(cdp, `main${selector}`),
              `Tab did not focus Providers. Workbench: ${await workbench.evaluate(focusState)}, GUI: ${await cdp.evaluate(focusState)}`,
            );
            await press(cdp, "Tab", 8);
            assert.ok(
              await focused(workbench, `#settings-nav ${selector}`),
              "Shift+Tab did not return to the settings navigation",
            );
          }
        }
        if (narrow) {
          await workbench.evaluate(
            `document.querySelector('#settings-nav [data-config-tab="tools"]').click()`,
          );
          assert.ok(
            await waitFor(
              () =>
                cdp.evaluate(
                  `!!document.querySelector('main[data-config-tab="tools"]')?.checkVisibility()`,
                ),
              10000,
            ),
          );
          await press(workbench, "Tab");
          assert.ok(await focused(cdp, "main[data-config-tab]"));
          await press(cdp, "Escape");
        } else {
          await workbench.evaluate(
            `document.querySelector("#settings .settings-back").click()`,
          );
        }
        assert.ok(
          await waitFor(
            async () =>
              (await workbench.evaluate(`document.hasFocus() && document.getElementById("settings").hidden &&
                document.activeElement.matches('[data-command="settings"]')`)) &&
              (await cdp.evaluate(`innerWidth === ${chatWidth} &&
                ${composer}?.checkVisibility() && ${composer}.textContent === ${JSON.stringify(draft)}`)),
            5000,
          ),
          "Settings did not restore chat width, draft and opener focus",
        );
        assert.deepEqual(await workbench.evaluate(state), editor);
        if (!narrow) {
          await cdp.evaluate(
            `[...document.querySelectorAll('[data-testid="model-select-button"]')].find((b) => b.checkVisibility())?.click()`,
          );
          assert.ok(
            await waitFor(
              () =>
                cdp.evaluate(
                  `!!document.querySelector('[aria-label="Configure models"]')`,
                ),
              5000,
            ),
            diagnostics(
              await cdp.evaluate(
                `[...document.querySelectorAll('[data-testid="model-select-button"]')].map((b) => b.getAttribute("aria-expanded") + ":" + b.checkVisibility()).join(",") + " | " + document.body.innerText.slice(-2000)`,
              ),
            ),
          );
          await cdp.evaluate(
            `document.querySelector('[aria-label="Configure models"]').click()`,
          );
          assert.ok(
            await waitFor(
              async () =>
                (await workbench.evaluate(`!document.getElementById("settings").hidden &&
                  document.querySelector('#settings-form [data-section="models"]').checkVisibility() &&
                  !!document.querySelector('#settings-nav [data-section="models"][aria-current="true"]')`)) &&
                (await cdp.evaluate(
                  `!document.querySelector("main[data-config-tab]")`,
                )),
              5000,
            ),
            "Configure models did not open Settings > Models",
          );
          await workbench.evaluate(
            `document.querySelector("#settings .settings-back").click()`,
          );
        }
        t.diagnostic(
          `${tabs.length} sections, stable ${width}x${height} content, restored ${chatWidth}px chat`,
        );
      } finally {
        if (narrow)
          await workbench.call("Emulation.clearDeviceMetricsOverride");
      }
    }
  },
);

test(
  "switching workspaces isolates and restores editor tabs",
  { skip },
  async () => {
    await workbench.evaluate(
      `void desktop.openRecent(${JSON.stringify(join(root, "second"))})`,
    );
    assert.ok(
      await waitFor(
        () =>
          workbench.evaluate(
            `document.getElementById("workspace-name").textContent === "second" &&
           !document.querySelector(".tab.active")`,
          ),
        15000,
      ),
    );
    // The original chat view is now in the background. Its engine must
    // still see its own tabs, not the foreground project's empty editor.
    assert.deepEqual(await ideRequest("getOpenFiles"), [
      pathToFileURL(join(workspace, "calc.py")).href,
    ]);
    assert.match(
      (await ideRequest("getCurrentFile")).contents,
      /return a \+ b/,
    );
    await workbench.evaluate(
      `void desktop.projects().then(({ activeId }) => desktop.closeProject(activeId))`,
    );
    assert.ok(
      await waitFor(
        () =>
          workbench.evaluate(
            `document.getElementById("workspace-name").textContent === "workspace" &&
           document.querySelector(".tab.active")?.textContent.includes("calc.py")`,
          ),
        15000,
      ),
    );
  },
);

test(
  "a file still loading when the folder changes does not open in the new folder",
  { skip, timeout: 60000 },
  async () => {
    const big = join(workspace, "big.txt");
    writeFileSync(big, "0123456789abcde\n".repeat(120000));
    const node = `document.querySelector('.node[data-path="big.txt"]')`;
    assert.ok(await waitFor(() => workbench.evaluate(`!!${node}`), 15000));
    await workbench.evaluate(
      `${node}.click(); void desktop.openRecent(${JSON.stringify(join(root, "second"))})`,
    );
    const name = `document.getElementById("workspace-name").textContent`;
    assert.ok(
      await waitFor(() => workbench.evaluate(`${name} === "second"`), 15000),
    );
    await new Promise((resolve) => setTimeout(resolve, 1000));
    assert.deepEqual(
      await workbench.evaluate(
        `[...document.querySelectorAll("#tabs .tab, #tree .node")].map((e) => e.textContent)`,
      ),
      [],
    );
    await workbench.evaluate(
      `void desktop.projects().then(({ activeId }) => desktop.closeProject(activeId))`,
    );
    assert.ok(
      await waitFor(() => workbench.evaluate(`${name} === "workspace"`), 15000),
    );
    await workbench.evaluate(`[...document.querySelectorAll("#tabs .tab")]
      .find((tab) => tab.textContent.includes("big.txt"))
      ?.querySelector("button")?.click()`);
    rmSync(big);
  },
);

test(
  "Tab accepts a completion from the autocomplete model",
  { skip: skip || (useOllama && "needs the mock model"), timeout: 60000 },
  async () => {
    const path = join(workspace, "complete.txt");
    writeFileSync(path, "");
    const node = `document.querySelector('.node[data-path="complete.txt"]')`;
    assert.ok(await waitFor(() => workbench.evaluate(`!!${node}`), 15000));
    await workbench.evaluate(`${node}.click()`);
    assert.ok(
      await waitFor(
        () =>
          workbench.evaluate(
            `document.querySelector(".tab.active")?.title === "complete.txt"`,
          ),
        15000,
      ),
    );
    await workbench.evaluate(
      `document.querySelector("#editor textarea, #editor .native-edit-context").focus()`,
    );
    await workbench.call("Input.insertText", { text: "Hello " });
    assert.ok(
      await waitFor(
        () =>
          workbench.evaluate(
            `document.querySelector("#editor .ghost-text-decoration")?.textContent.includes("Test")`,
          ),
        15000,
      ),
    );
    for (const type of ["keyDown", "keyUp"]) {
      await workbench.call("Input.dispatchKeyEvent", {
        type,
        key: "Tab",
        code: "Tab",
        windowsVirtualKeyCode: 9,
      });
    }
    assert.ok(
      await waitFor(
        async () =>
          (await ideRequest("getCurrentFile")).contents ===
          "Hello Test Completion",
        10000,
      ),
    );
    await workbench.evaluate(`(() => {
      window.confirm = () => true;
      document.querySelector("#tabs .tab.active button").click();
    })()`);
    rmSync(path);
  },
);

test(
  "Tab accepts a next edit on another line",
  { skip, timeout: 60000 },
  async () => {
    const select = async (title) => {
      const { profileId } = await ideRequest("config/getSerializedProfileInfo");
      await ideRequest("config/updateSelectedModel", {
        profileId,
        role: "autocomplete",
        title,
      });
    };
    await select("next-edit");
    const path = join(workspace, "next.txt");
    writeFileSync(path, " = 1\nprint(count)\n");
    const node = `document.querySelector('.node[data-path="next.txt"]')`;
    assert.ok(await waitFor(() => workbench.evaluate(`!!${node}`), 15000));
    await workbench.evaluate(`${node}.click()`);
    assert.ok(
      await waitFor(
        () =>
          workbench.evaluate(
            `document.querySelector(".tab.active")?.title === "next.txt"`,
          ),
        15000,
      ),
    );
    await workbench.evaluate(
      `document.querySelector("#editor textarea, #editor .native-edit-context").focus()`,
    );
    await workbench.call("Input.insertText", { text: "size" });
    const suggested = `[...document.querySelectorAll("#editor .inline-edits-view, #editor [class*='inline-edit']")].some((el) => el.checkVisibility())`;
    assert.ok(await waitFor(() => workbench.evaluate(suggested), 15000));
    assert.equal(
      (await ideRequest("getCurrentFile")).contents,
      "size = 1\nprint(count)\n",
    );
    const accepted = await waitFor(async () => {
      for (const type of ["keyDown", "keyUp"]) {
        await workbench.call("Input.dispatchKeyEvent", {
          type,
          key: "Tab",
          code: "Tab",
          windowsVirtualKeyCode: 9,
        });
      }
      return (
        (await ideRequest("getCurrentFile")).contents ===
        "size = 1\nprint(size)\n"
      );
    }, 10000);
    assert.ok(accepted, (await ideRequest("getCurrentFile")).contents);
    await workbench.evaluate(`(() => {
      window.confirm = () => true;
      document.querySelector("#tabs .tab.active button").click();
    })()`);
    rmSync(path);
    await select("chat");
  },
);

test(
  "closing a tab tells the engine which file closed",
  { skip, timeout: 60000 },
  async () => {
    const path = join(workspace, "closing.txt");
    writeFileSync(path, "short lived\n");
    const node = `document.querySelector('.node[data-path="closing.txt"]')`;
    const tab = `[...document.querySelectorAll("#tabs .tab")].find((tab) => tab.textContent.includes("closing.txt"))`;
    assert.ok(await waitFor(() => workbench.evaluate(`!!${node}`), 15000));
    await workbench.evaluate(`${node}.click()`);
    assert.ok(await waitFor(() => workbench.evaluate(`!!${tab}`), 15000));
    await cdp.evaluate(`window.addEventListener("message", ({ data }) => {
      if (data?.messageType === "didCloseFiles") window.closedFiles = data.data.uris;
    })`);
    await workbench.evaluate(`${tab}.querySelector("button").click()`);
    assert.ok(await waitFor(() => cdp.evaluate(`!!window.closedFiles`), 15000));
    assert.deepEqual(await cdp.evaluate(`window.closedFiles`), [
      pathToFileURL(path).href,
    ]);
    rmSync(path);
  },
);

test(
  "Ctrl+I edits the selected line, retries after a rejection and saves on accept",
  { skip: skip || (useOllama && "needs the mock model"), timeout: 90000 },
  async () => {
    const path = join(workspace, "inline.txt");
    writeFileSync(path, "one\ntwo\n");
    const node = `document.querySelector('.node[data-path="inline.txt"]')`;
    assert.ok(await waitFor(() => workbench.evaluate(`!!${node}`), 15000));
    await workbench.evaluate(`${node}.click()`);
    assert.ok(
      await waitFor(
        () =>
          workbench.evaluate(
            `document.querySelector(".tab.active")?.title === "inline.txt"`,
          ),
        15000,
      ),
    );
    await workbench.evaluate(
      `document.querySelector("#editor textarea, #editor .native-edit-context").focus()`,
    );
    for (const type of ["keyDown", "keyUp"]) {
      await workbench.call("Input.dispatchKeyEvent", {
        type,
        key: "i",
        code: "KeyI",
        windowsVirtualKeyCode: 73,
        modifiers: process.platform === "darwin" ? 4 : 2,
      });
    }
    const chatText = `document.body.innerText`;
    assert.ok(
      await waitFor(
        () => cdp.evaluate(`${chatText}.includes("Editing:")`),
        15000,
      ),
      diagnostics(await cdp.evaluate(chatText)),
    );
    const submit = `document.querySelector('[data-testid="continue-input-box-main-editor-input"] [data-testid="submit-input-button"]')`;
    const reviewing = (shown) =>
      waitFor(
        () =>
          workbench.evaluate(
            `document.getElementById("review-bar").hidden === ${!shown}`,
          ),
        15000,
      );
    await cdp.evaluate(
      `document.querySelector('[data-testid="editor-input-main"]').focus()`,
    );
    await cdp.call("Input.insertText", { text: "Name a fruit" });
    for (const button of ["reject", "accept"]) {
      assert.ok(
        await waitFor(
          () => cdp.evaluate(`!!${submit} && !${submit}.disabled`),
          15000,
        ),
      );
      await workbench.evaluate(`document.activeElement.blur()`);
      await cdp.evaluate(`${submit}.click()`);
      assert.ok(
        await reviewing(true),
        diagnostics(await cdp.evaluate(chatText)),
      );
      assert.equal(readFileSync(path, "utf8"), "one\ntwo\n");
      await workbench.evaluate(`document.getElementById("${button}").click()`);
      assert.ok(await reviewing(false));
    }
    assert.ok(
      await waitFor(
        () => cdp.evaluate(`!${chatText}.includes("Editing:")`),
        15000,
      ),
    );
    assert.equal(readFileSync(path, "utf8"), "Test Completion\ntwo\n");
    await workbench.evaluate(
      `document.querySelector("#tabs .tab.active button").click()`,
    );
    rmSync(path);
  },
);

test(
  "New chat isolates pending reviews and History restores the draft and edits",
  { skip: skip || useOllama, timeout: 60000 },
  async () => {
    const composer = `document.querySelector('[data-testid="continue-input-box-main-editor-input"] .ProseMirror')`;
    const check = async (expression, page = cdp) => {
      if (!(await waitFor(() => page.evaluate(expression), 10000))) {
        assert.fail(
          `${expression}\n${await page.evaluate("document.body.innerText")}`,
        );
      }
    };
    const click = async (selector) => {
      const element = `document.querySelector(${JSON.stringify(selector)})`;
      await check(`${element}?.checkVisibility() && !${element}.disabled`);
      await cdp.evaluate(`${element}.click()`);
    };
    const first = "review-first.py";
    const second = "review-second.py";
    const read = (name) => readFileSync(join(workspace, name), "utf8");
    const draft = "Keep this unsent review draft";
    const sessions = join(root, "global", "sessions");
    mkdirSync(sessions, { recursive: true });
    writeFileSync(
      join(sessions, "review-session.json"),
      JSON.stringify({
        sessionId: "review-session",
        title: "Review session",
        workspaceDirectory: workspace,
        history: [
          {
            message: {
              id: "request",
              role: "user",
              content: "Review both files",
            },
            contextItems: [],
          },
          {
            message: { id: "reply", role: "assistant", content: FAKE_REPLY },
            contextItems: [],
          },
        ],
      }),
    );
    await check(`${composer}?.checkVisibility() && (
      document.body.textContent.includes("Last Session") || !!document.querySelector('[data-testid="user-bubble"]')
    )`);
    await workbench.evaluate(
      `desktop.sendToChat("focusContinueSessionId", { sessionId: "review-session" })`,
    );
    await check(`document.body.innerText.includes("Review both files")`);
    await cdp.call("Page.bringToFront");
    await cdp.evaluate(`${composer}.focus()`);
    await cdp.call("Input.insertText", { text: draft });
    await check(`${composer}.textContent === ${JSON.stringify(draft)}`);
    for (const [index, filepath] of [first, second].entries()) {
      writeFileSync(join(workspace, filepath), "answer = 0\n");
      const data = {
        streamId: filepath,
        filepath,
        text: `answer = ${index + 1}\n`,
        isSearchAndReplace: true,
      };
      await cdp.evaluate(
        `vscode.postMessage(${JSON.stringify({
          messageType: "applyToFile",
          messageId: filepath,
          data,
        })})`,
      );
      await check(
        `!!document.querySelector('[aria-label="Review ${index + 1}"]')`,
      );
    }
    await click('[aria-label="Review 2"]');
    const openFirst = async () => {
      await click(`[role="tab"][title$="/${first}"]`);
      await cdp.evaluate(
        `document.querySelector('aside button[aria-label^="Open review "]').click()`,
      );
      await check(
        `document.getElementById("accept").checkVisibility() && document.getElementById("review-file").title === "${first}"`,
        workbench,
      );
    };
    await openFirst();
    const projects = async () => {
      const { result } = await workbench.call("Runtime.evaluate", {
        expression: "desktop.projects()",
        awaitPromise: true,
        returnByValue: true,
      });
      return result.value;
    };
    const { activeId: workspaceId, reviewState } = await projects();
    const { sessionId, txIds } = reviewState;
    assert.equal(sessionId, "review-session");
    assert.equal(txIds.length, 2);
    await click('[data-testid="chat-header-new"]');
    await check(
      `${composer}?.textContent === "" && !document.querySelector('[data-testid="user-bubble"], [aria-label^="Review "]')`,
    );
    await check(`document.getElementById("review-bar").hidden`, workbench);
    for (const txId of txIds) {
      const stale = { workspaceId, sessionId, txId };
      await workbench.evaluate(
        `desktop.settleDiff(true, ${JSON.stringify(stale)})`,
      );
    }
    const current = await projects();
    assert.equal(current.activeId, workspaceId);
    assert.notEqual(current.reviewState.sessionId, sessionId);
    assert.deepEqual(current.reviewState.txIds, []);
    assert.equal(read(first), "answer = 0\n");
    assert.equal(read(second), "answer = 0\n");
    await click('[data-testid="chat-header-history"]');
    const row = `[...document.querySelectorAll('[data-testid^="history-row-"]')].find(row => row.innerText.includes("Review session"))`;
    await check(`!!${row}`);
    await cdp.evaluate(`${row}.click()`);
    await check(
      `document.body.innerText.includes("Review both files") && ${composer}?.textContent === ${JSON.stringify(draft)}`,
    );
    await click('[aria-label="Review 2"]');
    assert.deepEqual((await projects()).reviewState, reviewState);
    await click(`[role="tab"][title$="/${second}"]`);
    await click(
      'aside [data-testid^="changes-panel-transaction-"][data-testid$="-reject-button"]',
    );
    await check(`!!document.querySelector('[aria-label="Review 1"]')`);
    await openFirst();
    await workbench.evaluate(`document.getElementById("accept").click()`);
    await check(`!document.querySelector('[aria-label="Review 1"]')`);
    assert.equal(read(first), "answer = 1\n");
    assert.equal(read(second), "answer = 0\n");
  },
);

test(
  "single changes and tabs can be reviewed with the keyboard",
  { skip: skip || useOllama, timeout: 60000 },
  async () => {
    const check = async (expression, page = workbench) => {
      if (!(await waitFor(() => page.evaluate(expression), 10000))) {
        assert.fail(
          `${expression}\n${await page.evaluate("document.body.innerText")}`,
        );
      }
    };
    const press = async (key, modifiers = 0) => {
      const windowsVirtualKeyCode = {
        ArrowLeft: 37,
        ArrowUp: 38,
        ArrowRight: 39,
        ArrowDown: 40,
        Backspace: 8,
        Enter: 13,
        z: 90,
      }[key];
      for (const type of ["rawKeyDown", "keyUp"]) {
        await workbench.call("Input.dispatchKeyEvent", {
          type,
          key,
          code: key === "z" ? "KeyZ" : key,
          modifiers,
          windowsVirtualKeyCode,
        });
      }
    };
    const alt = 1;
    const ctrl = 2;
    const name = "review-changes.py";
    const file = join(workspace, name);
    const lines = Array.from({ length: 30 }, (_, i) => `line_${i} = 0`);
    const edited = lines.map((line, i) =>
      [2, 14, 27].includes(i) ? line.replace("= 0", "= 1") : line,
    );
    writeFileSync(file, `${lines.join("\n")}\n`);
    await cdp.evaluate(
      `vscode.postMessage(${JSON.stringify({
        messageType: "applyToFile",
        messageId: name,
        data: {
          streamId: name,
          filepath: name,
          text: `${edited.join("\n")}\n`,
          isSearchAndReplace: true,
        },
      })})`,
    );
    const openButton = `document.querySelector('aside button[aria-label^="Open review "]')`;
    await check(
      `(() => {
        const open = document.querySelector('aside button[aria-label^="Open review "]');
        if (open) { open.click(); return true; }
        const tab = [...document.querySelectorAll('[role="tab"]')].find(t => t.title.endsWith("/${name}"));
        if (tab) { tab.click(); return false; }
        document.querySelector('[aria-label^="Review "]')?.click();
        return false;
      })()`,
      cdp,
    );

    const counter = (text) =>
      check(
        `document.getElementById("review-change").textContent === ${JSON.stringify(text)}`,
      );
    await check(
      `document.hasFocus() && document.getElementById("diff-editor").contains(document.activeElement)`,
    );
    await counter("Change 1 of 3");
    await press("ArrowDown", alt);
    await counter("Change 2 of 3");
    await press("Backspace", alt);
    await counter("Change 2 of 2");
    await press("z", ctrl);
    await counter("Change 2 of 3");
    await press("Backspace", alt);
    await counter("Change 2 of 2");
    await press("ArrowUp", alt);
    await counter("Change 1 of 2");
    assert.equal(readFileSync(file, "utf8"), `${lines.join("\n")}\n`);
    await press("Enter", ctrl);
    await check(`document.getElementById("review-bar").hidden`);
    const kept = edited.with(14, lines[14]);
    assert.equal(readFileSync(file, "utf8"), `${kept.join("\n")}\n`);

    await workbench.evaluate(
      `document.querySelector('.node[data-path="calc.py"]').click()`,
    );
    const active = (path) =>
      check(
        `document.activeElement.matches('#tabs .tab.active') && document.activeElement.title === "${path}"`,
      );
    await check(
      `document.querySelector("#tabs .tab.active")?.title === "calc.py"`,
    );
    const titles = await workbench.evaluate(
      `[...document.querySelectorAll("#tabs .tab")].map(tab => tab.title)`,
    );
    const next = titles[(titles.indexOf("calc.py") + 1) % titles.length];
    await workbench.evaluate(
      `document.querySelector("#tabs .tab.active").focus()`,
    );
    await press("ArrowRight");
    await active(next);
    await press("ArrowLeft");
    await active("calc.py");
  },
);

test(
  "language navigation commands are discoverable from the command palette",
  { skip },
  async () => {
    await workbench.evaluate(
      `document.querySelector('[data-command="palette"]').click()`,
    );

    for (const label of [
      "Go to Definition",
      "Peek Definition",
      "Find References",
      "Rename Symbol",
      "Code Actions",
      "Format Document",
    ]) {
      await workbench.evaluate(`(() => {
        const input = document.getElementById("palette-input");
        input.value = ${JSON.stringify(label)};
        input.dispatchEvent(new Event("input", { bubbles: true }));
      })()`);
      const visible = await workbench.evaluate(
        `[...document.querySelectorAll("#palette-list li")].some((item) => item.textContent.includes(${JSON.stringify(label)}))`,
      );
      assert.equal(visible, true, label);
    }

    await workbench.evaluate(
      `document.querySelector("#palette .close-overlay")?.click()`,
    );
  },
);

test(
  "workspace search returns bounded matches from the active workspace",
  { skip },
  async () => {
    const results = await workbench.evaluate(
      `desktop.searchWorkspace("def add", 50)`,
    );
    assert.ok(
      results.some(
        (result) =>
          result.filepath === "calc.py" &&
          result.lineNumber === 1 &&
          result.text.includes("def add"),
      ),
      JSON.stringify(results),
    );
  },
);

test(
  "Problems view is discoverable and opens in the bottom panel",
  { skip },
  async () => {
    await workbench.evaluate(
      `document.querySelector('[data-command="palette"]').click()`,
    );
    await workbench.evaluate(`() => {
      const input = document.getElementById("palette-input");
      input.value = "Problems";
      input.dispatchEvent(new Event("input", { bubbles: true }));
    }`);
    for (let attempt = 0; attempt < 50; attempt++) {
      const ready = await workbench.evaluate(
        `!document.getElementById("palette").hidden &&
         [...document.querySelectorAll("#palette-list li")].some(
           (item) => item.textContent.includes("Problems"),
         )`,
      );
      if (ready) break;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    await workbench.evaluate(`(() => {
      const input = document.getElementById("palette-input");
      input.value = "Problems";
      input.dispatchEvent(new Event("input", { bubbles: true }));
      [...document.querySelectorAll("#palette-list li")]
        .find((item) => item.textContent.includes("Problems"))
        ?.click();
    })()`);
    assert.equal(
      await workbench.evaluate(
        `document.getElementById("panel-problems").hidden`,
      ),
      false,
    );
    assert.ok(
      await workbench.evaluate(
        `document.getElementById("problems-summary").textContent.length > 0`,
      ),
    );
  },
);

test(
  "editor Back and Forward commands are discoverable",
  { skip },
  async () => {
    for (const label of ["Back", "Forward"]) {
      await workbench.evaluate(
        `document.querySelector('[data-command="palette"]').click()`,
      );
      await workbench.evaluate(`() => {
        const input = document.getElementById("palette-input");
        input.value = ${JSON.stringify(label)};
        input.dispatchEvent(new Event("input", { bubbles: true }));
      }`);
      const visible = await workbench.evaluate(
        `[...document.querySelectorAll("#palette-list li")].some((item) => item.textContent.includes(${JSON.stringify(label)}))`,
      );
      assert.equal(visible, true, label);
      await workbench.evaluate(
        `document.querySelector("#palette-list li")?.click()`,
      );
    }
  },
);

test(
  "a second launch hands its folder to the running window and exits",
  { skip, timeout: 30000 },
  async () => {
    const third = join(root, "third");
    mkdirSync(third, { recursive: true });
    const second = relaunch(third);
    try {
      const [code] = await once(second, "exit");
      assert.equal(code, 0);
    } finally {
      second.kill("SIGKILL");
    }
    assert.ok(
      await waitFor(
        () =>
          workbench.evaluate(
            `document.getElementById("workspace-name").textContent === "third"`,
          ),
        15000,
      ),
    );
    await workbench.evaluate(
      `void desktop.projects().then(({ activeId }) => desktop.closeProject(activeId))`,
    );
  },
);
