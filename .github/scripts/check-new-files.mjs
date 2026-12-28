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

const CODE_FILE = /\.(?:ts|tsx|js|jsx|mjs|cjs)$/;

function fieldValue(body, name) {
  const match = body.match(new RegExp(`^[-*]?\\s*${name}:\\s*(.*)$`, "m"));
  return match ? match[1].trim() : null;
}

const isPlaceholder = (value) =>
  !value || value.length < 3 || PLACEHOLDER.test(value) || value[0] === "<";

function checkDiffDiscipline(body, diff, errors) {
  const need = (bad, message) => bad && errors.push(message);
  const skill = fieldValue(body, "Skill used");
  need(
    isPlaceholder(skill) || !skill.includes("/"),
    "Skill used: give name plus path, read it in full first.",
  );
  need(
    isPlaceholder(fieldValue(body, "Completion criterion")),
    "Completion criterion: state the checkable done condition.",
  );
  const budget = fieldValue(body, "Diff budget");
  const declared = isPlaceholder(budget) ? null : budget.match(/(\d+)\s+added/);
  need(
    !declared,
    'Diff budget: declare first, e.g. "2 files, 120 added lines".',
  );
  const lean = fieldValue(body, "Lean review");
  const removable = isPlaceholder(lean) ? null : lean.match(/\d+/);
  need(
    !removable,
    'Lean review: state lines removable, e.g. "0 lines removable".',
  );
  need(
    removable && Number(removable[0]) > 0,
    `Lean review: ${removable?.[0]} removable is not ready. Delete, retest, state 0.`,
  );
  const documentation = fieldValue(body, "Documentation requested by Belal");
  const documentationYes = /^yes$/i.test(documentation ?? "");
  need(
    !/^(yes|no)$/i.test(documentation ?? ""),
    "Documentation requested by Belal: yes or no, yes only if he asked.",
  );
  const linked =
    /\b(?:closes|fixes|resolves)\s+#\d+/i.test(body) ||
    (/\brefs\s+#\d+/i.test(body) &&
      !isPlaceholder(fieldValue(body, "Issue stays open because"))) ||
    !isPlaceholder(fieldValue(body, "No issue"));
  need(
    !linked,
    "Issue link: start with Closes #N per issue fully solved, or Refs #N " +
      "plus Issue stays open because: reason, or No issue: reason. " +
      "A bare #N mention is not a link.",
  );
  if (!diff) return;
  const docFix =
    " Delete it, or set Documentation requested by Belal: yes only if he asked.";
  let file = "";
  let commentRun = 0;
  let addedLines = 0;
  for (const line of diff.split("\n")) {
    if (line.startsWith("+++ b/")) {
      file = line.slice(6);
      commentRun = 0;
    } else if (line.startsWith("+") && !line.startsWith("+++")) {
      addedLines += 1;
      const text = line.slice(1).trim();
      const kind =
        !documentationYes &&
        CODE_FILE.test(file) &&
        (text.startsWith("/**")
          ? "JSDoc or docstring block"
          : text.startsWith("/*") && "block comment");
      if (kind) errors.push(`${file}: added ${kind}.${docFix}`);
      commentRun =
        !documentationYes && CODE_FILE.test(file) && text.startsWith("//")
          ? commentRun + 1
          : 0;
      if (commentRun === 3) {
        errors.push(`${file}: added run of 3 or more comment lines.${docFix}`);
      }
    } else {
      commentRun = 0;
    }
  }
  need(
    declared &&
      addedLines > 1.5 * Number(declared[1]) &&
      isPlaceholder(fieldValue(body, "Budget exceeded reason")),
    `Diff budget: ${addedLines} added lines exceeds 1.5 times the declared ` +
      `${declared?.[1]}. Trim or split, or state a Budget exceeded reason.`,
  );
}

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

export function checkNewFiles({
  body = "",
  addedFiles = [],
  diff = "",
  author = "",
  baseRef = "",
  headRef = "",
  sameRepository = false,
} = {}) {
  if (sameRepository && baseRef === "main" && headRef === "devel") {
    return { ok: true, errors: [] };
  }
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

  if (!/\[bot\]$/i.test(author)) {
    checkDiffDiscipline(body, diff, errors);
  }

  return { ok: errors.length === 0, errors };
}

function main(argv) {
  const args = {};
  for (let index = 0; index < argv.length; index += 2) {
    args[argv[index]] = argv[index + 1];
  }
  if (!args["--event"] || !args["--added-files"] || !args["--diff"]) {
    console.error(
      "usage: check-new-files.mjs --event <github-event.json> " +
        "--added-files <file> --diff <patch-file>",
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
    diff: readFileSync(args["--diff"], "utf8"),
    author: event.pull_request?.user?.login ?? "",
    baseRef: event.pull_request?.base?.ref ?? "",
    headRef: event.pull_request?.head?.ref ?? "",
    sameRepository:
      event.pull_request?.head?.repo?.full_name ===
      event.pull_request?.base?.repo?.full_name,
  });
  if (!result.ok) {
    console.error("New files check failed:");
    for (const error of result.errors) {
      console.error(`- ${error}`);
    }
    process.exit(1);
  }
  console.log(
    event.pull_request?.head?.repo?.full_name ===
      event.pull_request?.base?.repo?.full_name &&
      event.pull_request?.base?.ref === "main" &&
      event.pull_request?.head?.ref === "devel"
      ? "New files check passed: release promotion already gated on devel."
      : addedFiles.length === 0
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
