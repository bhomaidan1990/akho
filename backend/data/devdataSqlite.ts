import fs from "fs";

import { open } from "sqlite";
import * as sqlite3 from "@vscode/sqlite3";

import { DatabaseConnection } from "../indexing/refreshIndex.js";

import { getDevDataSqlitePath } from "../util/paths.js";

import { assembleProviderUsage } from "./providerUsage.js";

/* The Dev Data SQLITE table is only used for local tokens generated */
export class DevDataSqliteDb {
  static db: DatabaseConnection | null = null;

  private static async createTables(db: DatabaseConnection) {
    await db.exec(
      `CREATE TABLE IF NOT EXISTS tokens_generated (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            model TEXT NOT NULL,
            provider TEXT NOT NULL,
            tokens_generated INTEGER NOT NULL,
            tokens_prompt INTEGER NOT NULL DEFAULT 0,
            timestamp DATETIME DEFAULT CURRENT_TIMESTAMP
        )`,
    );

    // Add tokens_prompt column if it doesn't exist
    const columnCheckResult = await db.all(
      "PRAGMA table_info(tokens_generated);",
    );
    const columnExists = columnCheckResult.some(
      (col: any) => col.name === "tokens_prompt",
    );
    if (!columnExists) {
      await db.exec(
        "ALTER TABLE tokens_generated ADD COLUMN tokens_prompt INTEGER NOT NULL DEFAULT 0;",
      );
    }
  }

  public static async logTokensGenerated(
    model: string,
    provider: string,
    promptTokens: number,
    generatedTokens: number,
  ) {
    const db = await DevDataSqliteDb.get();
    await db?.run(
      "INSERT INTO tokens_generated (model, provider, tokens_prompt, tokens_generated) VALUES (?, ?, ?, ?)",
      [model, provider, promptTokens, generatedTokens],
    );
  }

  public static async getTokensPerDay() {
    const db = await DevDataSqliteDb.get();
    const result = await db?.all(
      // Return a sum of tokens_generated and tokens_prompt columns aggregated by day
      `SELECT date(timestamp) as day, sum(tokens_prompt) as promptTokens, sum(tokens_generated) as generatedTokens
        FROM tokens_generated
        GROUP BY date(timestamp)`,
    );
    return result ?? [];
  }

  public static async getTokensPerModel() {
    const db = await DevDataSqliteDb.get();
    const result = await db?.all(
      // Return a sum of tokens_generated and tokens_prompt columns aggregated by model
      `SELECT model, sum(tokens_prompt) as promptTokens, sum(tokens_generated) as generatedTokens
        FROM tokens_generated
        GROUP BY model`,
    );
    return result ?? [];
  }

  /**
   * Providers dashboard usage: all-time totals/requests/last-used per
   * provider+model plus the trailing 14 UTC days for the sparkline.
   * Read-only aggregation over the existing tokens_generated table —
   * no second store, nothing estimated.
   */
  public static async getProviderUsage() {
    const db = await DevDataSqliteDb.get();
    if (!db) {
      return [];
    }
    const totals = await db.all(
      `SELECT provider, model,
              sum(tokens_prompt) as promptTokens,
              sum(tokens_generated) as generatedTokens,
              count(*) as requests,
              max(timestamp) as lastUsedAt
        FROM tokens_generated
        GROUP BY provider, model
        ORDER BY max(timestamp) DESC`,
    );
    const daily = await db.all(
      `SELECT provider, model, date(timestamp) as day,
              sum(tokens_prompt) as promptTokens,
              sum(tokens_generated) as generatedTokens
        FROM tokens_generated
        WHERE date(timestamp) >= date('now', '-13 days')
        GROUP BY provider, model, date(timestamp)`,
    );
    return assembleProviderUsage(totals ?? [], daily ?? []);
  }

  static async get() {
    const devDataSqlitePath = getDevDataSqlitePath();
    if (DevDataSqliteDb.db && fs.existsSync(devDataSqlitePath)) {
      return DevDataSqliteDb.db;
    }

    const db = await open({
      filename: devDataSqlitePath,
      driver: sqlite3.Database,
    });

    await db.exec("PRAGMA busy_timeout = 3000;");

    await DevDataSqliteDb.createTables(db);

    DevDataSqliteDb.db = db;
    return db;
  }
}
