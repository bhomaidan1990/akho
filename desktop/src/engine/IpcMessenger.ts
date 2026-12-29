import type { IDE } from "@continuedev/shared";
import type { IProtocol } from "@continuedev/shared/protocol";
import type {
  IMessenger,
  Message,
} from "@continuedev/shared/protocol/messenger";
import {
  describeError,
  errorLogLine,
  redactSecrets,
} from "@continuedev/shared/util/errorReport";
import { recordFailure } from "../../../backend/diagnostics/failureLedger.ts";
import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";

import {
  DEFAULT_REQUEST_TIMEOUT_MS,
  LineBuffer,
  MAX_MESSAGE_BYTES,
  PendingRequests,
  stampEnvelope,
  validateEnvelope,
} from "../ipc/envelope.ts";

export function isContextGrowthSource({ messageType }: Message) {
  return messageType === "llm/compileChat" || messageType === "llm/streamChat";
}

export class IPCMessengerBase<
  ToProtocol extends IProtocol,
  FromProtocol extends IProtocol,
> implements IMessenger<ToProtocol, FromProtocol> {
  _sendMsg(message: Message) {
    throw new Error("Not implemented");
  }

  typeListeners = new Map<keyof ToProtocol, ((message: Message) => any)[]>();
  idListeners = new Map<string, (message: Message) => any>();

  /** Generation assigned by main via env; absent = headless/CLI mode. */
  readonly engineGeneration = process.env.CONTINUE_ENGINE_GENERATION
    ? Number(process.env.CONTINUE_ENGINE_GENERATION)
    : undefined;
  /** Workspace assigned by main via env; absent = headless/CLI mode. */
  readonly workspaceId = process.env.CONTINUE_WORKSPACE_ID || undefined;
  readonly pending = new PendingRequests<any>();
  private readonly requestId = new AsyncLocalStorage<string>();

  private _handleLine(line: string) {
    try {
      const checked = validateEnvelope(line, {
        engineGeneration: this.engineGeneration,
        workspaceId: this.workspaceId,
      });
      if (!checked.ok) {
        console.error(
          `Dropping IPC message (${checked.reason}): ${checked.detail}`,
        );
        return;
      }
      const msg = checked.message;
      if (
        msg.messageType === "desktop/requestContextGrowth" &&
        (msg.engineGeneration !== this.engineGeneration ||
          msg.workspaceId !== this.workspaceId)
      )
        return;
      const reply = this.idListeners.get(msg.messageId);
      if (reply) {
        reply(msg);
        return;
      }
      if (msg.messageType === "showToast" && !Array.isArray(msg.data)) {
        return;
      }

      const listeners = this.typeListeners.get(msg.messageType as any);
      const invoke = async (handler: (message: Message) => any) => {
        try {
          const response = await handler(msg);
          if (
            response &&
            typeof response[Symbol.asyncIterator] === "function"
          ) {
            let next = await response.next();
            while (!next.done) {
              this.send(
                msg.messageType,
                {
                  done: false,
                  content: next.value,
                  status: "success",
                },
                msg.messageId,
              );
              next = await response.next();
            }
            this.send(
              msg.messageType,
              {
                done: true,
                content: next.value,
                status: "success",
              },
              msg.messageId,
            );
          } else {
            this.send(
              msg.messageType,
              {
                done: true,
                content: response,
                status: "success",
              },
              msg.messageId,
            );
          }
        } catch (e: any) {
          this.send(
            msg.messageType,
            { done: true, error: e.message, status: "error" },
            msg.messageId,
          );
          if (e?.name === "AbortError") return;
          // Oversized result: caller got the error frame and owns fallback or surfacing.
          if (/IPC limit/.test(String(e?.message ?? ""))) return;

          // Secret-bearing handlers: log the type only, never the error
          // (provider errors can echo credentials).
          const report = describeError(String(msg.messageType), e);
          if (
            /^(secrets\/|config\/(addModel|addCustomProviderModel|updateCustomProviderModel|removeCustomProviderModel|listCustomProviderModels|deleteModel|testCustomProvider|addOpenAiKey)|onboarding\/complete|addAutocompleteModel|models\/fetch)$/.test(
              String(msg.messageType),
            )
          ) {
            console.warn(errorLogLine({ ...report, message: "[not logged]" }));
            recordFailure({
              report: { ...report, message: "[not logged]" },
              engineGeneration: this.engineGeneration,
              workspaceId: this.workspaceId,
            });
          } else {
            recordFailure({
              report,
              engineGeneration: this.engineGeneration,
              workspaceId: this.workspaceId,
            });
            if (this.shouldLogError(report.source, report.message)) {
              console.warn(
                `${errorLogLine(report)}\n${redactSecrets(String(e?.stack ?? ""))}`,
              );
            }
          }
          this._onErrorHandlers.forEach((handler) => {
            handler(msg, e);
          });
        }
      };
      if (isContextGrowthSource(msg)) {
        this.requestId.run(msg.messageId, () => listeners?.forEach(invoke));
      } else {
        listeners?.forEach(invoke);
      }
    } catch (e) {
      let truncatedLine = line;
      if (line.length > 200) {
        truncatedLine =
          line.substring(0, 100) + "..." + line.substring(line.length - 100);
      }
      // The line may contain a secret; log only its length.
      console.error(
        `Error parsing engine message line (${truncatedLine.length} chars)`,
      );
      return;
    }
  }

  private _lines = new LineBuffer();
  private recentErrorLogs = new Map<string, number>();

  private shouldLogError(source: string, message: string): boolean {
    const key = `${source}|${message}`;
    const now = Date.now();
    const last = this.recentErrorLogs.get(key) ?? 0;
    if (now - last < 30_000) return false;
    this.recentErrorLogs.set(key, now);
    if (this.recentErrorLogs.size > 256) this.recentErrorLogs.clear();
    return true;
  }

  protected _handleData(data: Buffer | string) {
    this._lines.push(data.toString()).forEach((line) => this._handleLine(line));
  }

  private _onErrorHandlers: ((message: Message, error: Error) => void)[] = [];

  onError(handler: (message: Message, error: Error) => void) {
    this._onErrorHandlers.push(handler);
  }

  request<T extends keyof FromProtocol>(
    messageType: T,
    data: FromProtocol[T][0],
  ): Promise<FromProtocol[T][1]> {
    return this.requestWithId(messageType, data, randomUUID());
  }

  private requestWithId<T extends keyof FromProtocol>(
    messageType: T,
    data: FromProtocol[T][0],
    messageId: string,
  ): Promise<FromProtocol[T][1]> {
    const promise = this.pending.register(messageId, this.engineGeneration);
    const handler = (msg: Message) => {
      if (
        messageType === "desktop/requestContextGrowth" &&
        msg.messageType !== messageType
      )
        return;
      this.pending.settle(messageId, msg.data, (msg as any).engineGeneration);
      this.idListeners.delete(messageId);
    };
    this.idListeners.set(messageId, handler);
    // Timeout / generation-end rejection must not leak the listener.
    promise.catch(() => this.idListeners.delete(messageId));
    this.send(messageType, data, messageId);
    return promise;
  }

  requestContextGrowth: NonNullable<IDE["requestContextGrowth"]> = async (
    request,
    signal,
  ) => {
    const chatId = this.requestId.getStore();
    if (
      !chatId ||
      !this.engineGeneration ||
      !this.workspaceId ||
      signal?.aborted
    )
      return false;
    const id = randomUUID();
    const cancel = () => {
      this.idListeners.delete(id);
      this.pending.settle(id, false, this.engineGeneration);
      this.send("desktop/cancelContextGrowth", undefined, id);
    };
    signal?.addEventListener("abort", cancel, { once: true });
    try {
      const approved = await this.requestWithId(
        "desktop/requestContextGrowth",
        { chatId, request, expiresAt: Date.now() + DEFAULT_REQUEST_TIMEOUT_MS },
        id,
      );
      return approved === true && !signal?.aborted;
    } catch {
      return false;
    } finally {
      signal?.removeEventListener("abort", cancel);
    }
  };

  /** Reject every in-flight request; called on stdin close / SIGTERM. */
  shutdown(reason = "Engine shutting down") {
    this.pending.rejectAll("engine-exit", reason);
    this.idListeners.clear();
  }

  send<T extends keyof FromProtocol>(
    messageType: T,
    data: FromProtocol[T][0],
    messageId?: string,
  ): string {
    messageId = messageId ?? randomUUID();
    const msg: Message = stampEnvelope(
      { messageType: messageType as string, data, messageId },
      {
        engineGeneration: this.engineGeneration,
        workspaceId: this.workspaceId,
      },
    );
    this._sendMsg(msg);
    return messageId;
  }

  invoke<T extends keyof ToProtocol>(
    messageType: T,
    data: ToProtocol[T][0],
  ): ToProtocol[T][1] {
    return this.typeListeners.get(messageType)?.[0]?.({
      messageId: randomUUID(),
      messageType: messageType as string,
      data,
    });
  }

  on<T extends keyof ToProtocol>(
    messageType: T,
    handler: (
      message: Message<ToProtocol[T][0]>,
    ) => Promise<ToProtocol[T][1]> | ToProtocol[T][1],
  ): void {
    if (!this.typeListeners.has(messageType)) {
      this.typeListeners.set(messageType, []);
    }
    this.typeListeners.get(messageType)?.push(handler);
  }
}

export class IpcMessenger<
  ToProtocol extends IProtocol,
  FromProtocol extends IProtocol,
>
  extends IPCMessengerBase<ToProtocol, FromProtocol>
  implements IMessenger<ToProtocol, FromProtocol>
{
  constructor() {
    super();
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (data) => this._handleData(data));
    process.stdin.on("close", () => {
      this.shutdown("Engine stdin closed");
      process.exit(0);
    });
    // Main stops the engine tree with SIGTERM (PR-2.2): reject pending
    // IPC and exit promptly so main's grace timer need not SIGKILL.
    // Grandchildren (MCP stdio servers) get the same group SIGTERM.
    for (const signal of ["SIGTERM", "SIGINT"] as const) {
      process.on(signal, () => {
        this.shutdown(`Engine received ${signal}`);
        process.exit(0);
      });
    }
  }

  _sendMsg(msg: Message) {
    const line = JSON.stringify(msg);
    if (
      msg.data?.status === "success" &&
      Buffer.byteLength(line) > MAX_MESSAGE_BYTES
    ) {
      throw new Error(
        `Result exceeds the ${MAX_MESSAGE_BYTES}-byte IPC limit. Use smaller batches or downscale large images before reading them.`,
      );
    }
    process.stdout.write(line + "\r\n");
  }
}
