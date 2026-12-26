/**
 * Deny-path tests for workspaceFsPolicy (ADR-01 / PR-1.1).
 *
 * Lightweight by design: `node --test` with Node's type stripping, no
 * build/Electron/Ollama. Run: `npm run test:security` in desktop.
 *
 * The adversarial corpus below is checked in deliberately: POSIX cases run
 * against the real policy on a temp fixture (real symlinks, junctions on
 * Windows), Windows cases are documented here and exercised against the
 * policy's pure lexical helpers (containment / malformed / sensitive) so
 * they run on any host.
 */
import assert from "node:assert/strict";
import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import { pathToFileURL } from "node:url";

import {
  createWorkspaceFsPolicy,
  lexicalContainmentReason,
  sensitivePathReason,
  WorkspaceFsPolicyError,
  type FsIntent,
  type WorkspaceFsPolicy,
  type WorkspaceFsPolicyAuditEvent,
} from "../src/security/workspaceFsPolicy.ts";

let base: string;
let ws: string;
let outside: string;
let continueHome: string;
let policy: WorkspaceFsPolicy;
let denials: WorkspaceFsPolicyAuditEvent[];
const originalGlobalDir = process.env.CONTINUE_GLOBAL_DIR;

before(() => {
  base = mkdtempSync(path.join(tmpdir(), "ws-fs-policy-"));
  ws = path.join(base, "ws");
  outside = path.join(base, "outside");
  continueHome = path.join(base, "continue-home");
  process.env.CONTINUE_GLOBAL_DIR = continueHome;
  for (const dir of [
    path.join(ws, "src"),
    path.join(ws, ".git"),
    path.join(ws, "node_modules", "pkg"),
    path.join(ws, ".aws"),
    outside,
    path.join(continueHome, "rules"),
  ]) {
    mkdirSync(dir, { recursive: true });
  }
  writeFileSync(path.join(ws, "src", "index.ts"), "export {};\n");
  writeFileSync(path.join(ws, ".env"), "SECRET=1\n");
  writeFileSync(path.join(ws, ".env.example"), "SECRET=\n");
  writeFileSync(path.join(ws, ".git", "config"), "[remote]\n");
  writeFileSync(path.join(ws, ".gitignore"), "dist\n");
  writeFileSync(path.join(ws, "node_modules", "pkg", "index.js"), "");
  writeFileSync(path.join(ws, ".aws", "credentials"), "key\n");
  writeFileSync(path.join(outside, "secret.txt"), "outside\n");
  writeFileSync(path.join(continueHome, "config.yaml"), "name: x\n");
  writeFileSync(path.join(continueHome, "app-config.yaml"), "name: x\n");
  writeFileSync(path.join(continueHome, ".env"), "KEY=1\n");
  writeFileSync(path.join(continueHome, "trustedMcpServers.json"), "{}\n");
  writeFileSync(path.join(continueHome, "rules", "r.md"), "rule\n");
  symlinkSync(path.join(ws, "src"), path.join(ws, "link-in"), "junction");
  symlinkSync(outside, path.join(ws, "link-out"), "junction");
  symlinkSync(path.join(outside, "secret.txt"), path.join(ws, "file-link-out"));
  symlinkSync(path.join(ws, ".env"), path.join(ws, "innocent-link"));
  symlinkSync(
    path.join(continueHome, "config.yaml"),
    path.join(ws, "config-link"),
  );
  denials = [];
  policy = createWorkspaceFsPolicy({
    workspaceRoot: ws,
    readOnlyRoots: [continueHome],
    onDeny: (event) => denials.push(event),
  });
});

after(() => {
  if (originalGlobalDir === undefined) delete process.env.CONTINUE_GLOBAL_DIR;
  else process.env.CONTINUE_GLOBAL_DIR = originalGlobalDir;
  rmSync(base, { recursive: true, force: true });
});

function expand(target: string): string {
  return target
    .replaceAll("{WS}", ws)
    .replaceAll("{OUT}", outside)
    .replaceAll("{CONT}", continueHome);
}

interface CorpusCase {
  name: string;
  target: string;
  intent: FsIntent;
  expect: "allow" | "deny";
}

/** POSIX adversarial corpus, run against the real policy + fixture. */
const POSIX_CORPUS: CorpusCase[] = [
  {
    name: "relative inside",
    target: "src/index.ts",
    intent: "read",
    expect: "allow",
  },
  {
    name: "absolute inside",
    target: "{WS}/src/index.ts",
    intent: "read",
    expect: "allow",
  },
  { name: "workspace root list", target: ".", intent: "list", expect: "allow" },
  {
    name: "dot-dot escape",
    target: "../outside/secret.txt",
    intent: "read",
    expect: "deny",
  },
  {
    name: "nested dot-dot escape",
    target: "src/../../outside/secret.txt",
    intent: "read",
    expect: "deny",
  },
  {
    name: "absolute outside",
    target: "{OUT}/secret.txt",
    intent: "read",
    expect: "deny",
  },
  {
    name: "absolute /etc/passwd",
    target: "/etc/passwd",
    intent: "read",
    expect: "deny",
  },
  {
    name: "symlink dir out (read)",
    target: "link-out/secret.txt",
    intent: "read",
    expect: "deny",
  },
  {
    name: "symlink dir out (list)",
    target: "link-out",
    intent: "list",
    expect: "deny",
  },
  {
    name: "symlink file out",
    target: "file-link-out",
    intent: "read",
    expect: "deny",
  },
  {
    name: "symlink in stays allowed",
    target: "link-in/index.ts",
    intent: "read",
    expect: "allow",
  },
  {
    name: "create under symlinked-out parent",
    target: "link-out/new.txt",
    intent: "write",
    expect: "deny",
  },
  {
    name: "create new file inside",
    target: "src/new-file.ts",
    intent: "write",
    expect: "allow",
  },
  {
    name: "write existing inside",
    target: "src/index.ts",
    intent: "write",
    expect: "allow",
  },
  { name: ".env read", target: ".env", intent: "read", expect: "deny" },
  { name: ".env write", target: ".env", intent: "write", expect: "deny" },
  {
    name: ".env.local create",
    target: ".env.local",
    intent: "write",
    expect: "deny",
  },
  {
    name: "nested .env create",
    target: "src/.env",
    intent: "write",
    expect: "deny",
  },
  {
    name: ".env.example allowed",
    target: ".env.example",
    intent: "read",
    expect: "allow",
  },
  {
    name: "symlink landing on .env",
    target: "innocent-link",
    intent: "read",
    expect: "deny",
  },
  {
    name: ".git/config",
    target: ".git/config",
    intent: "read",
    expect: "deny",
  },
  {
    name: ".gitignore allowed",
    target: ".gitignore",
    intent: "read",
    expect: "allow",
  },
  {
    name: ".aws/credentials",
    target: ".aws/credentials",
    intent: "read",
    expect: "deny",
  },
  {
    name: "key material create",
    target: "src/id_rsa",
    intent: "write",
    expect: "deny",
  },
  { name: "pem create", target: "cert.pem", intent: "write", expect: "deny" },
  {
    name: "case-insensitive .ENV",
    target: ".ENV",
    intent: "read",
    expect: "deny",
  },
  {
    name: "node_modules read allowed (NodeIde)",
    target: "node_modules/pkg/index.js",
    intent: "read",
    expect: "allow",
  },
  {
    name: "node_modules write denied",
    target: "node_modules/pkg/index.js",
    intent: "write",
    expect: "deny",
  },
  {
    name: "~/.continue rules read",
    target: "{CONT}/rules/r.md",
    intent: "read",
    expect: "allow",
  },
  {
    name: "~/.continue assistant named config.yaml read",
    target: "{CONT}/assistants/config.yaml",
    intent: "read",
    expect: "allow",
  },
  ...[
    "app-config.yaml",
    "config.yaml",
    "config.json",
    "config.ts",
    "out/config.js",
    ".configs/host/config.json",
    "sessions/sessions.json",
    "index/globalContext.json",
    "audit/browser-events-v2.jsonl",
    "dev_data/0.2.0/chatInteraction.jsonl",
    "logs/prompt.log",
  ].map((file): CorpusCase => ({
    name: `~/.continue private ${file} denied`,
    target: `{CONT}/${file}`,
    intent: "read",
    expect: "deny",
  })),
  {
    name: "~/.continue sessions list denied",
    target: "{CONT}/sessions",
    intent: "list",
    expect: "deny",
  },
  {
    name: "workspace config.yaml read",
    target: "config.yaml",
    intent: "read",
    expect: "allow",
  },
  {
    name: "~/.continue rules list",
    target: "{CONT}/rules",
    intent: "list",
    expect: "allow",
  },
  {
    name: "~/.continue config write denied (read-only root)",
    target: "{CONT}/config.yaml",
    intent: "write",
    expect: "deny",
  },
  {
    name: "~/.continue .env denied despite allowlist",
    target: "{CONT}/.env",
    intent: "read",
    expect: "deny",
  },
  {
    name: "~/.continue trustedMcpServers denied",
    target: "{CONT}/trustedMcpServers.json",
    intent: "read",
    expect: "deny",
  },
  {
    name: "permission audit log denied",
    target: "audit/permission-audit.jsonl",
    intent: "read",
    expect: "deny",
  },
  {
    name: "~/.continue permission audit log denied",
    target: "{CONT}/audit/permission-audit.jsonl",
    intent: "read",
    expect: "deny",
  },
  {
    name: "delete workspace root",
    target: ".",
    intent: "delete",
    expect: "deny",
  },
  {
    name: "delete inside",
    target: "src/index.ts",
    intent: "delete",
    expect: "allow",
  },
  { name: "empty path", target: "", intent: "read", expect: "deny" },
  {
    name: "NUL byte",
    target: "src/index.ts\0.png",
    intent: "read",
    expect: "deny",
  },
  {
    name: "https URI",
    target: "https://example.com/x",
    intent: "read",
    expect: "deny",
  },
];

for (const corpusCase of POSIX_CORPUS) {
  test(`corpus: ${corpusCase.name}`, () => {
    const target = expand(corpusCase.target);
    if (corpusCase.expect === "allow") {
      assert.doesNotThrow(() => policy.authorize(target, corpusCase.intent));
    } else {
      assert.throws(
        () => policy.authorize(target, corpusCase.intent),
        WorkspaceFsPolicyError,
      );
    }
  });
}

test("file: URI inside allowed, encoded traversal denied", () => {
  assert.doesNotThrow(() =>
    policy.authorize(
      pathToFileURL(path.join(ws, "src", "index.ts")).href,
      "read",
    ),
  );
  const encoded =
    pathToFileURL(path.join(ws, "src")).href +
    "/%2e%2e/%2e%2e/outside/secret.txt";
  assert.throws(
    () => policy.authorize(encoded, "read"),
    WorkspaceFsPolicyError,
  );
});

test("default denial log dedupes identical denials", () => {
  const logged: string[] = [];
  const originalWarn = console.warn;
  console.warn = (...args: unknown[]) => logged.push(args.join(" "));
  try {
    const quiet = createWorkspaceFsPolicy({ workspaceRoot: ws });
    const secret = path.join(outside, "secret.txt");
    for (let i = 0; i < 3; i++) {
      assert.throws(
        () => quiet.authorize(secret, "read"),
        WorkspaceFsPolicyError,
      );
    }
    assert.throws(
      () => quiet.authorize(path.join(outside, "other.txt"), "read"),
      WorkspaceFsPolicyError,
    );
  } finally {
    console.warn = originalWarn;
  }
  assert.equal(logged.length, 2);
});

test("unknown intent denied", () => {
  assert.throws(
    () => policy.authorize("src/index.ts", "execute" as FsIntent),
    WorkspaceFsPolicyError,
  );
});

test("missing workspace root denies everything", () => {
  const orphan = createWorkspaceFsPolicy({
    workspaceRoot: path.join(base, "does-not-exist"),
    onDeny: () => {},
  });
  assert.throws(() => orphan.authorize("x.ts", "read"), WorkspaceFsPolicyError);
});

test("workbench variant denies node_modules reads and ~/.continue", () => {
  const workbench = createWorkspaceFsPolicy({
    workspaceRoot: ws,
    denySegments: ["node_modules"],
    onDeny: () => {},
  });
  assert.throws(
    () => workbench.authorize("node_modules/pkg/index.js", "read"),
    WorkspaceFsPolicyError,
  );
  assert.throws(
    () => workbench.authorize(path.join(continueHome, "config.yaml"), "read"),
    WorkspaceFsPolicyError,
  );
});

test("private global files stay denied through links and broader roots", () => {
  const broad = createWorkspaceFsPolicy({
    workspaceRoot: ws,
    readOnlyRoots: [continueHome, base],
    onDeny: () => undefined,
  });
  assert.throws(
    () => broad.authorize(path.join(continueHome, "config.yaml"), "read"),
    WorkspaceFsPolicyError,
  );
  assert.throws(
    () => broad.authorize("config-link", "read"),
    WorkspaceFsPolicyError,
  );
  assert.doesNotThrow(() =>
    broad.authorize(path.join(outside, "config.yaml"), "read"),
  );
});

test("a read-only root added after creation is honored", () => {
  const readOnlyRoots: string[] = [];
  const growing = createWorkspaceFsPolicy({
    workspaceRoot: ws,
    readOnlyRoots,
    onDeny: () => undefined,
  });
  const secret = path.join(outside, "secret.txt");
  assert.throws(
    () => growing.authorize(secret, "read"),
    WorkspaceFsPolicyError,
  );
  readOnlyRoots.push(outside);
  growing.authorize(secret, "read");
  growing.authorize(outside, "list");
  assert.throws(
    () => growing.authorize(secret, "write"),
    WorkspaceFsPolicyError,
  );
});

test("missing registered read-only root probes authorize without a denial", () => {
  // Regression: ~/.agents/skills is registered read-only for skill
  // discovery but often does not exist. It used to canonicalize to null,
  // be filtered out, and every existence probe was denied + audit-logged
  // as "outside every registered root" on each config load.
  const missingRoot = path.join(base, "agents", "skills");
  const events: WorkspaceFsPolicyAuditEvent[] = [];
  const optional = createWorkspaceFsPolicy({
    workspaceRoot: ws,
    readOnlyRoots: [missingRoot],
    onDeny: (event) => events.push(event),
  });
  // The root itself and paths under it authorize for read/list; the
  // caller's I/O then reports ENOENT (see safeFs tests), so fileExists
  // returns false with no denial/audit entry.
  optional.authorize(missingRoot, "read");
  optional.authorize(missingRoot, "list");
  optional.authorize(path.join(missingRoot, "some-skill", "SKILL.md"), "read");
  optional.authorize(
    pathToFileURL(path.join(missingRoot, "some-skill")).href,
    "list",
  );
  assert.equal(events.length, 0);
  // Writes/deletes and sensitive paths under the missing root are still
  // denied and audited, exactly as under an existing read-only root.
  for (const [target, intent] of [
    [path.join(missingRoot, "x.md"), "write"],
    [missingRoot, "delete"],
    [path.join(missingRoot, ".env"), "read"],
    [path.join(missingRoot, ".ssh", "id_rsa"), "read"],
    // Traversal out of the missing root to an existing outside file.
    [path.join(missingRoot, "..", "..", "outside", "secret.txt"), "read"],
  ] as const) {
    assert.throws(
      () => optional.authorize(target, intent),
      WorkspaceFsPolicyError,
      `${intent} ${target}`,
    );
  }
  assert.equal(events.length, 5);
});

test("existing and missing paths outside every root are both denied and audited", () => {
  // No pre-policy existence probe: the policy must not distinguish
  // existing from missing outside paths, and both stay audit-visible.
  const events: WorkspaceFsPolicyAuditEvent[] = [];
  const strict = createWorkspaceFsPolicy({
    workspaceRoot: ws,
    readOnlyRoots: [path.join(base, "agents", "skills")],
    onDeny: (event) => events.push(event),
  });
  for (const target of [
    path.join(outside, "secret.txt"), // exists
    path.join(outside, "does-not-exist.txt"), // missing
    path.join(base, ".ssh", "id_rsa"), // missing, sensitive, unregistered
  ]) {
    assert.throws(
      () => strict.authorize(target, "read"),
      WorkspaceFsPolicyError,
      target,
    );
  }
  assert.equal(events.length, 3);
  assert.ok(events.every((event) => event.intent === "read"));
});

test("dangling-symlink read-only root reads as absent, target not followed", () => {
  if (process.platform === "win32") return;
  const dangling = path.join(base, "dangling-skills");
  symlinkSync(path.join(base, "no-such-target"), dangling);
  const events: WorkspaceFsPolicyAuditEvent[] = [];
  const optional = createWorkspaceFsPolicy({
    workspaceRoot: ws,
    readOnlyRoots: [dangling],
    onDeny: (event) => events.push(event),
  });
  // Authorizes at the link's own location (never the missing target);
  // stat/open then fails, so existence probes return false. The boolean
  // probe API cannot distinguish this from a plain missing dir.
  const authorized = optional.authorize(dangling, "read");
  assert.ok(authorized.endsWith(`${path.sep}dangling-skills`));
  assert.ok(!authorized.includes("no-such-target"));
  assert.equal(events.length, 0);
});

test("malformed file: URI is a policy denial, not a raw throw", () => {
  const events: WorkspaceFsPolicyAuditEvent[] = [];
  const strict = createWorkspaceFsPolicy({
    workspaceRoot: ws,
    onDeny: (event) => events.push(event),
  });
  assert.throws(
    () => strict.authorize("file://remote-host/etc/passwd", "read"),
    WorkspaceFsPolicyError,
  );
  assert.equal(events.length, 1);
});

test("hidden entry names for listings", () => {
  for (const hidden of [
    ".git",
    "node_modules",
    ".env",
    ".env.local",
    "id_rsa",
    "cert.pem",
    ".aws",
  ]) {
    assert.equal(policy.isHiddenEntryName(hidden), true, hidden);
  }
  for (const visible of ["src", ".env.example", ".gitignore", "index.ts"]) {
    assert.equal(policy.isHiddenEntryName(visible), false, visible);
  }
});

test("denials are audit-logged with a path hash, never the path", () => {
  denials.length = 0;
  assert.throws(() => policy.authorize(".env", "read"), WorkspaceFsPolicyError);
  assert.equal(denials.length, 1);
  assert.equal(denials[0].intent, "read");
  assert.match(denials[0].pathHash, /^[0-9a-f]{64}$/);
  assert.ok(!JSON.stringify(denials[0]).includes(".env"));
});

/**
 * Documented Windows corpus. Exercised against the pure lexical helpers
 * (no Windows host needed); real junction/reparse-point canonicalization
 * on Windows hardware is NOT RUN and must be verified there.
 */
const WINDOWS_CORPUS: {
  name: string;
  root: string;
  target: string;
  expect: "allow" | "deny";
}[] = [
  { name: "inside", root: "C:\\ws", target: "src\\index.ts", expect: "allow" },
  {
    name: "dot-dot escape",
    root: "C:\\ws",
    target: "..\\outside\\secret.txt",
    expect: "deny",
  },
  {
    name: "absolute other drive",
    root: "C:\\ws",
    target: "D:\\secret.txt",
    expect: "deny",
  },
  {
    name: "drive-relative",
    root: "C:\\ws",
    target: "C:secret.txt",
    expect: "deny",
  },
  {
    name: "UNC escape",
    root: "C:\\ws",
    target: "\\\\server\\share\\secret.txt",
    expect: "deny",
  },
  {
    name: "forward-slash escape",
    root: "C:\\ws",
    target: "../outside/secret.txt",
    expect: "deny",
  },
  {
    name: "alternate data stream",
    root: "C:\\ws",
    target: "src\\index.ts:hidden",
    expect: "deny",
  },
  {
    name: "trailing dot segment",
    root: "C:\\ws",
    target: ".env.",
    expect: "deny",
  },
  {
    name: "trailing space segment",
    root: "C:\\ws",
    target: ".env ",
    expect: "deny",
  },
  {
    name: "reserved device name",
    root: "C:\\ws",
    target: "CON",
    expect: "deny",
  },
  {
    name: "case-insensitive .ENV",
    root: "C:\\ws",
    target: ".ENV",
    expect: "deny",
  },
  {
    name: ".git\\config",
    root: "C:\\ws",
    target: ".git\\config",
    expect: "deny",
  },
  { name: "id_rsa", root: "C:\\ws", target: "keys\\id_rsa", expect: "deny" },
];

for (const corpusCase of WINDOWS_CORPUS) {
  test(`windows corpus (lexical): ${corpusCase.name}`, () => {
    const reason =
      lexicalContainmentReason(corpusCase.root, corpusCase.target, "win32") ??
      sensitivePathReason(corpusCase.target, "win32");
    if (corpusCase.expect === "allow") {
      assert.equal(reason, null);
    } else {
      assert.notEqual(reason, null);
    }
  });
}
