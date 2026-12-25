import type { Usage } from "@continuedev/shared";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const enginePath = resolve(
  import.meta.dirname,
  "../../../desktop/out/engine.cjs",
);

export function startEngine(workspace: string, globalDir: string) {
  if (!existsSync(enginePath)) {
    throw new Error(
      "desktop/out/engine.cjs is missing. Run: npm run build:engine --prefix desktop",
    );
  }
  const child = spawn(process.execPath, [enginePath, workspace], {
    env: {
      PATH: process.env.PATH,
      NODE_ENV: "production",
      HOME: dirname(globalDir),
      USERPROFILE: dirname(globalDir),
      CONTINUE_GLOBAL_DIR: globalDir,
      CONTINUE_USER_DATA_DIR: join(globalDir, "user-data"),
    },
  });
  const usage: Usage[] = [];
  let stderr = "";
  let buffer = "";
  let failure: Error | undefined;
  let closing = false;
  let lastConfigUpdate = Date.now();

  const send = (message: object) => {
    if (!closing) child.stdin.write(`${JSON.stringify(message)}\r\n`);
  };

  child.stderr.on("data", (data) => {
    stderr = (stderr + String(data)).slice(-4000);
  });
  child.on("exit", (code) => {
    failure = new Error(`The engine exited with code ${code}.\n${stderr}`);
  });
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk: string) => {
    const lines = (buffer + chunk).split("\r\n");
    buffer = lines.pop()!;
    for (const line of lines.filter(Boolean)) {
      const message = JSON.parse(line);
      if (message.messageType === "llm/streamChat" && message.data?.done) {
        usage.push(
          message.data.content?.usage ?? {
            promptTokens: 0,
            completionTokens: 0,
          },
        );
      }
      if (message.messageType === "configUpdate") lastConfigUpdate = Date.now();
      if (message.messageType === "showToast") {
        send({ ...message, data: null });
        continue;
      }
      window.dispatchEvent(new MessageEvent("message", { data: message }));
    }
  });

  Object.assign(window, {
    isDesktopShell: true,
    workspacePaths: [pathToFileURL(workspace).href],
    vscode: { postMessage: send },
  });

  return {
    usage,
    configIsStable: () => Date.now() - lastConfigUpdate > 3000,
    assertRunning() {
      if (failure) throw failure;
    },
    async close() {
      closing = true;
      if (failure) return;
      const exited = once(child, "exit");
      child.kill();
      await exited;
    },
  };
}
