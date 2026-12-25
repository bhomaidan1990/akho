import { spawn } from "node:child_process";
import { once } from "node:events";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { withAuditProcessLock } from "./processLock";

const directories: string[] = [];

function temporaryDirectory(): string {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "audit-lock-test-"));
  directories.push(directory);
  return directory;
}

afterEach(() => {
  for (const directory of directories.splice(0)) {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

describe("SQLite audit process lock", () => {
  it("serializes concurrent independent SQLite connections", async () => {
    const directory = temporaryDirectory();
    const order: string[] = [];

    const first = withAuditProcessLock(directory, async () => {
      order.push("first-enter");
      await new Promise((resolve) => setTimeout(resolve, 40));
      order.push("first-leave");
    });
    await new Promise((resolve) => setTimeout(resolve, 5));
    const second = withAuditProcessLock(directory, () => {
      order.push("second-enter");
    });

    await Promise.all([first, second]);
    expect(order).toEqual(["first-enter", "first-leave", "second-enter"]);
  });

  it("serializes concurrent writers across independent Node processes", async () => {
    const directory = temporaryDirectory();
    const stateFile = path.join(directory, "counter.txt");
    fs.writeFileSync(stateFile, "0");
    const moduleUrl = new URL("./processLock.ts", import.meta.url).href;
    const childSource = `
      import { readFileSync, writeFileSync } from "node:fs";
      import { withAuditProcessLock } from ${JSON.stringify(moduleUrl)};
      await withAuditProcessLock(process.env.AUDIT_LOCK_DIR, async () => {
        const current = Number(readFileSync(process.env.AUDIT_LOCK_STATE, "utf8"));
        await new Promise((resolve) => setTimeout(resolve, 25));
        writeFileSync(process.env.AUDIT_LOCK_STATE, String(current + 1));
      });
    `;

    const children = Array.from(
      { length: 4 },
      () =>
        new Promise<void>((resolve, reject) => {
          const child = spawn(
            process.execPath,
            [
              "--experimental-strip-types",
              "--input-type=module",
              "-e",
              childSource,
            ],
            {
              cwd: process.cwd(),
              env: {
                ...process.env,
                AUDIT_LOCK_DIR: directory,
                AUDIT_LOCK_STATE: stateFile,
              },
              stdio: ["ignore", "ignore", "pipe"],
            },
          );
          let stderr = "";
          child.stderr.setEncoding("utf8");
          child.stderr.on("data", (chunk: string) => {
            stderr += chunk;
          });
          child.once("error", reject);
          child.once("close", (code) => {
            if (code === 0) resolve();
            else
              reject(new Error(`Audit lock child exited ${code}: ${stderr}`));
          });
        }),
    );

    await Promise.all(children);
    expect(fs.readFileSync(stateFile, "utf8")).toBe("4");
  });

  it("recovers automatically when a writer process crashes in a transaction", async () => {
    const directory = temporaryDirectory();
    const lockPath = path.join(directory, ".writer-lock.sqlite");
    const childSource = `
      import { open } from "sqlite";
      import sqlite3 from "@vscode/sqlite3";
      const db = await open({ filename: ${JSON.stringify(lockPath)}, driver: sqlite3.Database });
      await db.exec("PRAGMA busy_timeout = 10000;");
      await db.exec("PRAGMA journal_mode = DELETE;");
      await db.exec("BEGIN IMMEDIATE;");
      process.stdout.write("LOCKED\\n");
      setInterval(() => {}, 1000);
    `;
    const child = spawn(
      process.execPath,
      ["--input-type=module", "-e", childSource],
      { cwd: process.cwd(), stdio: ["ignore", "pipe", "pipe"] },
    );

    let output = "";
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      output += chunk;
    });
    const deadline = Date.now() + 10_000;
    while (!output.includes("LOCKED") && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    expect(output).toContain("LOCKED");

    child.kill("SIGKILL");
    await once(child, "close");

    let acquired = false;
    await withAuditProcessLock(directory, () => {
      acquired = true;
    });
    expect(acquired).toBe(true);
  });

  it("fails closed when the lock database path is a symlink", async () => {
    const directory = temporaryDirectory();
    const target = path.join(directory, "elsewhere.sqlite");
    fs.writeFileSync(target, "");
    fs.symlinkSync(target, path.join(directory, ".writer-lock.sqlite"));

    await expect(
      withAuditProcessLock(directory, () => undefined),
    ).rejects.toThrow(/trusted regular file/);
  });
});
