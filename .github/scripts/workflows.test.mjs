import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { it } from "node:test";

const github = join(import.meta.dirname, "..");
const files = readdirSync(github, { recursive: true }).filter((file) =>
  /\.ya?ml$/.test(file),
);
const read = (file) => readFileSync(join(github, file), "utf8");

it("pins every third-party action to a commit", () => {
  const unpinned = files.flatMap((file) =>
    [...read(file).matchAll(/uses:\s+(\S+)/g)]
      .map((match) => match[1])
      .filter((use) => !use.startsWith("./") && !/@[0-9a-f]{40}$/.test(use))
      .map((use) => `${file}: ${use}`),
  );
  assert.deepEqual(unpinned, []);
});

it("does not keep checkout credentials unless a later git call needs them", () => {
  for (const file of files) {
    if (file.endsWith("desktop-tag-guard.yml")) continue;
    const checkouts = read(file).split("actions/checkout@").slice(1);
    for (const checkout of checkouts) {
      assert.match(
        checkout.split(/\n\s*- /)[0],
        /persist-credentials: false/,
        file,
      );
    }
  }
});

it("publishes checksums and provenance with a release", () => {
  const release = read("workflows/desktop-release.yml");
  assert.match(release, /sha256sum .*> SHA256SUMS/);
  assert.match(release, /attest-build-provenance@[0-9a-f]{40}/);
  assert.match(release, /dist\/SHA256SUMS/);
});

// CI gating contract: feature PRs to devel run only necessary jobs, pushes
// to devel and PRs to main run the full suite, labels force extra jobs, and
// packaging stays on main unless ci:package is present. The fragment
// assertions tie the truth table below to the actual workflow expressions.
const prChecks = read("workflows/pr-checks.yaml");
const desktopRelease = read("workflows/desktop-release.yml");

const jobBlock = (text, job) => {
  const start = text.indexOf(`\n  ${job}:\n`);
  assert.notEqual(start, -1, `missing job ${job}`);
  const rest = text.slice(start + 1);
  const next = rest.slice(1).search(/\n  [a-z][a-z-]*:\n/);
  return next === -1 ? rest : rest.slice(0, next + 1);
};

const fullCi =
  "github.event_name == 'push' || github.base_ref == 'main' || " +
  "(github.event_name == 'pull_request' && " +
  "contains(github.event.pull_request.labels.*.name, 'ci:full'))";
const labelGate = (label) =>
  "(github.event_name == 'pull_request' && " +
  `contains(github.event.pull_request.labels.*.name, '${label}'))`;

it("reruns CI when a ci label is added or removed", () => {
  assert.match(
    desktopRelease,
    /types: \[opened, synchronize, reopened, labeled, unlabeled\]/,
  );
  // edited reruns pr-checks so a PR body fix needs no new push.
  assert.match(
    prChecks,
    /types: \[opened, synchronize, reopened, labeled, unlabeled, edited\]/,
  );
  assert.match(prChecks, /cancel-in-progress: true/);
  // A paths filter would block labeled reruns for non-matching PRs.
  assert.doesNotMatch(desktopRelease.split("\njobs:")[0], /^\s+paths:/m);
});

it("classifies changed areas without a third-party action", () => {
  const changes = jobBlock(prChecks, "changes");
  for (const output of [
    "backend",
    "frontend",
    "desktop",
    "browser",
    "deps",
    "ci",
  ]) {
    assert.match(changes, new RegExp(`${output}: \\$\\{\\{ steps\\.filter`));
  }
  assert.match(changes, /backend\/\* \| shared\/\*/);
  assert.match(changes, /browser-extension\/\*/);
  assert.match(changes, /\*\/package-lock\.json/);
  assert.doesNotMatch(prChecks, /uses:.*paths-filter/);
});

it("gates expensive jobs behind full CI, paths, or labels", () => {
  const gates = {
    "dependency-security-audit": [
      fullCi,
      labelGate("ci:audit"),
      "needs.changes.outputs.deps == 'true'",
    ],
    "backend-vitest": [fullCi, "needs.changes.outputs.backend == 'true'"],
    "backend-jest": [fullCi, "needs.changes.outputs.backend == 'true'"],
    "shared-tests": [
      fullCi,
      "needs.changes.outputs.backend == 'true'",
      "needs.changes.outputs.frontend == 'true'",
      "needs.changes.outputs.desktop == 'true'",
    ],
    "frontend-chat": [fullCi, "needs.changes.outputs.frontend == 'true'"],
    "frontend-editor": [fullCi, "needs.changes.outputs.frontend == 'true'"],
    "desktop-tests": [fullCi, labelGate("ci:desktop")],
    "browser-extension-tests": [fullCi, labelGate("ci:browser")],
  };
  for (const [job, fragments] of Object.entries(gates)) {
    const block = jobBlock(prChecks, job);
    assert.match(block, /\n    if: >-\n/, job);
    for (const fragment of fragments) {
      assert.ok(block.includes(fragment), `${job} missing: ${fragment}`);
    }
  }
  for (const job of ["formatting", "core-checks", "changes"]) {
    assert.doesNotMatch(jobBlock(prChecks, job), /\n    if:/, job);
  }
  const coverage = jobBlock(prChecks, "coverage-report");
  assert.match(coverage, /always\(\) &&/);
  for (const need of [
    "backend-vitest",
    "backend-jest",
    "frontend-chat",
    "shared-tests",
  ]) {
    assert.ok(
      coverage.includes(`needs.${need}.result == 'success'`),
      `coverage missing success gate for ${need}`,
    );
  }
});

it("packages only on main or with ci:package, release unchanged", () => {
  const packageGate =
    "(github.event_name == 'push' && github.ref == 'refs/heads/main') || " +
    "github.base_ref == 'main' || " +
    labelGate("ci:package");
  for (const job of ["version", "package"]) {
    assert.ok(
      jobBlock(desktopRelease, job).includes(packageGate),
      `${job} missing package gate`,
    );
  }
  assert.ok(
    jobBlock(desktopRelease, "release").includes(
      "if: github.event_name == 'push' && " +
        "github.ref == 'refs/heads/main' && " +
        "needs.version.outputs.new_tag != ''",
    ),
  );
});

it("required gates accept skipped and fail on failure or cancelled", () => {
  const gates = jobBlock(prChecks, "required-quality-gates");
  // The gates job must run when a needed job fails, but not when the whole
  // run was cancelled (superseded by a label event or a new push, or
  // cancelled manually). Plain always() ran it in cancelled runs, where it
  // saw cancelled needs and left a red check beside the green superseding
  // run (PR #484). A cancelled run must never report green gates either,
  // so the job is gated on the run not being cancelled.
  assert.ok(
    gates.includes("if: ${{ !cancelled() && always() }}"),
    "gates job must not run in a cancelled workflow run",
  );
  assert.doesNotMatch(gates, /\n    if: always\(\)\n/);
  const gatesRuns = ({ workflowCancelled }) => !workflowCancelled;
  assert.equal(gatesRuns({ workflowCancelled: true }), false);
  assert.equal(gatesRuns({ workflowCancelled: false }), true);
  assert.match(gates, /- changes\n/);
  assert.ok(
    gates.includes('[ "$result" = "failure" ] || [ "$result" = "cancelled" ]'),
  );
  assert.doesNotMatch(gates, /!= "success"/);
  const gatePasses = (results) =>
    results.every((r) => r !== "failure" && r !== "cancelled");
  assert.equal(gatePasses(["success", "skipped", "skipped"]), true);
  assert.equal(gatePasses(["success", "failure"]), false);
  assert.equal(gatePasses(["success", "cancelled"]), false);
});

// Truth table mirroring the expressions asserted above. Coverage runs only
// when all four producers ran and succeeded.
const runJobs = ({ event, base, labels = [], areas = {} }) => {
  const full =
    event === "push" || base === "main" || labels.includes("ci:full");
  const jobs = new Set(["changes", "formatting", "core-checks"]);
  if (full || labels.includes("ci:audit") || areas.deps) {
    jobs.add("dependency-security-audit");
  }
  if (full || areas.backend) {
    jobs.add("backend-vitest");
    jobs.add("backend-jest");
  }
  if (full || areas.backend || areas.frontend || areas.desktop) {
    jobs.add("shared-tests");
  }
  if (full || areas.frontend) {
    jobs.add("frontend-chat");
    jobs.add("frontend-editor");
  }
  if (full || labels.includes("ci:desktop")) jobs.add("desktop-tests");
  if (full || labels.includes("ci:browser")) {
    jobs.add("browser-extension-tests");
  }
  if (
    ["backend-vitest", "backend-jest", "frontend-chat", "shared-tests"].every(
      (job) => jobs.has(job),
    )
  ) {
    jobs.add("coverage-report");
  }
  jobs.add("required-quality-gates");
  if (
    (event === "push" && base === "main") ||
    base === "main" ||
    labels.includes("ci:package")
  ) {
    jobs.add("version");
    jobs.add("package");
  }
  if (event === "push" && base === "main") jobs.add("release");
  return jobs;
};

it("fast feature PRs skip desktop, browser, and packaging", () => {
  const backendOnly = runJobs({
    event: "pull_request",
    base: "devel",
    areas: { backend: true, desktop: true },
  });
  for (const job of [
    "formatting",
    "core-checks",
    "backend-vitest",
    "backend-jest",
    "shared-tests",
  ]) {
    assert.ok(backendOnly.has(job), job);
  }
  for (const job of [
    "desktop-tests",
    "browser-extension-tests",
    "package",
    "frontend-chat",
    "dependency-security-audit",
    "coverage-report",
  ]) {
    assert.ok(!backendOnly.has(job), job);
  }
  const docsOnly = runJobs({ event: "pull_request", base: "devel" });
  assert.deepEqual([...docsOnly].sort(), [
    "changes",
    "core-checks",
    "formatting",
    "required-quality-gates",
  ]);
});

it("push to devel and PR to main run the full suite", () => {
  const pushDevel = runJobs({ event: "push", base: "devel" });
  for (const job of [
    "dependency-security-audit",
    "backend-jest",
    "desktop-tests",
    "browser-extension-tests",
    "coverage-report",
  ]) {
    assert.ok(pushDevel.has(job), job);
  }
  assert.ok(!pushDevel.has("package"));
  assert.ok(!pushDevel.has("release"));
  const prMain = runJobs({ event: "pull_request", base: "main" });
  assert.ok(prMain.has("desktop-tests"));
  assert.ok(prMain.has("package"));
  assert.ok(!prMain.has("release"));
  const pushMain = runJobs({ event: "push", base: "main" });
  assert.ok(pushMain.has("package"));
  assert.ok(pushMain.has("release"));
});

it("each ci label forces its job on a feature PR", () => {
  const base = { event: "pull_request", base: "devel" };
  assert.ok(runJobs({ ...base, labels: ["ci:desktop"] }).has("desktop-tests"));
  assert.ok(
    runJobs({ ...base, labels: ["ci:browser"] }).has("browser-extension-tests"),
  );
  assert.ok(
    runJobs({ ...base, labels: ["ci:audit"] }).has("dependency-security-audit"),
  );
  assert.ok(runJobs({ ...base, labels: ["ci:package"] }).has("package"));
  const full = runJobs({ ...base, labels: ["ci:full"] });
  assert.ok(full.has("desktop-tests"));
  assert.ok(full.has("browser-extension-tests"));
  assert.ok(full.has("backend-jest"));
  assert.ok(!full.has("package"));
});
