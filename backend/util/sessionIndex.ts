// Design adapted from aaif-goose/goose (Apache-2.0), session search
// (crates/goose/src/session/chat_history_search.rs). Reimplemented in
// TypeScript for Continue; no goose branding.
//
// Incremental inverted index over session titles/bodies so a search query
// never loads every session file. The index is derived data persisted next
// to the sessions (0600, same sensitivity as the sessions themselves: it
// holds term counts plus a capped head excerpt per session for snippets).
// A session is (re)indexed only when it is new, explicitly invalidated
// (in-process save), or its file fingerprint (size + mtime) changed;
// unchanged sessions are not read at all. Deleted sessions are pruned.
import * as fs from "fs";
import * as path from "path";

import { BaseSessionMetadata, Session } from "../index.js";

import { renderChatMessage } from "@continuedev/shared/util/messageContent";
import { makeSnippet, SessionSearchResult } from "./sessionSearchExport.js";

export const SESSION_INDEX_VERSION = 1;
/** Body+context text indexed per session; text beyond this is not searchable. */
export const MAX_INDEXED_CHARS_PER_SESSION = 200_000;
/** Head excerpt kept per session, only for snippet rendering. */
export const MAX_EXCERPT_CHARS = 8_000;
/** Distinct terms kept per session (first-seen win). */
export const MAX_TERMS_PER_SESSION = 20_000;
export const MAX_QUERY_TERMS = 16;
export const MAX_SEARCH_RESULTS = 100;

interface TermCounts {
  /** Occurrences in the title. */
  t: number;
  /** Occurrences in message/context bodies. */
  b: number;
}

interface SessionIndexEntry {
  sessionId: string;
  title: string;
  dateCreated: string;
  workspaceDirectory: string;
  workspaceKey?: string;
  messageCount?: number;
  /** `${size}:${mtimeMs}` of the session file when indexed. */
  fingerprint: string;
  excerpt: string;
  terms: Record<string, TermCounts>;
}

export interface SessionFileStat {
  size: number;
  mtimeMs: number;
}

export interface SessionIndexSyncReport {
  /** Sessions whose file was loaded and (re)indexed in this sync. */
  indexed: number;
  /** Sessions reused from the index without reading their file. */
  reused: number;
  /** Index entries pruned because the session no longer exists. */
  removed: number;
}

/** Unicode word tokens, lowercased. Query terms use the same tokenization. */
export function tokenizeForIndex(text: string): string[] {
  return text.toLowerCase().match(/[\p{L}\p{N}_]+/gu) ?? [];
}

function countTerms(
  terms: Record<string, TermCounts>,
  text: string,
  field: "t" | "b",
): void {
  for (const token of tokenizeForIndex(text)) {
    let counts = terms[token];
    if (!counts) {
      if (Object.keys(terms).length >= MAX_TERMS_PER_SESSION) {
        continue;
      }
      counts = terms[token] = { t: 0, b: 0 };
    }
    counts[field]++;
  }
}

export function buildSessionIndexEntry(
  meta: BaseSessionMetadata,
  session: Session | undefined,
  fingerprint: string,
): SessionIndexEntry {
  const title = session?.title ?? meta.title ?? "";
  const bodyParts: string[] = [];
  let bodyChars = 0;
  for (const item of session?.history ?? []) {
    if (bodyChars >= MAX_INDEXED_CHARS_PER_SESSION) {
      break;
    }
    const texts = [
      renderChatMessage(item.message),
      ...(item.contextItems ?? []).map((c) => c?.content ?? ""),
    ];
    for (const text of texts) {
      if (!text) {
        continue;
      }
      const slice = text.slice(0, MAX_INDEXED_CHARS_PER_SESSION - bodyChars);
      bodyParts.push(slice);
      bodyChars += slice.length;
      if (bodyChars >= MAX_INDEXED_CHARS_PER_SESSION) {
        break;
      }
    }
  }
  const body = bodyParts.join("\n");
  const terms: Record<string, TermCounts> = {};
  countTerms(terms, title, "t");
  countTerms(terms, body, "b");
  return {
    sessionId: meta.sessionId,
    title,
    dateCreated: meta.dateCreated,
    workspaceDirectory: meta.workspaceDirectory,
    workspaceKey: session?.workspaceKey,
    messageCount: meta.messageCount,
    fingerprint,
    excerpt: body.slice(0, MAX_EXCERPT_CHARS),
    terms,
  };
}

function isValidEntry(value: any): value is SessionIndexEntry {
  return (
    value &&
    typeof value.sessionId === "string" &&
    typeof value.fingerprint === "string" &&
    typeof value.title === "string" &&
    typeof value.excerpt === "string" &&
    value.terms &&
    typeof value.terms === "object"
  );
}

export class SessionSearchIndex {
  private entries = new Map<string, SessionIndexEntry>();
  /** term -> sessionId -> counts (shared objects with entry.terms). */
  private postings = new Map<string, Map<string, TermCounts>>();
  private loaded = false;
  private invalidated = new Set<string>();

  constructor(private indexPath?: string) {}

  private addPostings(entry: SessionIndexEntry): void {
    for (const [term, counts] of Object.entries(entry.terms)) {
      let bySession = this.postings.get(term);
      if (!bySession) {
        bySession = new Map();
        this.postings.set(term, bySession);
      }
      bySession.set(entry.sessionId, counts);
    }
  }

  private removePostings(entry: SessionIndexEntry): void {
    for (const term of Object.keys(entry.terms)) {
      const bySession = this.postings.get(term);
      if (!bySession) {
        continue;
      }
      bySession.delete(entry.sessionId);
      if (bySession.size === 0) {
        this.postings.delete(term);
      }
    }
  }

  private setEntry(entry: SessionIndexEntry): void {
    const old = this.entries.get(entry.sessionId);
    if (old) {
      this.removePostings(old);
    }
    this.entries.set(entry.sessionId, entry);
    this.addPostings(entry);
  }

  private deleteEntry(sessionId: string): boolean {
    const old = this.entries.get(sessionId);
    if (!old) {
      return false;
    }
    this.removePostings(old);
    this.entries.delete(sessionId);
    return true;
  }

  /** Load the persisted index once. Corrupt/stale-version index = rebuild. */
  private ensureLoaded(): void {
    if (this.loaded) {
      return;
    }
    this.loaded = true;
    if (!this.indexPath || !fs.existsSync(this.indexPath)) {
      return;
    }
    try {
      const parsed = JSON.parse(fs.readFileSync(this.indexPath, "utf8"));
      if (parsed?.version !== SESSION_INDEX_VERSION) {
        return;
      }
      for (const entry of parsed.entries ?? []) {
        if (isValidEntry(entry)) {
          this.setEntry(entry);
        }
      }
    } catch {
      // Derived data: a corrupt index is discarded and rebuilt by sync(),
      // never a reason to fail search or touch the session files.
      this.entries.clear();
      this.postings.clear();
    }
  }

  private persist(): void {
    if (!this.indexPath) {
      return;
    }
    fs.mkdirSync(path.dirname(this.indexPath), { recursive: true });
    const tmp = `${this.indexPath}.tmp-${process.pid}`;
    fs.writeFileSync(
      tmp,
      JSON.stringify({
        version: SESSION_INDEX_VERSION,
        entries: [...this.entries.values()],
      }),
      { mode: 0o600 },
    );
    fs.renameSync(tmp, this.indexPath);
    try {
      fs.chmodSync(this.indexPath, 0o600);
    } catch {
      // best effort (e.g. Windows)
    }
  }

  /**
   * Mark a session stale without reading anything (called on in-process
   * save, where size+mtime alone could theoretically collide). The next
   * sync reindexes exactly that session.
   */
  invalidate(sessionId: string): void {
    this.invalidated.add(sessionId);
  }

  remove(sessionId: string): void {
    this.ensureLoaded();
    if (this.deleteEntry(sessionId)) {
      this.persist();
    }
    this.invalidated.delete(sessionId);
  }

  clear(): void {
    this.entries.clear();
    this.postings.clear();
    this.invalidated.clear();
    this.loaded = true;
  }

  /**
   * Bring the index up to date with `metadata`, loading a session file
   * only if it is new, invalidated, or its fingerprint changed.
   */
  sync(
    metadata: BaseSessionMetadata[],
    loadSession: (sessionId: string) => Session | undefined,
    statSession: (sessionId: string) => SessionFileStat | undefined,
  ): SessionIndexSyncReport {
    this.ensureLoaded();
    const report: SessionIndexSyncReport = {
      indexed: 0,
      reused: 0,
      removed: 0,
    };
    const liveIds = new Set<string>();
    let dirty = false;

    for (const meta of metadata) {
      const stat = statSession(meta.sessionId);
      if (!stat) {
        continue; // file gone: treated as deleted, pruned below
      }
      liveIds.add(meta.sessionId);
      const fingerprint = `${stat.size}:${stat.mtimeMs}`;
      const existing = this.entries.get(meta.sessionId);
      if (
        existing &&
        existing.fingerprint === fingerprint &&
        !this.invalidated.has(meta.sessionId)
      ) {
        // Refresh cheap metadata (title/count can change in sessions.json
        // without the session file changing) without re-reading the file.
        if (
          existing.messageCount !== meta.messageCount ||
          existing.dateCreated !== meta.dateCreated ||
          existing.workspaceDirectory !== meta.workspaceDirectory
        ) {
          existing.messageCount = meta.messageCount;
          existing.dateCreated = meta.dateCreated;
          existing.workspaceDirectory = meta.workspaceDirectory;
          dirty = true;
        }
        report.reused++;
        continue;
      }
      this.setEntry(
        buildSessionIndexEntry(meta, loadSession(meta.sessionId), fingerprint),
      );
      this.invalidated.delete(meta.sessionId);
      report.indexed++;
      dirty = true;
    }

    for (const sessionId of [...this.entries.keys()]) {
      if (!liveIds.has(sessionId)) {
        this.deleteEntry(sessionId);
        this.invalidated.delete(sessionId);
        report.removed++;
        dirty = true;
      }
    }

    if (dirty) {
      this.persist();
    }
    return report;
  }

  /**
   * AND semantics over query terms, case-insensitive. A query term matches
   * indexed tokens it is a prefix of (so "token" finds "tokenizer", as the
   * old substring search did for word starts; infix matches do not count).
   * Only the vocabulary/postings are touched — no session file is read.
   */
  search(
    query: string,
    limit = 50,
    workspaceKey?: string,
  ): SessionSearchResult[] {
    this.ensureLoaded();
    const terms = tokenizeForIndex(query ?? "").slice(0, MAX_QUERY_TERMS);
    if (terms.length === 0) {
      return [];
    }

    // sessionId -> per-query-term aggregated counts
    let candidates: Map<string, TermCounts[]> | undefined;
    for (const term of terms) {
      const perSession = new Map<string, TermCounts>();
      for (const [vocab, bySession] of this.postings) {
        if (!vocab.startsWith(term)) {
          continue;
        }
        for (const [sessionId, counts] of bySession) {
          const agg = perSession.get(sessionId) ?? { t: 0, b: 0 };
          agg.t += counts.t;
          agg.b += counts.b;
          perSession.set(sessionId, agg);
        }
      }
      if (!candidates) {
        candidates = new Map(
          [...perSession].map(([id, counts]) => [id, [counts]]),
        );
      } else {
        for (const [sessionId, countsList] of candidates) {
          const counts = perSession.get(sessionId);
          if (!counts) {
            candidates.delete(sessionId);
          } else {
            countsList.push(counts);
          }
        }
      }
      if (candidates.size === 0) {
        return [];
      }
    }

    const results: SessionSearchResult[] = [];
    for (const [sessionId, countsList] of candidates ?? []) {
      const entry = this.entries.get(sessionId);
      if (
        !entry ||
        (workspaceKey !== undefined && entry.workspaceKey !== workspaceKey)
      ) {
        continue;
      }
      let score = 0;
      let matchCount = 0;
      for (const counts of countsList) {
        score += counts.t * 10 + Math.min(counts.b, 20);
        matchCount += counts.t + counts.b;
      }
      results.push({
        sessionId,
        title: entry.title,
        dateCreated: entry.dateCreated,
        workspaceDirectory: entry.workspaceDirectory,
        messageCount: entry.messageCount,
        snippet: makeSnippet(entry.excerpt || entry.title, terms),
        score,
        matchCount,
      });
    }
    return results
      .sort(
        (a, b) =>
          b.score - a.score ||
          Number(b.dateCreated || 0) - Number(a.dateCreated || 0),
      )
      .slice(0, Math.min(Math.max(1, limit), MAX_SEARCH_RESULTS));
  }
}
