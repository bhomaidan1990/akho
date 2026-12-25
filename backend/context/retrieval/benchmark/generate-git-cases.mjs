import { execFileSync } from "node:child_process";
import { writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

function git(args, cwd) {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trimEnd();
}

function parseArgs(args) {
  const options = {
    repo: process.cwd(),
    limit: 120,
    range: undefined,
    output: undefined,
  };

  for (let index = 0; index < args.length; index += 1) {
    const argument = args[index];
    const value = args[index + 1];

    if (argument === "--repo" && value) {
      options.repo = resolve(value);
      index += 1;
    } else if (argument === "--limit" && value) {
      options.limit = Number(value);
      index += 1;
    } else if (argument === "--range" && value) {
      options.range = value;
      index += 1;
    } else if (argument === "--output" && value) {
      options.output = resolve(value);
      index += 1;
    } else {
      throw new Error("Unknown or incomplete argument: " + argument);
    }
  }

  if (!Number.isInteger(options.limit) || options.limit < 1) {
    throw new Error("--limit must be a positive integer.");
  }

  return options;
}

export function generateGitBenchmarkCases({ repo, limit = 120, range }) {
  const logArguments = ["log", "--no-merges", "--format=%H%x09%s"];
  if (range) {
    logArguments.push(range);
  }
  logArguments.push("-n", String(limit));

  const log = git(logArguments, repo);
  const commits = log
    .split("\n")
    .filter(Boolean)
    .map((line) => {
      const separator = line.indexOf("\t");
      if (separator < 0) {
        return undefined;
      }
      return {
        commit: line.slice(0, separator),
        query: line.slice(separator + 1).trim(),
      };
    })
    .filter((item) => item && item.query);

  const cases = [];
  for (const item of commits) {
    const changedPaths = git(
      [
        "diff-tree",
        "--root",
        "--no-commit-id",
        "--name-only",
        "-r",
        item.commit,
      ],
      repo,
    )
      .split("\n")
      .map((path) => path.trim())
      .filter(Boolean);

    if (changedPaths.length === 0) {
      continue;
    }

    cases.push({
      commit: item.commit,
      query: item.query,
      taskType: "unclassified",
      expectedPaths: [...new Set(changedPaths)],
      baselinePaths: [],
      selectedPaths: [],
    });
  }

  return cases;
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  const cases = generateGitBenchmarkCases(options);
  if (cases.length === 0) {
    throw new Error("No non-merge commits with changed files were found.");
  }

  const jsonl = cases.map((item) => JSON.stringify(item)).join("\n") + "\n";
  if (options.output) {
    await writeFile(options.output, jsonl, "utf8");
    console.error(
      "Wrote " + cases.length + " ground-truth cases to " + options.output,
    );
  } else {
    process.stdout.write(jsonl);
  }
}

if (
  process.argv[1] &&
  pathToFileURL(resolve(process.argv[1])).href === import.meta.url
) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}
