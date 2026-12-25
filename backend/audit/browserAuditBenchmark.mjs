import { statfsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import * as os from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { build } from "esbuild";

// Bundle the TypeScript audit store the same way the Desktop shell does.
// Node strip-types cannot resolve the backend .js specifiers or parameter
// properties, and the native SQLite driver stays external.
const backendDirectory = dirname(dirname(fileURLToPath(import.meta.url)));
const directory = await mkdtemp(
  join(os.tmpdir(), "continue-browser-audit-benchmark-"),
);
// The bundle must live under backend/ so the external native SQLite driver
// resolves from the workspace node_modules.
const bundleDirectory = await mkdtemp(
  join(backendDirectory, ".audit-benchmark-"),
);
try {
  const bundlePath = join(bundleDirectory, "browserAuditLog.bundle.cjs");
  await build({
    stdin: {
      contents: 'export { BrowserAuditLog } from "./audit/browserAuditLog.ts";',
      resolveDir: backendDirectory,
      loader: "ts",
    },
    bundle: true,
    platform: "node",
    format: "cjs",
    target: "node24",
    external: ["@vscode/sqlite3"],
    outfile: bundlePath,
    logLevel: "silent",
  });
  const { BrowserAuditLog } = (await import(pathToFileURL(bundlePath).href))
    .default;
  const log = new BrowserAuditLog(join(directory, "browser-events-v2.jsonl"));
  const samples = [];
  const count = 100;
  for (let index = 0; index < count; index += 1) {
    const started = process.hrtime.bigint();
    await log.append({
      timestamp: Date.now(),
      eventType: "request",
      installationId: "benchmark-installation",
      sessionId: "benchmark-session",
      workspaceId: "benchmark-workspace",
      agentRunId: "benchmark-run",
      origin: "https://example.com:443",
      tabId: index,
      actionType: "read-page",
      decisionSource: "broker",
      outcome: "completed",
      reasonCode: "none",
    });
    samples.push(Number(process.hrtime.bigint() - started) / 1_000_000);
  }

  samples.sort((left, right) => left - right);
  const percentile = (fraction) =>
    samples[Math.ceil(samples.length * fraction) - 1];
  const filesystem = statfsSync(directory);
  const result = {
    hostname: os.hostname(),
    platform: process.platform,
    release: os.release(),
    architecture: process.arch,
    cpu: os.cpus()[0]?.model ?? "unknown",
    filesystem: {
      type: "0x" + filesystem.type.toString(16),
      blockSize: filesystem.bsize,
    },
    sampleCount: samples.length,
    p50Ms: Number(percentile(0.5).toFixed(3)),
    p95Ms: Number(percentile(0.95).toFixed(3)),
    p99Ms: Number(percentile(0.99).toFixed(3)),
    maxMs: Number(samples.at(-1).toFixed(3)),
    targetP95Ms: 50,
    scope:
      "append plus fsync on this machine; a hosted runner result is not a substitute for the supported reference desktop",
  };
  process.stdout.write(JSON.stringify(result, null, 2) + "\n");
} finally {
  await rm(directory, { recursive: true, force: true });
  await rm(bundleDirectory, { recursive: true, force: true });
}
