// Design adapted from aaif-goose/goose (Apache-2.0), session search/export
// (crates/goose/src/session/{chat_history_search,export_markdown,export_html}).
// Reimplemented in TypeScript for Continue; no goose branding.
import { BaseSessionMetadata, Session } from "../index.js";

import { renderChatMessage } from "@continuedev/shared/util/messageContent";
import type {
  SessionSearchResult,
  SessionExportFormat,
} from "@continuedev/shared/contracts/history";

export type { SessionSearchResult, SessionExportFormat };

function countOccurrences(haystack: string, needle: string): number {
  let count = 0;
  let index = haystack.indexOf(needle);
  while (index !== -1) {
    count++;
    index = haystack.indexOf(needle, index + needle.length);
  }
  return count;
}

export function makeSnippet(text: string, terms: string[]): string {
  const lower = text.toLowerCase();
  let firstIndex = -1;
  let firstTerm = "";
  for (const term of terms) {
    const index = lower.indexOf(term);
    if (index !== -1 && (firstIndex === -1 || index < firstIndex)) {
      firstIndex = index;
      firstTerm = term;
    }
  }
  if (firstIndex === -1) {
    return text.slice(0, 160).replace(/\s+/g, " ").trim();
  }
  const start = Math.max(0, firstIndex - 60);
  const end = Math.min(text.length, firstIndex + firstTerm.length + 100);
  const excerpt = text.slice(start, end).replace(/\s+/g, " ").trim();
  return `${start > 0 ? "…" : ""}${excerpt}${end < text.length ? "…" : ""}`;
}

/**
 * Legacy load-every-session search, kept for compatibility/tests.
 * Production search goes through the incremental index in
 * sessionIndex.ts (HistoryManager.search); do not add new callers.
 *
 * Full-text search over session titles and message bodies.
 * All whitespace-separated terms must match (AND semantics), case-insensitive.
 * `loadSession` is injected so this stays testable without the sessions dir.
 */
export function searchSessions(
  metadata: BaseSessionMetadata[],
  loadSession: (sessionId: string) => Session | undefined,
  query: string,
  limit = 50,
): SessionSearchResult[] {
  const terms = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  if (terms.length === 0) {
    return [];
  }
  const results: SessionSearchResult[] = [];
  for (const meta of metadata) {
    const session = loadSession(meta.sessionId);
    const title = session?.title ?? meta.title ?? "";
    const bodyParts: string[] = [];
    for (const item of session?.history ?? []) {
      const text = renderChatMessage(item.message);
      if (text) {
        bodyParts.push(text);
      }
      for (const contextItem of item.contextItems ?? []) {
        if (contextItem?.content) {
          bodyParts.push(contextItem.content);
        }
      }
    }
    const body = bodyParts.join("\n");
    const titleLower = title.toLowerCase();
    const bodyLower = body.toLowerCase();

    let score = 0;
    let matchCount = 0;
    let allMatch = true;
    for (const term of terms) {
      const inTitle = countOccurrences(titleLower, term);
      const inBody = countOccurrences(bodyLower, term);
      if (inTitle + inBody === 0) {
        allMatch = false;
        break;
      }
      score += inTitle * 10 + Math.min(inBody, 20);
      matchCount += inTitle + inBody;
    }
    if (!allMatch) {
      continue;
    }
    results.push({
      sessionId: meta.sessionId,
      title,
      dateCreated: meta.dateCreated,
      workspaceDirectory: meta.workspaceDirectory,
      messageCount: meta.messageCount,
      snippet: makeSnippet(body || title, terms),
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
    .slice(0, Math.max(1, limit));
}

export function escapeHtml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function roleLabel(role: string): string {
  switch (role) {
    case "user":
      return "User";
    case "assistant":
      return "Assistant";
    case "system":
      return "System";
    case "tool":
      return "Tool";
    case "thinking":
      return "Thinking";
    default:
      return role;
  }
}

export function sessionToMarkdown(
  session: Session,
  exportedAt = new Date(),
): string {
  const lines: string[] = [
    `# ${session.title || "Continue session"}`,
    "",
    `Exported: ${exportedAt.toLocaleString()}`,
  ];
  if (session.workspaceDirectory) {
    lines.push(`Workspace: ${session.workspaceDirectory}`);
  }
  for (const item of session.history) {
    const text = renderChatMessage(item.message);
    if (!text) {
      continue;
    }
    lines.push("", `## ${roleLabel(item.message.role)}`, "", text);
  }
  return lines.join("\n") + "\n";
}

export function sessionToHtml(
  session: Session,
  exportedAt = new Date(),
): string {
  const title = escapeHtml(session.title || "Continue session");
  const messages = session.history
    .map((item) => {
      const text = renderChatMessage(item.message);
      if (!text) {
        return "";
      }
      const role = escapeHtml(roleLabel(item.message.role));
      // All user/model content is escaped and rendered as preformatted
      // text: exported HTML must never execute session content.
      return `<section class="msg"><h2>${role}</h2><pre>${escapeHtml(text)}</pre></section>`;
    })
    .filter(Boolean)
    .join("\n");
  const workspace = session.workspaceDirectory
    ? `<p class="meta">Workspace: ${escapeHtml(session.workspaceDirectory)}</p>`
    : "";
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'">
<title>${title}</title>
<style>
body { font-family: system-ui, sans-serif; margin: 2rem auto; max-width: 52rem; padding: 0 1rem; line-height: 1.5; }
.meta { color: #666; font-size: 0.9rem; }
.msg { border-top: 1px solid #ddd; padding: 0.5rem 0 1rem; }
.msg h2 { font-size: 1rem; margin: 0.5rem 0; }
pre { white-space: pre-wrap; word-break: break-word; font: inherit; margin: 0; }
</style>
</head>
<body>
<h1>${title}</h1>
<p class="meta">Exported: ${escapeHtml(exportedAt.toLocaleString())}</p>
${workspace}
${messages}
</body>
</html>
`;
}

export function exportSession(
  session: Session,
  format: SessionExportFormat,
  exportedAt = new Date(),
): { filename: string; content: string } {
  const safeTitle =
    (session.title || "session")
      .replace(/[^a-zA-Z0-9-_ ]/g, "")
      .trim()
      .replace(/\s+/g, "-")
      .slice(0, 60) || "session";
  if (format === "html") {
    return {
      filename: `${safeTitle}.html`,
      content: sessionToHtml(session, exportedAt),
    };
  }
  return {
    filename: `${safeTitle}.md`,
    content: sessionToMarkdown(session, exportedAt),
  };
}
