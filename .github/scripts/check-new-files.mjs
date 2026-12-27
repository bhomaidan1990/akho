#!/usr/bin/env node
// Gate rule and failure example live in AGENTS.md, No over-generated files.
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

// Listing exemptions only, never the docs/ ban: tests, snapshots, lockfiles.
const EXEMPT_PATTERNS = [
  /\.(test|spec|vitest)\.[a-z]+$/,
  /(^|\/)__snapshots__\/[^/]+\.snap$/,
  /(^|\/)(package-lock\.json|yarn\.lock|pnpm-lock\.yaml)$/,
];

// Allowed markdown locations; elsewhere listing is required, docs/ banned.
const ALLOWED_MARKDOWN_PATTERNS = [
  /(^|\/)README\.md$/,
  /^AGENTS\.md$/,
  /^desktop\/skills\/[^/]+\/[^/]+\.md$/,
  /^\.github\/(pull_request_template\.md|ISSUE_TEMPLATE\/[^/]+\.md)$/,
];

const PLACEHOLDER = /^(?:tbd|todo|n\/?a|none|pending|-+|\?+)$/i;

function normalize(file) {
  return String(file).trim().replace(/^\.\//, "");
}

function newFilesSection(body) {
  const match = body.match(/^##\s+New files\s*$/m);
  if (!match) {
    return null;
  }
  const rest = body.slice(match.index + match[0].length);
  const next = rest.search(/^##\s+/m);
  return next === -1 ? rest : rest.slice(0, next);
}

function listedRows(section) {
  const rows = new Map();
  for (const line of section.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("|")) {
      continue;
    }
    const cells = trimmed
      .replace(/^\|/, "")
      .replace(/\|$/, "")
      .split("|")
      .map((cell) => cell.trim());
    const path = normalize((cells[0] ?? "").replaceAll("`", ""));
    if (!path || /^file$/i.test(path) || /^-+$/.test(path)) {
      continue;
    }
    rows.set(path, cells);
  }
  return rows;
}

export function checkNewFiles({ body = "", addedFiles = [] } = {}) {
  const errors = [];
  const added = [...new Set(addedFiles.map(normalize).filter(Boolean))];
  const section = newFilesSection(body);
  const rows = section === null ? new Map() : listedRows(section);

  for (const file of added) {
    if (/(^|\/)docs\//.test(file)) {
      errors.push(
        `${file}: docs/ folders are banned. Delete it and put the ` +
          "content in the PR body, the issue, the SKILL.md it " +
          "describes, or an existing README.md or AGENTS.md.",
      );
      continue;
    }
    if (EXEMPT_PATTERNS.some((pattern) => pattern.test(file))) {
      continue;
    }
    const cells = rows.get(file);
    if (!cells) {
      const markdownNote =
        file.endsWith(".md") &&
        !ALLOWED_MARKDOWN_PATTERNS.some((pattern) => pattern.test(file))
          ? " It is also markdown outside the allowed locations " +
            "(README.md beside code, root AGENTS.md, " +
            "desktop/skills/<name>/*.md, GitHub templates)."
          : "";
      errors.push(
        `${file}: added file is not listed in the PR body "New files" ` +
          "table. Delete it, move its content into an existing file, " +
          "or list it as | `path` | consumer | why an existing file " +
          `is not enough |.${markdownNote}`,
      );
      continue;
    }
    const [, consumer = "", why = ""] = cells;
    if (
      cells.length < 3 ||
      PLACEHOLDER.test(consumer) ||
      PLACEHOLDER.test(why) ||
      consumer.length < 3 ||
      why.length < 3
    ) {
      errors.push(
        `${file}: "New files" row must name a real consumer and why ` +
          "an existing file is not enough, no placeholders. Delete " +
          "the file if it has no consumer.",
      );
    }
  }

  for (const path of rows.keys()) {
    if (!added.includes(path)) {
      errors.push(
        `${path}: listed in the PR body "New files" table but not ` +
          "added by this PR. Remove the stale row.",
      );
    }
  }

  return { ok: errors.length === 0, errors };
}

function main(argv) {
  const args = {};
  for (let index = 0; index < argv.length; index += 2) {
    args[argv[index]] = argv[index + 1];
  }
  if (!args["--event"] || !args["--added-files"]) {
    console.error(
      "usage: check-new-files.mjs --event <github-event.json> " +
        "--added-files <file>",
    );
    process.exit(2);
  }
  const event = JSON.parse(readFileSync(args["--event"], "utf8"));
  const addedFiles = readFileSync(args["--added-files"], "utf8")
    .split("\n")
    .filter(Boolean);
  const result = checkNewFiles({
    body: event.pull_request?.body ?? "",
    addedFiles,
  });
  if (!result.ok) {
    console.error("New files check failed:");
    for (const error of result.errors) {
      console.error(`- ${error}`);
    }
    process.exit(1);
  }
  console.log(
    addedFiles.length === 0
      ? "New files check passed: no files added."
      : "New files check passed: every added file lists its consumer.",
  );
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  main(process.argv.slice(2));
}
