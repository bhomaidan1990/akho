import { createHash } from "node:crypto";

import * as sqlite3 from "@vscode/sqlite3";
import { open, type Database } from "sqlite";

import type { FetchFunction } from "../..";
import { getSkillCatalogSqlitePath } from "../../util/paths";
import { normalizeSearchText } from "./searchSkills";

export const SKILL_CATALOG = {
  repository: "sickn33/agentic-awesome-skills",
  commit: "3071c6610129602fa661b5a790657e268e6e0e54",
  sha256: "d9d7621c4ae5da5f0423ae613a832945038809e7a1be503dfcae8176dd1cef04",
  maxDownloadBytes: 20 * 1024 * 1024,
  maxInstallBytes: 50 * 1024 * 1024,
};

const FILLER_WORDS = new Set(
  "a an the to for of in on and or with my is how i me using use from this that it".split(
    " ",
  ),
);

export interface CatalogSkill {
  name: string;
  description: string;
  path: string;
  source: string;
  license: string;
  risk: string;
}

export async function readLimited(response: Response): Promise<Buffer> {
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of (response.body ??
    []) as AsyncIterable<Uint8Array>) {
    size += chunk.length;
    if (size > SKILL_CATALOG.maxDownloadBytes) {
      throw new Error(
        `Skill download is larger than ${SKILL_CATALOG.maxDownloadBytes} bytes`,
      );
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

async function downloadCatalog(
  fetch: FetchFunction,
  abortSignal?: AbortSignal,
): Promise<string> {
  const { repository, commit, sha256 } = SKILL_CATALOG;
  const response = await fetch(
    `https://raw.githubusercontent.com/${repository}/${commit}/skills_index.json`,
    {
      redirect: "error",
      signal: AbortSignal.any([
        AbortSignal.timeout(60_000),
        ...(abortSignal ? [abortSignal] : []),
      ]),
    },
  );
  if (!response.ok) {
    throw new Error(`Skill catalog download failed: HTTP ${response.status}`);
  }
  const content = await readLimited(response);
  if (createHash("sha256").update(content).digest("hex") !== sha256) {
    throw new Error("Skill catalog download failed: checksum mismatch");
  }
  return content.toString("utf8");
}

async function ensureIndex(
  db: Database,
  fetch: FetchFunction,
  abortSignal?: AbortSignal,
): Promise<void> {
  await db.exec("CREATE TABLE IF NOT EXISTS catalog (sha256 TEXT NOT NULL)");
  const { sha256 } = SKILL_CATALOG;
  if ((await db.get("SELECT sha256 FROM catalog"))?.sha256 === sha256) return;

  const content = await downloadCatalog(fetch, abortSignal);
  await db.exec("BEGIN IMMEDIATE");
  try {
    await db.exec(`
      DROP TABLE IF EXISTS skills;
      CREATE VIRTUAL TABLE skills USING fts5(
        name, description, path UNINDEXED, license UNINDEXED, risk UNINDEXED,
        tokenize = 'porter unicode61'
      );
      DELETE FROM catalog;
    `);
    await db.run(
      `INSERT INTO skills
       SELECT value ->> 'name', value ->> 'description', value ->> 'path',
              value ->> 'license', value ->> 'risk'
       FROM json_each(?)`,
      content,
    );
    await db.run("INSERT INTO catalog VALUES (?)", sha256);
    await db.exec("COMMIT");
  } catch (error) {
    await db.exec("ROLLBACK");
    throw error;
  }
}

async function withCatalog<T>(
  fetch: FetchFunction,
  abortSignal: AbortSignal | undefined,
  query: (db: Database, sourcePrefix: string) => Promise<T>,
): Promise<T> {
  const db = await open({
    filename: getSkillCatalogSqlitePath(),
    driver: sqlite3.Database,
  });
  try {
    await db.exec("PRAGMA busy_timeout = 3000;");
    await ensureIndex(db, fetch, abortSignal);
    const { repository, commit } = SKILL_CATALOG;
    return await query(db, `https://github.com/${repository}/tree/${commit}/`);
  } finally {
    await db.close();
  }
}

export async function findCatalogSkill(
  name: string,
  fetch: FetchFunction,
): Promise<CatalogSkill | undefined> {
  return withCatalog(fetch, undefined, (db, sourcePrefix) =>
    db.get<CatalogSkill>(
      `SELECT name, description, path, ? || path AS source, license, risk
       FROM skills WHERE name = ?`,
      sourcePrefix,
      name,
    ),
  );
}

export async function searchSkillCatalog(
  query: string,
  limit: number,
  installedNames: string[],
  fetch: FetchFunction,
  abortSignal?: AbortSignal,
): Promise<Omit<CatalogSkill, "path">[]> {
  const terms = normalizeSearchText(query)
    .split(" ")
    .filter((term) => term && !FILLER_WORDS.has(term));
  if (terms.length === 0) return [];

  return withCatalog(fetch, abortSignal, (db, sourcePrefix) =>
    db.all<Omit<CatalogSkill, "path">[]>(
      `SELECT name, description, ? || path AS source, license, risk
       FROM skills
       WHERE skills MATCH ? AND name NOT IN (SELECT value FROM json_each(?))
       ORDER BY bm25(skills, 5.0, 1.0)
       LIMIT ?`,
      sourcePrefix,
      terms.map((term) => `"${term}"`).join(" OR "),
      JSON.stringify(installedNames),
      limit,
    ),
  );
}
