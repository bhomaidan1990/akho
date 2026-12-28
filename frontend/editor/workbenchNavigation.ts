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
    const entries = await Promise.all(
      batch.map(async (dir) => {
        try {
          return { dir, entries: await list(dir) };
        } catch {
          return { dir, entries: [] };
        }
      }),
    );

    for (const { dir, entries } of entries) {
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
