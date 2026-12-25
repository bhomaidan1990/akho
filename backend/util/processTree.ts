import { ChildProcess, execFile, execFileSync } from "node:child_process";

function listDescendants(rootPid: number): number[] {
  let table: string;
  try {
    table = execFileSync("ps", ["-A", "-o", "pid=,ppid="], {
      encoding: "utf8",
    });
  } catch {
    return [];
  }
  const rows = table
    .trim()
    .split("\n")
    .map((line) => line.trim().split(/\s+/).map(Number));
  const found = [rootPid];
  for (let index = 0; index < found.length; index++) {
    for (const [pid, parent] of rows) {
      if (parent === found[index]) found.push(pid);
    }
  }
  return found.slice(1);
}

function signalAll(pids: number[], signal: NodeJS.Signals) {
  for (const pid of pids) {
    try {
      process.kill(pid, signal);
    } catch {
      continue;
    }
  }
}

export function terminateProcessTree(child: ChildProcess): void {
  const running = child.exitCode === null && child.signalCode === null;
  if (running && child.pid && process.platform === "win32") {
    execFile(
      "taskkill",
      ["/pid", String(child.pid), "/T", "/F"],
      (error) => error && child.kill(),
    );
    return;
  }
  const descendants = running && child.pid ? listDescendants(child.pid) : [];
  signalAll(descendants, "SIGTERM");
  child.kill("SIGTERM");
  if (descendants.length) {
    setTimeout(() => signalAll(descendants, "SIGKILL"), 5_000);
  }
}
