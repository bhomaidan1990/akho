import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { FuseV1Options, getCurrentFuseWire } from "@electron/fuses";

import { connect, openCdp, waitFor } from "./cdp.mjs";

const appDir = join(dirname(fileURLToPath(import.meta.url)), "..");
const launcher = process.env.DESKTOP_EXECUTABLE
  ? [process.env.DESKTOP_EXECUTABLE]
  : [
      join(appDir, "node_modules", ".bin", "electron"),
      join(appDir, "out", "main.cjs"),
    ];

if (process.env.DESKTOP_EXECUTABLE) {
  test("packaged app ships the expected Electron fuses", async () => {
    const wire = await getCurrentFuseWire(process.env.DESKTOP_EXECUTABLE);

    assert.deepEqual(
      [
        wire[FuseV1Options.RunAsNode],
        wire[FuseV1Options.EnableNodeOptionsEnvironmentVariable],
        wire[FuseV1Options.EnableNodeCliInspectArguments],
        wire[FuseV1Options.OnlyLoadAppFromAsar],
      ].map((state) => String.fromCharCode(state)),
      ["1", "0", "0", "1"],
    );
  });
}

function hasXvfb() {
  try {
    execFileSync("which", ["xvfb-run"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

const windows = process.platform === "win32";
const headless = !windows && !process.env.DISPLAY;
const skip = headless && !hasXvfb() ? "needs a display or xvfb-run" : false;

test(
  "a run stopped by quitting the app resumes without repeating a step",
  { skip, timeout: 180_000 },
  async (t) => {
    const root = mkdtempSync(join(tmpdir(), "continue-resume-"));
    const workspace = join(root, "workspace");
    const globalDir = join(root, "global");
    const marker = join(workspace, "steps.txt");
    mkdirSync(workspace);
    mkdirSync(globalDir);
    const command = `node -e "require('fs').appendFileSync('steps.txt','once');setTimeout(()=>{},60000)"`;
    writeFileSync(
      join(globalDir, "config.yaml"),
      JSON.stringify({
        name: "resume-test",
        version: "0.0.1",
        schema: "v1",
        models: [
          {
            name: "chat",
            provider: "mock",
            model: "mock",
            roles: ["chat"],
            contextLength: 32768,
            capabilities: ["tool_use"],
            requestOptions: {
              extraBodyProperties: {
                chatStream: [
                  [
                    {
                      role: "assistant",
                      content: "",
                      toolCalls: [
                        {
                          id: "step",
                          type: "function",
                          function: {
                            name: "run_terminal_command",
                            arguments: JSON.stringify({
                              command,
                              waitForCompletion: true,
                            }),
                          },
                        },
                      ],
                    },
                  ],
                  [{ role: "assistant", content: "RUN FINISHED" }],
                ],
              },
            },
          },
        ],
      }),
    );

    let app;
    let output = "";
    const launch = async () => {
      const port = 9900 + Math.floor(Math.random() * 500);
      const [file, ...args] = [
        ...(headless ? ["xvfb-run", "-a"] : []),
        ...launcher,
        "--no-sandbox",
        `--remote-debugging-port=${port}`,
        `--user-data-dir=${join(root, "user-data")}`,
        workspace,
      ];
      const child = spawn(file, args, {
        env: { ...process.env, CONTINUE_GLOBAL_DIR: globalDir, HOME: root },
        stdio: ["ignore", "pipe", "pipe"],
        detached: true,
      });
      for (const stream of [child.stdout, child.stderr]) {
        stream.on("data", (data) => {
          output = (output + data).slice(-8000);
        });
      }
      app = { child, exited: once(child, "exit") };
      app.chat = await openCdp(
        await connect(port, "gui/index.html", () => output),
      );
    };
    t.after(async () => {
      app?.chat?.close();
      try {
        if (windows) {
          execFileSync("taskkill", ["/pid", String(app.child.pid), "/t", "/f"]);
        } else {
          process.kill(-app.child.pid, "SIGKILL");
        }
      } catch {}
      rmSync(root, {
        recursive: true,
        force: true,
        maxRetries: 20,
        retryDelay: 250,
      });
    });
    const until = async (check, timeout = 30_000) => {
      if (!(await waitFor(check, timeout))) {
        const page = await app.chat.evaluate("document.body.innerText");
        assert.fail(`${check}\n${page.slice(-3000)}\n${output}`);
      }
    };
    const shows = (text) => () =>
      app.chat.evaluate(
        `document.body.innerText.includes(${JSON.stringify(text)})`,
      );
    const click = async (selector) => {
      const element = `document.querySelector(${JSON.stringify(selector)})`;
      await until(() =>
        app.chat.evaluate(`!!${element} && !${element}.disabled`),
      );
      await app.chat.evaluate(`${element}.click()`);
    };

    await launch();
    await until(() =>
      app.chat.evaluate(
        `!!document.querySelector('[data-testid="editor-input-main"]')`,
      ),
    );
    await app.chat.evaluate(
      `document.querySelector('[data-testid="editor-input-main"]').focus()`,
    );
    await app.chat.call("Input.insertText", { text: "Run the step" });
    await click(
      '[data-testid="continue-input-box-main-editor-input"] [data-testid="submit-input-button"]',
    );
    await until(async () => {
      await app.chat.evaluate(
        `document.querySelector('[data-testid="accept-tool-call-button-step"]')?.click()`,
      );
      return existsSync(marker);
    });

    await app.chat.call("Browser.close").catch(() => {});
    await app.exited;
    app.chat.close();

    await launch();
    await until(shows("This run was interrupted before it finished."));
    await click('[aria-label="Interrupted run"] button');
    await until(shows("it is not known whether they finished"));
    await click('[aria-label^="Do not run again"]');
    await until(shows("RUN FINISHED"));
    assert.equal(readFileSync(marker, "utf8"), "once");
  },
);
