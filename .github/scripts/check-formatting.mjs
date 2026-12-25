import { spawnSync } from "node:child_process";

const result = spawnSync("npm", ["run", "format:check"], {
  encoding: "utf8",
  stdio: "inherit",
});

if (result.error) {
  throw result.error;
}
if (result.status !== 0) {
  process.exit(result.status ?? 1);
}
