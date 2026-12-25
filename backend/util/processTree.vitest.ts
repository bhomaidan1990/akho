import { ChildProcess, execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { afterEach, expect, it, vi } from "vitest";
import { terminateProcessTree } from "./processTree";

vi.mock("node:child_process", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:child_process")>()),
  execFile: vi.fn(),
}));

const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
afterEach(() => Object.defineProperty(process, "platform", platform));

it.skipIf(process.platform === "win32")(
  "terminates grandchildren along with the shell",
  async () => {
    const shell = spawn("sh", ["-c", "sleep 30 >/dev/null & echo $!; wait"]);
    const [line] = await once(shell.stdout, "data");
    const grandchild = Number(String(line).trim());

    terminateProcessTree(shell);

    await vi.waitFor(() =>
      expect(() => process.kill(grandchild, 0)).toThrow("ESRCH"),
    );
  },
);

it("leaves the Windows shell alive until taskkill has followed its tree", () => {
  Object.defineProperty(process, "platform", { ...platform, value: "win32" });
  const kill = vi.fn();
  const child = { pid: 42, exitCode: null, signalCode: null, kill };

  terminateProcessTree(child as unknown as ChildProcess);

  const [command, args, done] = vi.mocked(execFile).mock.calls[0] as any;
  expect([command, ...args]).toEqual(["taskkill", "/pid", "42", "/T", "/F"]);
  expect(kill).not.toHaveBeenCalled();
  done(null);
  expect(kill).not.toHaveBeenCalled();
  done(new Error("taskkill failed"));
  expect(kill).toHaveBeenCalledOnce();
});
