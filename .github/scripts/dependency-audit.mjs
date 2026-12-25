#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const roots = [".", "desktop"];
const reportDir = "dependency-audit";
mkdirSync(reportDir, { recursive: true });

const rows = [];
for (const root of roots) {
  const result = spawnSync("npm", ["audit", "--json", "--package-lock-only"], {
    cwd: root,
    encoding: "utf8",
    maxBuffer: 20 * 1024 * 1024,
    env: { ...process.env, NO_COLOR: "1" },
  });

  let audit;
  try {
    audit = JSON.parse(result.stdout || "{}");
  } catch {
    audit = {
      error: "npm audit did not return valid JSON",
      stdout: result.stdout?.slice(-4000) ?? "",
      stderr: result.stderr?.slice(-4000) ?? "",
      exitCode: result.status,
    };
  }

  const metadata = audit.metadata?.vulnerabilities ?? {};
  const vulnerabilities = Object.values(audit.vulnerabilities ?? {});
  let deprecatedDomException = [];
  try {
    const lockfile = JSON.parse(
      readFileSync(join(root, "package-lock.json"), "utf8"),
    );
    deprecatedDomException = Object.entries(lockfile.packages ?? {})
      .filter(([path, pkg]) => {
        if (!path.endsWith("node_modules/node-domexception")) {
          return false;
        }

        return !pkg.resolved?.endsWith("backend/vendor/node-domexception");
      })
      .map(([path]) => path);
  } catch (error) {
    audit.error = `Unable to inspect package-lock.json: ${error.message}`;
  }
  const report = {
    directory: root,
    lockfileAudit: true,
    exitCode: result.status,
    counts: {
      critical: metadata.critical ?? 0,
      high: metadata.high ?? 0,
      moderate: metadata.moderate ?? 0,
      low: metadata.low ?? 0,
      info: metadata.info ?? 0,
      total: metadata.total ?? vulnerabilities.length,
    },
    vulnerabilities: vulnerabilities.map((v) => ({
      name: v.name,
      severity: v.severity,
      direct: v.isDirect,
      range: v.range,
      via: (v.via ?? []).map((item) =>
        typeof item === "string"
          ? item
          : {
              name: item.name,
              title: item.title,
              url: item.url,
              severity: item.severity,
              range: item.range,
            },
      ),
      nodes: v.nodes ?? [],
      fixAvailable: v.fixAvailable ?? false,
    })),
    error: audit.error,
    deprecatedDomException,
    stderr: result.stderr?.trim() || undefined,
  };
  writeFileSync(
    join(
      reportDir,
      root === "." ? "root.json" : root.replaceAll("/", "__") + ".json",
    ),
    JSON.stringify(report, null, 2) + "\n",
  );

  rows.push(report);
  console.log(
    `[${root}] critical=${report.counts.critical} high=${report.counts.high} moderate=${report.counts.moderate} low=${report.counts.low} total=${report.counts.total}`,
  );
}

const totals = rows.reduce(
  (sum, row) => {
    for (const severity of [
      "critical",
      "high",
      "moderate",
      "low",
      "info",
      "total",
    ]) {
      sum[severity] += row.counts[severity];
    }
    return sum;
  },
  { critical: 0, high: 0, moderate: 0, low: 0, info: 0, total: 0 },
);

const lines = [
  "# Dependency security audit",
  "",
  `Generated: ${new Date().toISOString()}`,
  "",
  "Each directory is audited independently using its committed package-lock.json. Counts are per dependency tree; the same advisory may appear in multiple directories and is intentionally counted in each affected tree.",
  "",
  "| Directory | Critical | High | Moderate | Low | Total |",
  "|---|---:|---:|---:|---:|---:|",
  ...rows.map(
    (r) =>
      `| ${r.directory} | ${r.counts.critical} | ${r.counts.high} | ${r.counts.moderate} | ${r.counts.low} | ${r.counts.total} |`,
  ),
  `| **All trees (not deduplicated)** | **${totals.critical}** | **${totals.high}** | **${totals.moderate}** | **${totals.low}** | **${totals.total}** |`,
  "",
  "## Findings by dependency tree",
];
for (const r of rows) {
  lines.push("", `### ${r.directory}`, "");
  if (r.deprecatedDomException.length) {
    lines.push(
      `Deprecated node-domexception registry dependency found at: ${r.deprecatedDomException.join(", ")}`,
    );
  }
  if (!r.vulnerabilities.length) {
    lines.push(
      r.error
        ? `Audit error: ${r.error}`
        : "No known vulnerabilities reported.",
    );
    continue;
  }
  lines.push(
    "| Package | Severity | Direct? | Affected range | Fix available? | Advisory / dependency path |",
    "|---|---|---:|---|---|",
  );
  for (const v of r.vulnerabilities) {
    const via = v.via
      .map((item) =>
        typeof item === "string"
          ? item
          : item.url
            ? `[${item.title ?? item.name}](${item.url})`
            : (item.title ?? item.name),
      )
      .join("<br>");
    lines.push(
      `| ${v.name} | ${v.severity} | ${v.direct ? "yes" : "no"} | ${v.range ?? "—"} | ${v.fixAvailable ? JSON.stringify(v.fixAvailable) : "no"} | ${via || "—"} |`,
    );
    if (v.nodes.length) {
      lines.push(`| ↳ installed at | | | | | ${v.nodes.join("<br>")} |`);
    }
  }
}
writeFileSync("dependency-audit-report.md", lines.join("\n") + "\n");
writeFileSync(
  join(reportDir, "summary.json"),
  JSON.stringify(
    { generatedAt: new Date().toISOString(), totals, directories: rows },
    null,
    2,
  ) + "\n",
);

// Security is a merge gate: a successfully generated report is not a
// successful audit when any independently installed tree still has findings.
const hasAuditError = rows.some(
  (r) =>
    r.error ||
    r.deprecatedDomException.length > 0 ||
    r.exitCode === null ||
    !r.counts ||
    !Number.isInteger(r.counts.total),
);
const hasVulnerabilities = rows.some((r) => r.counts.total > 0);
if (hasVulnerabilities) {
  console.error(
    `Dependency audit failed: ${totals.total} finding(s) remain across ${rows.length} dependency trees.`,
  );
}
if (hasAuditError) {
  console.error(
    "Dependency audit failed because at least one tree could not be audited cleanly.",
  );
}
process.exitCode = hasAuditError || hasVulnerabilities ? 1 : 0;
