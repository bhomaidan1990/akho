import ignore from "ignore";

import path from "path";
import { fileURLToPath } from "url";
import {
  ContinueError,
  ContinueErrorReason,
} from "@continuedev/shared/util/errors";

// Security-focused ignore patterns - these should always be excluded for security reasons
export const DEFAULT_SECURITY_IGNORE_FILETYPES = [
  // Environment and configuration files with secrets
  "*.env",
  "*.env.*",
  ".env*",
  "config.json",
  "config.yaml",
  "config.yml",
  "settings.json",
  "appsettings.json",
  "appsettings.*.json",

  // Certificate and key files
  "*.key",
  "*.pem",
  "*.p12",
  "*.pfx",
  "*.crt",
  "*.cer",
  "*.jks",
  "*.keystore",
  "*.truststore",

  // Database files that may contain sensitive data
  "*.db",
  "*.sqlite",
  "*.sqlite3",
  "*.mdb",
  "*.accdb",

  // Credential and secret files
  "*.secret",
  "*.secrets",
  "auth.json",
  "*.token",

  // Backup files that might contain sensitive data
  "*.bak",
  "*.backup",
  "*.old",
  "*.orig",

  // Docker secrets
  "docker-compose.override.yml",
  "docker-compose.override.yaml",

  // Durable permission audit log (Phase 3D; carried over from the
  // reverted PR-1.6 tier-1 list)
  "permission-audit.jsonl",

  // SSH and GPG
  "id_rsa",
  "id_dsa",
  "id_ecdsa",
  "id_ed25519",
  "*.ppk",
  "*.gpg",
];

export const DEFAULT_SECURITY_IGNORE_DIRS = [
  // VCS metadata: config can embed credential-bearing remote URLs and
  // hooks are executable, so the whole directory is protected (the
  // desktop workspaceFsPolicy denies the same segments).
  ".git/",
  ".svn/",
  ".hg/",

  // Environment and configuration directories
  ".env/",
  "env/",

  // Cloud provider credential directories
  ".aws/",
  ".gcp/",
  ".azure/",
  ".kube/",
  ".docker/",

  // Secret directories
  "secrets/",
  ".secrets/",
  "private/",
  ".private/",
  "certs/",
  "certificates/",
  "keys/",
  ".ssh/",
  ".gnupg/",
  ".gpg/",

  // Temporary directories that might contain sensitive data
  "tmp/secrets/",
  "temp/secrets/",
  ".tmp/",
];

// Additional non-security patterns for general indexing exclusion
export const ADDITIONAL_INDEXING_IGNORE_FILETYPES = [
  "*.DS_Store",
  "*-lock.json",
  "*.lock",
  "*.log",
  "*.ttf",
  "*.png",
  "*.jpg",
  "*.jpeg",
  "*.gif",
  "*.mp4",
  "*.svg",
  "*.ico",
  "*.pdf",
  "*.zip",
  "*.gz",
  "*.tar",
  "*.dmg",
  "*.tgz",
  "*.rar",
  "*.7z",
  "*.exe",
  "*.dll",
  "*.obj",
  "*.o",
  "*.o.d",
  "*.a",
  "*.lib",
  "*.so",
  "*.dylib",
  "*.ncb",
  "*.sdf",
  "*.woff",
  "*.woff2",
  "*.eot",
  "*.cur",
  "*.avi",
  "*.mpg",
  "*.mpeg",
  "*.mov",
  "*.mp3",
  "*.mkv",
  "*.webm",
  "*.jar",
  "*.onnx",
  "*.parquet",
  "*.pqt",
  "*.wav",
  "*.webp",
  "*.wasm",
  "*.plist",
  "*.profraw",
  "*.gcda",
  "*.gcno",
  "go.sum",
  "*.gitignore",
  "*.gitkeep",
  "*.continueignore",
  "*.csv",
  "*.uasset",
  "*.pdb",
  "*.bin",
  "*.pag",
  "*.swp",
  "*.jsonl",
  // "*.prompt", // can be incredibly confusing for the LLM to have another set of instructions injected into the prompt
  // Application specific
  ".continue/",
];

export const ADDITIONAL_INDEXING_IGNORE_DIRS = [
  "node_modules/",
  "dist/",
  "build/",
  "Build/",
  "target/",
  "out/",
  "bin/",
  ".pytest_cache/",
  ".vscode-test/",
  "__pycache__/",
  "site-packages/",
  ".gradle/",
  ".mvn/",
  ".cache/",
  "gems/",
  "vendor/",

  ".venv/",
  "venv/",

  ".vscode/",
  ".idea/",
  ".vs/",
];

// Combined patterns: security + additional
export const DEFAULT_IGNORE_FILETYPES = [
  ...DEFAULT_SECURITY_IGNORE_FILETYPES,
  ...ADDITIONAL_INDEXING_IGNORE_FILETYPES,
];

export const DEFAULT_IGNORE_DIRS = [
  ...DEFAULT_SECURITY_IGNORE_DIRS,
  ...ADDITIONAL_INDEXING_IGNORE_DIRS,
];

export const DEFAULT_IGNORES = [
  ...DEFAULT_IGNORE_FILETYPES,
  ...DEFAULT_IGNORE_DIRS,
];

const ignoresGlob = (patterns: string[]) =>
  `!{${patterns.map((pattern) => pattern.replace(/\/$/, "")).join(",")}}`;

export const defaultIgnoresGlob = ignoresGlob(DEFAULT_IGNORES);

const AGENT_READABLE_FILETYPES = new Set([
  "*.png",
  "*.jpg",
  "*.jpeg",
  "*.gif",
  "*.webp",
  "*.pdf",
]);

export const fileSearchIgnoresGlob = ignoresGlob(
  DEFAULT_IGNORES.filter((pattern) => !AGENT_READABLE_FILETYPES.has(pattern)),
);

// Create ignore instances
export const defaultSecurityIgnoreFile = ignore().add(
  DEFAULT_SECURITY_IGNORE_FILETYPES,
);
export const defaultSecurityIgnoreDir = ignore().add(
  DEFAULT_SECURITY_IGNORE_DIRS,
);
export const defaultIgnoreFile = ignore().add(DEFAULT_IGNORE_FILETYPES);
export const defaultIgnoreDir = ignore().add(DEFAULT_IGNORE_DIRS);

// String representations
export const DEFAULT_SECURITY_IGNORE =
  DEFAULT_SECURITY_IGNORE_FILETYPES.join("\n") +
  "\n" +
  DEFAULT_SECURITY_IGNORE_DIRS.join("\n");

export const DEFAULT_IGNORE =
  DEFAULT_IGNORE_FILETYPES.join("\n") + "\n" + DEFAULT_IGNORE_DIRS.join("\n");

// Combined ignore instances
export const defaultFileAndFolderSecurityIgnores = ignore()
  .add(defaultSecurityIgnoreFile)
  .add(defaultSecurityIgnoreDir);

export const defaultIgnoreFileAndDir = ignore()
  .add(defaultIgnoreFile)
  .add(defaultIgnoreDir);

export function isSecurityConcern(filePathOrUri: string) {
  if (!filePathOrUri) {
    return false;
  }
  let filepath = filePathOrUri;
  try {
    filepath = fileURLToPath(filePathOrUri);
  } catch {}
  if (path.isAbsolute(filepath)) {
    const dir = path.dirname(filepath).split(/\/|\\/).at(-1) ?? "";
    const basename = path.basename(filepath);
    filepath = `${dir ? dir + "/" : ""}${basename}`;
  }
  filepath = filepath.replace(/^(?:\.[\\/])+/, "");
  if (!filepath) {
    return false;
  }
  return defaultFileAndFolderSecurityIgnores.ignores(filepath);
}

const VCS_METADATA_SEGMENTS = new Set([".git", ".svn", ".hg"]);

/**
 * True when any path segment is VCS metadata (.git/.svn/.hg), including
 * absolute and traversal spellings that the ignore patterns, which only
 * see the last segments of an absolute path, would miss at depth.
 * Lookalikes such as .github and .gitignore are not metadata.
 */
export function isProtectedVcsMetadataPath(filepath: string): boolean {
  let normalized = filepath.trim().replace(/\\/g, "/");
  normalized = normalized.replace(/^file:\/\//, "");
  try {
    normalized = decodeURIComponent(normalized);
  } catch {
    // Keep the raw path if it is not valid URI encoding.
  }
  return normalized
    .split("/")
    .some((segment) =>
      VCS_METADATA_SEGMENTS.has(segment.toLowerCase().replace(/[. ]+$/, "")),
    );
}

/** True for paths the filesystem policy denies as sensitive/protected. */
export function isProtectedPath(filepath: string): boolean {
  if (isProtectedVcsMetadataPath(filepath)) {
    return true;
  }
  // Strip leading traversal so "../.env" is judged by its target name.
  const stripped = filepath
    .trim()
    .replace(/\\/g, "/")
    .replace(/^(\.\.\/)+/, "");
  return isSecurityConcern(stripped);
}

/**
 * The explicit protected-path error. A policy denial must surface as
 * itself, never as file_not_found with guessed-path suggestions: the
 * file may well exist, it is simply not readable by the agent.
 */
export function buildProtectedPathError(filepath: string): ContinueError {
  const guidance = isProtectedVcsMetadataPath(filepath)
    ? " For repository state use the view_diff tool, or a safe git " +
      "command in the terminal such as `git status`, " +
      "`git branch --show-current`, or `git remote` (names only). " +
      "Do not read VCS metadata files directly."
    : " Do not attempt to read or edit this file in any way.";
  return new ContinueError(
    ContinueErrorReason.FileIsSecurityConcern,
    `"${filepath}" is a protected path: reading or editing it is not ` +
      `allowed because it is a security concern (sensitive or VCS ` +
      `metadata). This is a policy denial, not a missing file, so do ` +
      `not search for a similar file or guess another path.${guidance}`,
  );
}

export function throwIfFileIsSecurityConcern(filepath: string) {
  if (isProtectedPath(filepath)) {
    throw buildProtectedPathError(filepath);
  }
}

export function gitIgArrayFromFile(file: string) {
  return file
    .split(/\r?\n/) // Split on new line
    .map((l) => l.trim()) // Remove whitespace
    .filter((l) => !/^#|^$/.test(l)); // Remove empty lines
}
