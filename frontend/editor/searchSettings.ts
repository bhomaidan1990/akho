import type { WorkspaceSearchResult } from "@continuedev/shared/editor";

type Item = {
  textContent: string | null;
  classList: { toggle(name: string, on: boolean): unknown };
};

type Block = Item & {
  querySelector(selector: string): { textContent: string | null } | null;
  querySelectorAll(selector: string): Iterable<Item>;
};

export function filterSettings(blocks: Iterable<Block>, query: string): string {
  const q = query.trim().toLowerCase();
  const matches = (element: { textContent: string | null } | null) =>
    !!element?.textContent?.toLowerCase().includes(q);
  let count = 0;
  for (const block of blocks) {
    const headingHit = matches(block.querySelector("h2"));
    const rows = [
      ...block.querySelectorAll(".setting-row, .task-models label"),
    ];
    let hits = 0;
    for (const row of rows) {
      const hit = headingHit || matches(row);
      row.classList.toggle("search-hidden", !!q && !hit);
      hits += hit ? 1 : 0;
    }
    if (!hits) {
      hits = matches(block) ? 1 : 0;
    }
    block.classList.toggle("search-hidden", !!q && !hits);
    count += hits;
  }
  if (!q) return "";
  if (!count) return "No settings match";
  return count === 1 ? "1 result" : `${count} results`;
}

export interface WorkspaceEntry {
  name: string;
  isDir: boolean;
}

const skippedDirectories = new Set([
  ".git",
  "node_modules",
  "dist",
  "out",
  "build",
  "coverage",
  ".next",
]);

export async function collectWorkspaceFiles(
  list: (dir: string) => Promise<WorkspaceEntry[]>,
  maxFiles = 5_000,
  maxDirectories = 1_200,
): Promise<string[]> {
  const files: string[] = [];
  const directories = ["."];
  let visited = 0;

  while (
    directories.length > 0 &&
    files.length < maxFiles &&
    visited < maxDirectories
  ) {
    const batch = directories.splice(0, 8);
    visited += batch.length;
    const listings = await Promise.all(
      batch.map(async (dir) => {
        try {
          return { dir, entries: await list(dir) };
        } catch {
          return { dir, entries: [] };
        }
      }),
    );

    for (const { dir, entries } of listings) {
      for (const entry of entries) {
        const path = dir === "." ? entry.name : `${dir}/${entry.name}`;
        if (entry.isDir) {
          if (!skippedDirectories.has(entry.name.toLowerCase())) {
            directories.push(path);
          }
        } else {
          files.push(path);
          if (files.length >= maxFiles) break;
        }
      }
      if (files.length >= maxFiles) break;
    }
  }

  return files.sort((a, b) => a.localeCompare(b));
}

export function filterWorkspaceFiles(files: string[], query: string) {
  const terms = query.toLowerCase().trim().split(/\s+/).filter(Boolean);
  if (terms.length === 0) return files;
  return files.filter((path) => {
    const candidate = path.toLowerCase();
    return terms.every((term) => candidate.includes(term));
  });
}

export function parseWorkspaceSearchOutput(
  output: string,
  maxResults = 200,
): WorkspaceSearchResult[] {
  return output
    .split(/\r?\n/)
    .flatMap((line) => {
      const match = /^(.+?):(\d+):(.*)$/.exec(line);
      if (!match) return [];
      return [{
        filepath: match[1].replace(/^\.\//, ""),
        lineNumber: Number(match[2]),
        text: match[3].trimEnd(),
      }];
    })
    .slice(0, Math.max(1, Math.min(200, maxResults)));
}
