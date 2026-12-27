// Installed-version guard for packages whose runtime assets are
// copied into the desktop bundle. A stale node_modules (declared
// range updated, install not rerun) must fail the build with an
// actionable message instead of silently bundling an incompatible
// runtime that only fails during indexing on the user machine.

function parseVersion(version) {
  const match = /^(\d+)\.(\d+)\.(\d+)/.exec(String(version).trim());
  if (!match) return undefined;
  return match.slice(1).map(Number);
}

function compareVersions(a, b) {
  for (let i = 0; i < 3; i++) {
    if (a[i] !== b[i]) return a[i] < b[i] ? -1 : 1;
  }
  return 0;
}

/** True when version satisfies a ^, ~, >=, exact, or * range. */
export function satisfiesRange(version, range) {
  const installed = parseVersion(version);
  const text = String(range).trim();
  if (!installed) return false;
  if (text === "*" || text === "") return true;
  const operator = text.startsWith("^")
    ? "^"
    : text.startsWith("~")
      ? "~"
      : text.startsWith(">=")
        ? ">="
        : "";
  const base = parseVersion(text.slice(operator.length));
  if (!base || compareVersions(installed, base) < 0) return false;
  if (operator === ">=") return true;
  if (operator === "") return compareVersions(installed, base) === 0;
  if (operator === "~") {
    return installed[0] === base[0] && installed[1] === base[1];
  }
  // Caret: leftmost non-zero component is fixed, so ^0.25.10 allows
  // 0.25.x only and ^0.1.13 allows 0.1.x only.
  if (base[0] > 0) return installed[0] === base[0];
  if (base[1] > 0) return installed[0] === 0 && installed[1] === base[1];
  return installed[0] === 0 && installed[1] === 0 && installed[2] === base[2];
}

export function assertInstalledVersion(name, installed, range) {
  if (!satisfiesRange(installed, range)) {
    throw new Error(
      `${name} ${installed} is installed but ${range} is declared; ` +
        `the install is stale, run npm ci and rebuild`,
    );
  }
}
