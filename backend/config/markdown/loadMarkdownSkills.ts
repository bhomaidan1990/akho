import * as os from "os";

import { ConfigValidationError, parseMarkdownRule } from "../yaml-schema";
import type { FileType, IDE, Skill, SkillFs } from "../..";
import { localPathToUri } from "../../util/pathToUri";
import { getGlobalFolderWithName } from "../../util/paths";
import { validateManifest } from "../../context/mcp/agentPlugins";
import {
  findUriInDirs,
  getUriPathBasename,
  joinPathsToUri,
} from "@continuedev/shared/util/uri";

/**
 * Agent Skills compatibility (https://agentskills.io/specification),
 * extending the existing markdown Skills loader. There is intentionally no
 * parallel loader/registry here: when the P0.2 capability contract (#59)
 * lands, it should adapt the `Skill` values returned by this loader rather
 * than this module inventing competing registry types.
 *
 * Discovery locations, in deterministic precedence order (first skill with a
 * given name wins; later duplicates are reported in `errors`):
 *   workspace: .continue/skills, .agents/skills, .claude/skills
 *              (per location, workspace roots in IDE order)
 *   user:      ~/.continue/skills (CONTINUE_GLOBAL_DIR aware),
 *              ~/.agents/skills
 * A skill is a directory containing SKILL.md. Grouping directories between
 * the skills root and the skill directory are tolerated (existing Continue
 * behavior); a SKILL.md nested inside another skill is a supporting
 * resource of that skill, not a separate skill.
 *
 * Security invariants: loading a skill never executes bundled scripts and
 * the experimental `allowed-tools` frontmatter is preserved as declarative
 * metadata only -- it grants no permissions. Tool use stays governed by the
 * existing authorization path. Skills are markdown instructions only;
 * loading a skill never launches anything.
 */

const SKILLS_DIR = "skills";
const SKILL_FILE = "SKILL.md";
const MAX_DISCOVERY_DEPTH = 6;
const MAX_RESOURCE_DEPTH = 10;
const MAX_RESOURCE_FILES = 1000;
const SKIPPED_DIRS = new Set([".git", "node_modules"]);

const SKILL_NAME_PATTERN = /^[a-z0-9]+(-[a-z0-9]+)*$/;

export interface SkillDiscoveryDir {
  uri: string;
  scope: "workspace" | "user";
  standardPlugin?: boolean;
}

export interface LoadMarkdownSkillsOptions {
  /** Override the user home directory URI (tests / embedding). */
  homeDirUri?: string;
  /** Override the user-level Continue skills directory URI (tests). */
  continueGlobalSkillsDirUri?: string;
  /**
   * Progressive disclosure: when false, only frontmatter metadata is loaded
   * (content is "" and files is []); full instructions and the resource
   * listing are loaded on demand by a default call. Defaults to true.
   */
  includeContent?: boolean | { skillName: string };
}

export function getSkillDiscoveryDirs(
  workspaceDirs: string[],
  homeDirUri: string,
  continueGlobalSkillsDirUri: string,
): SkillDiscoveryDir[] {
  const dirs: SkillDiscoveryDir[] = [];
  for (const dotDir of [".continue", ".agents", ".claude"]) {
    for (const workspaceDir of workspaceDirs) {
      dirs.push({
        uri: joinPathsToUri(workspaceDir, dotDir, SKILLS_DIR),
        scope: "workspace",
      });
    }
  }
  dirs.push({ uri: continueGlobalSkillsDirUri, scope: "user" });
  dirs.push({
    uri: joinPathsToUri(homeDirUri, ".agents", SKILLS_DIR),
    scope: "user",
  });
  // Dedupe identical locations (e.g. home dir also a workspace root, or a
  // CONTINUE_GLOBAL_DIR pointing at a workspace .continue directory).
  const seen = new Set<string>();
  return dirs.filter((dir) => {
    if (seen.has(dir.uri)) {
      return false;
    }
    seen.add(dir.uri);
    return true;
  });
}

// FileType is a bitmask (see shared/index.ts); numeric literals follow the
// existing convention (e.g. backend/indexing/walkDir.ts) since the enum has no
// runtime module.
const FILE_TYPE_DIRECTORY = 2;
const FILE_TYPE_SYMBOLIC_LINK = 64;

function isSymlink(type: FileType): boolean {
  return (type & FILE_TYPE_SYMBOLIC_LINK) !== 0;
}

function isDirectory(type: FileType): boolean {
  return (type & FILE_TYPE_DIRECTORY) !== 0;
}

function getSkillFs(ide: IDE, scope: Skill["scope"]): SkillFs {
  return scope === "user" ? (ide.userSkillFs ?? ide) : ide;
}

async function listDirSorted(
  ide: SkillFs,
  uri: string,
): Promise<[string, FileType][]> {
  const entries = await ide.listDir(uri);
  return [...entries].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
}

/** Collect skill directories (containing SKILL.md) under a skills root. */
async function getAgentPluginSkillDirs(
  ide: IDE,
  workspaceDirs: string[],
  errors: ConfigValidationError[],
): Promise<SkillDiscoveryDir[]> {
  const roots: SkillDiscoveryDir[] = [
    ...workspaceDirs.map((workspaceDir) => ({
      uri: joinPathsToUri(workspaceDir, ".continue", "plugins"),
      scope: "workspace" as const,
    })),
    {
      uri: localPathToUri(getGlobalFolderWithName("plugins")),
      scope: "user",
    },
  ];
  const seenRoots = new Set<string>();
  const skillDirs: SkillDiscoveryDir[] = [];
  for (const root of roots) {
    if (seenRoots.has(root.uri)) continue;
    seenRoots.add(root.uri);
    const fs = getSkillFs(ide, root.scope);
    if (!(await fs.fileExists(root.uri))) continue;
    let plugins: [string, FileType][];
    try {
      plugins = await listDirSorted(fs, root.uri);
    } catch (error) {
      errors.push({
        fatal: false,
        message: `Failed to list Agent Plugin packages in ${root.uri}: ${error instanceof Error ? error.message : error}`,
      });
      continue;
    }
    for (const [folder, type] of plugins) {
      if (!isDirectory(type) || isSymlink(type)) continue;
      const pluginRoot = joinPathsToUri(root.uri, folder);
      let entries: [string, FileType][];
      try {
        entries = await listDirSorted(fs, pluginRoot);
      } catch {
        continue;
      }
      const manifestEntry = entries.find(([name]) => name === "plugin.json");
      if (!manifestEntry) continue;
      const manifestUri = joinPathsToUri(pluginRoot, "plugin.json");
      if (isDirectory(manifestEntry[1]) || isSymlink(manifestEntry[1])) {
        errors.push({
          fatal: false,
          message: `Agent Plugin manifest is not a regular file: ${manifestUri}`,
          uri: manifestUri,
        });
        continue;
      }
      try {
        const validation = validateManifest(
          JSON.parse(await fs.readFile(manifestUri)),
        );
        errors.push(
          ...validation.warnings.map((message) => ({
            fatal: false,
            message: `${message} (${manifestUri})`,
            uri: manifestUri,
          })),
        );
        if (!validation.manifest) {
          throw new Error(validation.errors.join("; "));
        }
      } catch (error) {
        errors.push({
          fatal: false,
          message: `Invalid Agent Plugin manifest at ${manifestUri}: ${error instanceof Error ? error.message : error}`,
          uri: manifestUri,
        });
        continue;
      }
      const skillsEntry = entries.find(([name]) => name === SKILLS_DIR);
      if (!skillsEntry) continue;
      if (!isDirectory(skillsEntry[1]) || isSymlink(skillsEntry[1])) {
        errors.push({
          fatal: false,
          message: `Agent Plugin skills component is not a regular directory: ${joinPathsToUri(pluginRoot, SKILLS_DIR)}`,
          uri: pluginRoot,
        });
        continue;
      }
      skillDirs.push({
        uri: joinPathsToUri(pluginRoot, SKILLS_DIR),
        scope: root.scope,
        standardPlugin: true,
      });
    }
  }
  return skillDirs;
}

async function collectSkillDirs(
  ide: SkillFs,
  rootUri: string,
  errors: ConfigValidationError[],
  standardPlugin = false,
): Promise<string[]> {
  if (!(await ide.fileExists(rootUri))) {
    return [];
  }
  if (standardPlugin) {
    const skillDirs: string[] = [];
    const entries = await listDirSorted(ide, rootUri);
    for (const [name, type] of entries) {
      if (!isDirectory(type) || isSymlink(type)) continue;
      const skillDir = joinPathsToUri(rootUri, name);
      const skillEntries = await listDirSorted(ide, skillDir);
      if (
        skillEntries.some(
          ([fileName, fileType]) =>
            fileName === SKILL_FILE &&
            !isDirectory(fileType) &&
            !isSymlink(fileType),
        )
      ) {
        skillDirs.push(skillDir);
      }
    }
    return skillDirs;
  }
  const skillDirs: string[] = [];
  const visit = async (dirUri: string, depth: number): Promise<void> => {
    const entries = await listDirSorted(ide, dirUri);
    const hasSkillFile = entries.some(
      ([name, type]) =>
        name === SKILL_FILE && !isDirectory(type) && !isSymlink(type),
    );
    if (hasSkillFile && depth > 0) {
      skillDirs.push(dirUri);
      return; // nested SKILL.md files are resources, not separate skills
    }
    if (hasSkillFile) {
      errors.push({
        fatal: false,
        message: `Unsupported skill at ${joinPathsToUri(rootUri, SKILL_FILE)}: move it into a subdirectory matching its frontmatter name (<name>/SKILL.md)`,
      });
    }
    if (depth >= MAX_DISCOVERY_DEPTH) {
      return;
    }
    for (const [name, type] of entries) {
      if (isSymlink(type) || !isDirectory(type) || SKIPPED_DIRS.has(name)) {
        continue;
      }
      await visit(joinPathsToUri(dirUri, name), depth + 1);
    }
  };
  await visit(rootUri, 0);
  return skillDirs;
}

/**
 * List supporting resource files inside a skill directory. Symlinks are
 * never followed or listed, so a resource cannot escape the skill
 * directory through a link.
 */
async function collectResourceFiles(
  ide: SkillFs,
  skillDirUri: string,
): Promise<{ files: string[]; truncated: boolean }> {
  const files: string[] = [];
  let truncated = false;
  const visit = async (dirUri: string, depth: number): Promise<void> => {
    const entries = await listDirSorted(ide, dirUri);
    for (const [name, type] of entries) {
      if (files.length >= MAX_RESOURCE_FILES) {
        truncated = true;
        return;
      }
      if (isSymlink(type)) {
        continue;
      }
      const uri = joinPathsToUri(dirUri, name);
      if (isDirectory(type)) {
        if (!SKIPPED_DIRS.has(name) && depth < MAX_RESOURCE_DEPTH) {
          await visit(uri, depth + 1);
        }
      } else if (!(depth === 0 && name === SKILL_FILE)) {
        files.push(uri);
      }
    }
  };
  await visit(skillDirUri, 0);
  files.sort();
  return { files, truncated };
}

function requireString(
  frontmatter: Record<string, unknown>,
  field: string,
): string {
  const value = frontmatter[field];
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new Error(
      `frontmatter "${field}" is required and must be a non-empty string (check the YAML frontmatter is valid)`,
    );
  }
  return value.trim();
}

function optionalString(
  frontmatter: Record<string, unknown>,
  field: string,
  maxLength?: number,
): string | undefined {
  const value = frontmatter[field];
  if (value === undefined) {
    return undefined;
  }
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new Error(
      `frontmatter "${field}" must be a non-empty string if provided`,
    );
  }
  const trimmed = value.trim();
  if (maxLength !== undefined && trimmed.length > maxLength) {
    throw new Error(
      `frontmatter "${field}" must be at most ${maxLength} characters (got ${trimmed.length})`,
    );
  }
  return trimmed;
}

function parseMetadata(value: unknown): Record<string, string> | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error(
      'frontmatter "metadata" must be a mapping of string keys to string values',
    );
  }
  const metadata: Record<string, string> = {};
  for (const [key, entry] of Object.entries(value)) {
    if (
      typeof entry !== "string" &&
      typeof entry !== "number" &&
      typeof entry !== "boolean"
    ) {
      throw new Error(`frontmatter "metadata.${key}" must be a string value`);
    }
    metadata[key] = String(entry);
  }
  return metadata;
}

function parseAllowedTools(value: unknown): string | undefined {
  if (value === undefined) {
    return undefined;
  }
  // Spec form is a space-separated string; tolerate a YAML list of strings
  // (used by some clients) by normalizing to the spec form. The raw value
  // is preserved verbatim in Skill.frontmatter. Declarative only: this
  // never grants tool permissions in Continue.
  if (typeof value === "string" && value.trim().length > 0) {
    return value.trim();
  }
  if (
    Array.isArray(value) &&
    value.length > 0 &&
    value.every((entry) => typeof entry === "string" && entry.trim())
  ) {
    return value.map((entry) => (entry as string).trim()).join(" ");
  }
  throw new Error(
    'frontmatter "allowed-tools" must be a space-separated string if provided',
  );
}

interface ParsedSkillFrontmatter {
  name: string;
  description: string;
  license?: string;
  compatibility?: string;
  metadata?: Record<string, string>;
  allowedTools?: string;
}

export function parseSkillFrontmatter(
  frontmatter: unknown,
  skillDirName: string,
): ParsedSkillFrontmatter {
  if (
    typeof frontmatter !== "object" ||
    frontmatter === null ||
    Array.isArray(frontmatter)
  ) {
    throw new Error(
      "SKILL.md must start with YAML frontmatter containing name and description",
    );
  }
  const record = frontmatter as Record<string, unknown>;

  const name = requireString(record, "name");
  if (name.length > 64 || !SKILL_NAME_PATTERN.test(name)) {
    throw new Error(
      `frontmatter "name" "${name}" must be 1-64 characters of lowercase letters, numbers and single hyphens, without leading/trailing hyphens`,
    );
  }
  if (name !== skillDirName) {
    throw new Error(
      `frontmatter "name" "${name}" must match the skill directory name "${skillDirName}"`,
    );
  }

  const description = requireString(record, "description");
  if (description.length > 1024) {
    throw new Error(
      `frontmatter "description" must be at most 1024 characters (got ${description.length})`,
    );
  }

  return {
    name,
    description,
    license: optionalString(record, "license"),
    compatibility: optionalString(record, "compatibility", 500),
    metadata: parseMetadata(record["metadata"]),
    allowedTools: parseAllowedTools(record["allowed-tools"]),
  };
}

/**
 * Resolve a skill-relative resource path to a URI inside the skill
 * directory. Rejects absolute paths, URI schemes, backslashes, NUL bytes,
 * and any ".." segment (including percent-encoded spellings).
 */
export function resolveSkillResourceUri(
  skillDirUri: string,
  relativePath: string,
): string {
  if (
    !relativePath ||
    relativePath.includes("\0") ||
    relativePath.includes("\\") ||
    relativePath.startsWith("/") ||
    /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(relativePath)
  ) {
    throw new Error(
      `Skill resource path must be relative to the skill directory: ${relativePath}`,
    );
  }
  const segments: string[] = [];
  for (const rawSegment of relativePath.split("/")) {
    let segment: string;
    try {
      segment = decodeURIComponent(rawSegment);
    } catch {
      throw new Error(`Invalid skill resource path: ${relativePath}`);
    }
    if (segment === "" || segment === ".") {
      continue;
    }
    if (
      segment === ".." ||
      segment.includes("/") ||
      segment.includes("\\") ||
      segment.includes("\0")
    ) {
      throw new Error(
        `Skill resource path escapes the skill directory: ${relativePath}`,
      );
    }
    segments.push(segment);
  }
  if (segments.length === 0) {
    throw new Error(
      `Skill resource path must name a file inside the skill directory: ${relativePath}`,
    );
  }
  return joinPathsToUri(skillDirUri, ...segments);
}

/**
 * Read a supporting resource of a loaded skill. The resolved URI must be
 * one of the skill's listed files, which excludes symlinks and anything
 * outside the skill directory. This only reads; scripts are never executed.
 */
export async function readSkillResource(
  ide: IDE,
  skill: Skill,
  relativePath: string,
): Promise<string> {
  if (!skill.directory) {
    throw new Error(`Skill "${skill.name}" has no known directory`);
  }
  const uri = resolveSkillResourceUri(skill.directory, relativePath);
  if (!skill.files.includes(uri)) {
    throw new Error(
      `Skill resource "${relativePath}" is not a file inside skill "${skill.name}"`,
    );
  }
  return getSkillFs(ide, skill.scope).readFile(uri);
}

/** Skill-relative paths of a skill's listed resources (for display). */
export function skillResourceRelativePaths(skill: Skill): string[] {
  if (!skill.directory) {
    return [];
  }
  const prefix = `${skill.directory.replace(/\/+$/, "")}/`;
  return skill.files
    .filter((uri) => uri.startsWith(prefix))
    .map((uri) => uri.slice(prefix.length))
    .sort();
}

export async function loadMarkdownSkills(
  ide: IDE,
  options: LoadMarkdownSkillsOptions = {},
): Promise<{ skills: Skill[]; errors: ConfigValidationError[] }> {
  const errors: ConfigValidationError[] = [];
  const skills: Skill[] = [];
  const contentSelection = options.includeContent ?? true;

  try {
    const workspaceDirs = await ide.getWorkspaceDirs();
    const configuredSkillDirs = getSkillDiscoveryDirs(
      workspaceDirs,
      options.homeDirUri ?? localPathToUri(os.homedir()),
      options.continueGlobalSkillsDirUri ??
        localPathToUri(getGlobalFolderWithName(SKILLS_DIR)),
    );
    const pluginSkillDirs = await getAgentPluginSkillDirs(
      ide,
      workspaceDirs,
      errors,
    );
    const discoveryDirs = [
      ...configuredSkillDirs.filter((dir) => dir.scope === "workspace"),
      ...pluginSkillDirs.filter((dir) => dir.scope === "workspace"),
      ...configuredSkillDirs.filter((dir) => dir.scope === "user"),
      ...pluginSkillDirs.filter((dir) => dir.scope === "user"),
    ];

    const byName = new Map<string, Skill>();
    for (const discoveryDir of discoveryDirs) {
      const { uri: rootUri, scope } = discoveryDir;
      const fs = getSkillFs(ide, scope);
      let skillDirs: string[];
      try {
        skillDirs = await collectSkillDirs(
          fs,
          rootUri,
          errors,
          discoveryDir.standardPlugin,
        );
      } catch (error) {
        errors.push({
          fatal: false,
          message: `Failed to scan skills directory ${rootUri}: ${error instanceof Error ? error.message : error}`,
        });
        continue;
      }

      for (const skillDirUri of skillDirs) {
        const fileUri = joinPathsToUri(skillDirUri, SKILL_FILE);
        try {
          const content = await fs.readFile(fileUri);
          const { frontmatter, markdown } = parseMarkdownRule(content);
          const parsed = parseSkillFrontmatter(
            frontmatter,
            getUriPathBasename(skillDirUri),
          );

          const existing = byName.get(parsed.name);
          if (existing) {
            errors.push({
              fatal: false,
              message: `Duplicate skill name "${parsed.name}" at ${fileUri} ignored; already loaded from ${existing.directory}/${SKILL_FILE} (discovery precedence: workspace .continue > .agents > .claude, then user locations)`,
            });
            continue;
          }

          const includeContent =
            typeof contentSelection === "boolean"
              ? contentSelection
              : contentSelection.skillName === parsed.name;
          let files: string[] = [];
          if (includeContent) {
            const resources = await collectResourceFiles(fs, skillDirUri);
            files = resources.files;
            if (resources.truncated) {
              errors.push({
                fatal: false,
                message: `Skill "${parsed.name}" at ${fileUri} has more than ${MAX_RESOURCE_FILES} resource files; listing truncated`,
              });
            }
          }

          const foundRelativeUri = findUriInDirs(fileUri, workspaceDirs);
          const skill: Skill = {
            ...parsed,
            content: includeContent ? markdown : "",
            path: foundRelativeUri.foundInDir
              ? foundRelativeUri.relativePathOrBasename
              : fileUri,
            files,
            // Preserve the full raw frontmatter, including unknown fields,
            // rather than destructively dropping them.
            frontmatter: frontmatter as unknown as Record<string, unknown>,
            scope,
            directory: skillDirUri,
          };
          byName.set(parsed.name, skill);
          skills.push(skill);
        } catch (error) {
          errors.push({
            fatal: false,
            message: `Failed to parse markdown skill file ${fileUri}: ${error instanceof Error ? error.message : error}`,
          });
        }
      }
    }
  } catch (err) {
    errors.push({
      fatal: false,
      message: `Error loading markdown skill files: ${err instanceof Error ? err.message : err}`,
    });
  }

  return { skills, errors };
}
