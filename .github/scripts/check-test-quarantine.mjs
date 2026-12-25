import { existsSync, readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import ts from "typescript";

const registryPath = "docs/quality/test-quarantine.json";
const registry = existsSync(registryPath)
  ? JSON.parse(readFileSync(registryPath, "utf8"))
  : [];
const entries = new Map();
for (const entry of registry) {
  if (entries.has(entry.id)) {
    throw new Error("Duplicate quarantine ID " + entry.id + ".");
  }
  entries.set(entry.id, entry);
}
const tracked = spawnSync(
  "git",
  ["ls-files", "--cached", "--others", "--exclude-standard", "-z"],
  { encoding: "utf8" },
);

if (tracked.status !== 0) {
  throw new Error(
    tracked.stderr || "Unable to list tracked and untracked files.",
  );
}

const today = new Date().toISOString().slice(0, 10);
const sourceExtensions = /\.(?:[cm]?[jt]sx?)$/;
const testPath =
  /(?:^|\/)(?:test|tests|__tests__|e2e)(?:\/|$)|\.(?:test|vitest|spec)\./;
const testFunctions = new Set(["describe", "it", "test", "suite"]);
const focusedAliases = new Set(["fit", "fdescribe"]);
const skippedAliases = new Set(["xdescribe", "xit", "xtest"]);

function classify(node) {
  if (!ts.isCallExpression(node)) return undefined;
  const modifiers = new Set();
  let callee = node.expression;
  while (!ts.isIdentifier(callee)) {
    if (ts.isPropertyAccessExpression(callee)) {
      modifiers.add(callee.name.text);
      callee = callee.expression;
    } else if (ts.isCallExpression(callee)) {
      if (ts.isPropertyAccessExpression(callee.expression)) {
        const condition = callee.arguments[0]?.kind;
        const name = callee.expression.name.text;
        if (
          (name === "skipIf" && condition === ts.SyntaxKind.TrueKeyword) ||
          (name === "runIf" && condition === ts.SyntaxKind.FalseKeyword)
        ) {
          modifiers.add("skip");
        }
      }
      callee = callee.expression;
    } else if (ts.isTaggedTemplateExpression(callee)) {
      callee = callee.tag;
    } else {
      return undefined;
    }
  }
  const isTest = testFunctions.has(callee.text);
  if (focusedAliases.has(callee.text) || (isTest && modifiers.has("only"))) {
    return "focused";
  }
  if (
    skippedAliases.has(callee.text) ||
    (isTest && (modifiers.has("skip") || modifiers.has("todo")))
  ) {
    return "skipped";
  }
  return undefined;
}

function disabledTests(path, text) {
  const source = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true);
  const found = [];
  const visit = (node, insideCallee) => {
    const kind = insideCallee ? undefined : classify(node);
    if (kind) {
      found.push({
        kind,
        line: source.getLineAndCharacterOfPosition(node.getStart()).line,
        signature:
          node.expression.getText().replace(/\s+/g, "") +
          "(" +
          (node.arguments[0]?.getText() ?? ""),
      });
    }
    ts.forEachChild(node, (child) =>
      visit(child, Boolean(kind) && child === node.expression),
    );
  };
  visit(source, false);
  return found;
}

const seen = new Set();

for (const path of tracked.stdout.split("\0").filter(Boolean)) {
  if (!sourceExtensions.test(path) || !testPath.test(path)) {
    continue;
  }

  const text = readFileSync(path, "utf8");
  const lines = text.split(/\r?\n/);
  for (const { kind, line: index, signature } of disabledTests(path, text)) {
    if (kind === "focused") {
      throw new Error(
        path + ":" + (index + 1) + " contains a focused test; remove .only.",
      );
    }

    const marker = lines
      .slice(Math.max(0, index - 2), index)
      .map((value) =>
        value.match(/^\s*\/\/\s*test-quarantine:\s*([a-z0-9-]+)\s*$/),
      )
      .find(Boolean)?.[1];

    if (!marker || !entries.has(marker)) {
      throw new Error(
        path +
          ":" +
          (index + 1) +
          " contains an unregistered skipped test. Add an approved quarantine entry and adjacent marker.",
      );
    }

    const entry = entries.get(marker);
    if (entry.path !== path || !signature.includes(entry.selector)) {
      throw new Error(
        "Quarantine " +
          marker +
          " does not match the skipped test at " +
          path +
          ":" +
          (index + 1) +
          ".",
      );
    }
    if (entry.expires < today) {
      throw new Error(
        "Quarantine " + marker + " expired on " + entry.expires + ".",
      );
    }
    seen.add(marker);
  }
}

for (const [id, entry] of entries) {
  const validExpiry =
    typeof entry.expires === "string" &&
    /^\d{4}-\d{2}-\d{2}$/.test(entry.expires) &&
    !Number.isNaN(Date.parse(entry.expires)) &&
    new Date(entry.expires).toISOString().slice(0, 10) === entry.expires;
  const validIssue =
    typeof entry.issue === "string" &&
    (/^#\d+$/.test(entry.issue) ||
      /^https:\/\/github\.com\/[^/]+\/[^/]+\/issues\/\d+$/.test(entry.issue));
  const validOwner =
    typeof entry.owner === "string" && /^@?[A-Za-z0-9-]+$/.test(entry.owner);
  if (
    !validOwner ||
    !validIssue ||
    typeof entry.reason !== "string" ||
    entry.reason.trim().length < 20 ||
    !validExpiry
  ) {
    throw new Error(
      "Quarantine " +
        id +
        " must have a GitHub owner, linked issue, concrete reason and ISO expiry.",
    );
  }
  if (!seen.has(id)) {
    throw new Error(
      "Quarantine " +
        id +
        " has no matching skipped test; remove stale metadata.",
    );
  }
}

console.log(
  "Test quarantine policy passed: " + seen.size + " registered quarantine(s).",
);
