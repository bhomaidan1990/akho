import * as fs from "fs";

import { BaseSessionMetadata, Session } from "../index.js";
import { ListHistoryOptions } from "../protocol/core.js";

import { NEW_SESSION_TITLE } from "@continuedev/shared/util/constants";
import {
  getSessionFilePath,
  getSessionSearchIndexPath,
  getSessionsFolderPath,
  getSessionsListPath,
} from "./paths.js";
import { SessionSearchIndex } from "./sessionIndex.js";
import { sanitizeAssistantText } from "@continuedev/shared/util/messageContent";
import {
  exportSession,
  SessionExportFormat,
  SessionSearchResult,
} from "./sessionSearchExport.js";
/**
 * A leaked tool-call marker must never be stored or reloaded.
 * Assistant and thinking text and reasoning are cleaned on save and
 * on load, so legacy sessions heal. User text, tool results, and
 * structured tool calls are preserved exactly.
 */
export function sanitizeSessionMarkers(session: Session): Session {
  const cleanContent = (content: unknown): unknown => {
    if (typeof content === "string") return sanitizeAssistantText(content);
    if (Array.isArray(content)) {
      return content.map((part) =>
        part && typeof part === "object" && part.type === "text"
          ? { ...part, text: sanitizeAssistantText(String(part.text ?? "")) }
          : part,
      );
    }
    return content;
  };
  return {
    ...session,
    history: (session.history ?? []).map((item) => {
      const role = item.message?.role;
      const message =
        role === "assistant" || role === "thinking"
          ? { ...item.message, content: cleanContent(item.message.content) }
          : item.message;
      return {
        ...item,
        message,
        ...(item.reasoning?.text
          ? {
              reasoning: {
                ...item.reasoning,
                text: sanitizeAssistantText(item.reasoning.text),
              },
            }
          : {}),
      } as Session["history"][number];
    }),
  };
}

function safeParseArray<T>(
  value: string,
  errorMessage: string = "Error parsing array",
): T[] | undefined {
  try {
    return JSON.parse(value) as T[];
  } catch (e: any) {
    console.warn(`${errorMessage}: ${e}`);
    return undefined;
  }
}

export class HistoryManager {
  private searchIndex: SessionSearchIndex | undefined;

  private getSearchIndex(): SessionSearchIndex {
    if (!this.searchIndex) {
      this.searchIndex = new SessionSearchIndex(getSessionSearchIndexPath());
    }
    return this.searchIndex;
  }

  list(options: ListHistoryOptions): BaseSessionMetadata[] {
    const filepath = getSessionsListPath();
    if (!fs.existsSync(filepath)) {
      return [];
    }
    const content = fs.readFileSync(filepath, "utf8");

    let sessions = safeParseArray<BaseSessionMetadata>(content) ?? [];
    sessions = sessions
      .filter((session: any) => {
        // Filter out old format
        return typeof session.session_id !== "string";
        // Reverse to show newest first; sessions.json is chronological by creation
      })
      .reverse();

    // Filter by workspace directory if provided
    if (options.workspaceDirectory) {
      const target = options.workspaceDirectory.toLowerCase();
      sessions = sessions.filter(
        (session) =>
          typeof session.workspaceDirectory === "string" &&
          session.workspaceDirectory.toLowerCase() === target,
      );
    }

    // Apply limit and offset
    if (options.limit) {
      const offset = options.offset || 0;
      sessions = sessions.slice(offset, offset + options.limit);
    }

    return sessions;
  }

  delete(sessionId: string) {
    // Delete a session
    const sessionFile = getSessionFilePath(sessionId);
    if (!fs.existsSync(sessionFile)) {
      throw new Error(`Session file ${sessionFile} does not exist`);
    }
    fs.unlinkSync(sessionFile);

    // Read and update the sessions list
    const sessionsListFile = getSessionsListPath();
    const sessionsListRaw = fs.readFileSync(sessionsListFile, "utf-8");
    let sessionsList =
      safeParseArray<BaseSessionMetadata>(
        sessionsListRaw,
        "Error parsing sessions.json",
      ) ?? [];

    sessionsList = sessionsList.filter(
      (session) => session.sessionId !== sessionId,
    );

    fs.writeFileSync(
      sessionsListFile,
      JSON.stringify(sessionsList, undefined, 2),
    );
    this.searchIndex?.remove(sessionId);
  }

  clearAll() {
    // The persisted search index lives in the sessions folder, so it is
    // removed with it; drop the in-memory copy too.
    fs.rmSync(getSessionsFolderPath(), { recursive: true, force: true });
    this.searchIndex?.clear();
  }

  /**
   * Full-text search over session titles and message bodies, backed by
   * the incremental index: only new/changed sessions are loaded, a
   * repeat query reads no session files at all.
   */
  search(
    query: string,
    limit = 50,
    workspaceKey?: string,
  ): SessionSearchResult[] {
    const index = this.getSearchIndex();
    index.sync(
      this.list({}),
      (sessionId) => {
        // Avoid load()'s heal-on-missing side effect during search.
        const sessionFile = getSessionFilePath(sessionId);
        if (!fs.existsSync(sessionFile)) {
          return undefined;
        }
        try {
          const session: Session = JSON.parse(
            fs.readFileSync(sessionFile, "utf8"),
          );
          session.sessionId = sessionId;
          return session;
        } catch {
          return undefined;
        }
      },
      (sessionId) => {
        try {
          const stat = fs.statSync(getSessionFilePath(sessionId));
          return { size: stat.size, mtimeMs: stat.mtimeMs };
        } catch {
          return undefined;
        }
      },
    );
    return index.search(query, limit, workspaceKey);
  }

  export(
    sessionId: string,
    format: SessionExportFormat,
  ): { filename: string; content: string } {
    return exportSession(this.load(sessionId), format);
  }

  load(sessionId: string): Session {
    try {
      const sessionFile = getSessionFilePath(sessionId);
      if (!fs.existsSync(sessionFile)) {
        return {
          history: [],
          title: NEW_SESSION_TITLE,
          workspaceDirectory: "",
          sessionId,
        };
      }
      const session: Session = JSON.parse(fs.readFileSync(sessionFile, "utf8"));
      session.sessionId = sessionId;
      return sanitizeSessionMarkers(session);
    } catch (e) {
      throw new Error(
        `The saved chat ${getSessionFilePath(sessionId)} could not be read and was left unchanged: ${e instanceof Error ? e.message : String(e)}`,
      );
    }
  }

  save(rawSession: Session) {
    const session = sanitizeSessionMarkers(rawSession);
    // A session belongs to the workspace it was first recorded under.
    // A save carrying a different workspaceDirectory (for example an old
    // GUI that restored this session into another folder and autosaved)
    // must not reattribute it; the recorded workspace wins. Adopting a
    // legacy session with no recorded workspace still works because the
    // existing value is empty then.
    let workspaceDirectory = session.workspaceDirectory;
    const existingFile = getSessionFilePath(session.sessionId);
    if (fs.existsSync(existingFile)) {
      try {
        const existing: Session = JSON.parse(
          fs.readFileSync(existingFile, "utf8"),
        );
        if (
          existing.workspaceDirectory &&
          existing.workspaceDirectory !== session.workspaceDirectory
        ) {
          workspaceDirectory = existing.workspaceDirectory;
        }
      } catch {
        // Unreadable existing file: fall through and overwrite as before.
      }
    }
    // Save the main session json file
    // Explicitely rewriting here to influence the written key order in the file!
    // e.g. id at the top, history next, etc.
    const orderedSession: Session = {
      sessionId: session.sessionId,
      title: session.title,
      workspaceDirectory,
      history: session.history,
    };
    const sessionFile = getSessionFilePath(session.sessionId);
    if (
      session.workspaceKey &&
      (!fs.existsSync(sessionFile) ||
        this.load(session.sessionId).workspaceKey === session.workspaceKey)
    ) {
      orderedSession.workspaceKey = session.workspaceKey;
    }
    if (session.mode) {
      orderedSession.mode = session.mode;
    }
    if (session.chatModelTitle !== undefined) {
      orderedSession.chatModelTitle = session.chatModelTitle;
    }
    if (session.usage !== undefined) {
      orderedSession.usage = session.usage;
    }
    if (session.plan !== undefined) {
      orderedSession.plan = session.plan;
    }
    if (session.composerState !== undefined) {
      orderedSession.composerState = session.composerState;
    }
    if (session.running) {
      orderedSession.running = true;
    }
    if (session.workspaceState) {
      orderedSession.workspaceState = session.workspaceState;
    }

    fs.writeFileSync(sessionFile, JSON.stringify(orderedSession, undefined, 2));

    // Read and update the sessions list
    const sessionsListFilePath = getSessionsListPath();
    try {
      const rawSessionsList = fs.readFileSync(sessionsListFilePath, "utf-8");

      let sessionsList: BaseSessionMetadata[];
      try {
        sessionsList = JSON.parse(rawSessionsList);
      } catch (e) {
        if (rawSessionsList.trim() === "") {
          fs.writeFileSync(sessionsListFilePath, JSON.stringify([]));
          sessionsList = [];
        } else {
          throw e;
        }
      }

      let found = false;
      const messageCount = session.history.filter(
        (item) => item.message.role === "assistant",
      ).length;
      for (const sessionMetadata of sessionsList) {
        if (sessionMetadata.sessionId === session.sessionId) {
          sessionMetadata.title = session.title;
          sessionMetadata.workspaceDirectory = workspaceDirectory;
          sessionMetadata.messageCount = messageCount;
          sessionMetadata.running = session.running;
          found = true;
          break;
        }
      }

      if (!found) {
        const sessionMetadata: BaseSessionMetadata = {
          sessionId: session.sessionId,
          title: session.title,
          dateCreated: String(Date.now()),
          workspaceDirectory,
          messageCount,
          running: session.running,
        };
        sessionsList.push(sessionMetadata);
      }

      fs.writeFileSync(
        sessionsListFilePath,
        JSON.stringify(sessionsList, undefined, 2),
      );
    } catch (error) {
      if (error instanceof SyntaxError) {
        throw new Error(
          `It looks like there is a JSON formatting error in your sessions.json file (${sessionsListFilePath}). Please fix this before creating a new session.`,
        );
      }
      throw new Error(
        `It looks like there is a validation error in your sessions.json file (${sessionsListFilePath}). Please fix this before creating a new session. Error: ${error}`,
      );
    }
    // Cheap: the next search reindexes exactly this session.
    this.searchIndex?.invalidate(session.sessionId);
  }
}

const historyManager = new HistoryManager();

export default historyManager;
