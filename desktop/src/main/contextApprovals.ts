import type { IDE } from "@continuedev/shared";
import type { SshStatus } from "@continuedev/shared/editor";
import type { Message } from "@continuedev/shared/protocol/messenger";
import { createHash } from "node:crypto";

import { isContextGrowthSource } from "../engine/IpcMessenger.ts";
import { DEFAULT_REQUEST_TIMEOUT_MS } from "../ipc/envelope.ts";
import { sshEndpoint, validateSsh } from "./ollamaSsh.ts";
import type { ProviderSettingsEntry } from "./providerSettings.ts";

type Growth = Parameters<NonNullable<IDE["requestContextGrowth"]>>[0];
type Provider = ProviderSettingsEntry & { sshStatus?: SshStatus };
type Settings = {
  ollamaUrl: string;
  contextApprovals?: Record<string, number>;
};

function endpoint(base?: string) {
  if (typeof base !== "string" || !URL.canParse(base)) return;
  const url = new URL(base);
  if (
    !["http:", "https:"].includes(url.protocol) ||
    url.username ||
    url.password ||
    url.search ||
    url.hash
  )
    return;
  return url.href.replace(/\/+$/, "");
}

function identity(request: Growth, ollamaUrl: string, providers: Provider[]) {
  const base = endpoint(request?.apiBase);
  if (!base) return;
  const { model, digest, current, required, proposed } = request;
  if (
    typeof model !== "string" ||
    !/^[\w.-]+(?:\/[\w.-]+)*(?::[\w.-]+)?$/.test(model) ||
    (digest !== undefined && typeof digest !== "string") ||
    ![current, required, proposed].every(Number.isSafeInteger) ||
    current <= 0 ||
    required <= current ||
    proposed < required
  )
    return;
  const matches = providers.filter((p) => endpoint(p.apiBase) === base);
  if (matches.length > 1 || matches.some((p) => p.provider !== "ollama"))
    return;
  const provider = matches[0];
  let destination = new URL(base).origin;
  let target: unknown = [provider?.id, base];
  if (provider?.ssh) {
    const ssh = validateSsh(provider.ssh);
    const status = provider.sshStatus;
    if (
      ssh.mode !== "managed" ||
      status?.state !== "connected" ||
      !status.port ||
      endpoint(sshEndpoint(status.port)) !== base
    )
      return;
    target = ["ssh", provider.id, ssh.host, ssh.sshPort, ssh.remotePort];
    destination = `SSH ${ssh.host}${ssh.sshPort ? `:${ssh.sshPort}` : ""}, remote Ollama port ${ssh.remotePort}`;
  } else if (!provider && base !== endpoint(ollamaUrl)) return;
  const key = createHash("sha256")
    .update(JSON.stringify(["ollama", target, model, digest]))
    .digest("hex");
  return { key, destination };
}

export function forgetContextApprovals(
  settings: Settings,
  projects: { consent: { cancel(): void } }[],
  save: () => void,
) {
  for (const project of projects) project.consent.cancel();
  delete settings.contextApprovals;
  save();
}

export interface ContextApprovalPrompt {
  type: string;
  buttons: string[];
  defaultId: number;
  cancelId: number;
  noLink: boolean;
  signal: AbortSignal;
  message: string;
  detail: string;
}

export function createContextApprovals(
  settings: Settings,
  providers: () => Provider[],
  show: (options: ContextApprovalPrompt) => Promise<{ response: number }>,
  save: () => void,
) {
  const pending = new Map<
    string,
    {
      controller: AbortController;
      ids: Set<string>;
      answer: Promise<boolean>;
      settled: boolean;
    }
  >();
  const chats = new Set<string>();

  function track(msg: Message, pending: Promise<unknown>) {
    if (!isContextGrowthSource(msg)) return;
    const { messageId } = msg;
    chats.add(messageId);
    const done = () => cancel(messageId);
    void pending.then(done, done);
  }

  function remembered(key: string, proposed: number) {
    const limit = settings.contextApprovals?.[key];
    return (
      limit !== undefined && Number.isSafeInteger(limit) && limit >= proposed
    );
  }

  function cancel(id?: string) {
    if (id === undefined) chats.clear();
    else chats.delete(id);
    for (const [key, prompt] of pending) {
      if (id === undefined || prompt.ids.has(id)) {
        pending.delete(key);
        // Aborting after the card already answered would settle a
        // decision that no longer exists; only abort while pending.
        if (!prompt.settled) prompt.controller.abort();
      }
    }
  }

  async function request(
    id: string,
    data: { chatId: string; request: Growth; expiresAt: number },
    isCurrent: () => boolean,
    focused: boolean,
  ): Promise<boolean> {
    try {
      const { chatId, request, expiresAt } = data;
      const remaining = expiresAt - Date.now();
      if (
        !Number.isSafeInteger(expiresAt) ||
        remaining <= 0 ||
        remaining > DEFAULT_REQUEST_TIMEOUT_MS ||
        !chats.has(chatId) ||
        !isCurrent()
      )
        return false;
      const target = identity(request, settings.ollamaUrl, providers());
      if (!target) return false;
      const { key, destination } = target;
      const { current, required, proposed, model } = request;
      const promptKey = JSON.stringify([chatId, key, current, proposed]);
      const open = pending.get(promptKey);
      if (open) {
        open.ids.add(id).add(chatId);
        return (
          (await open.answer) &&
          chats.has(chatId) &&
          isCurrent() &&
          Date.now() < expiresAt
        );
      }
      // A remembered approval is prior consent: honor it even when
      // the window lost focus after sending, instead of silently
      // denying growth of a small loaded window (e.g. 4096 of a
      // 131072 trained model) into a raw compile failure. A new
      // prompt still requires focus, so consent never transfers
      // to an unfocused chat.
      if (remembered(key, proposed)) return true;
      if (!focused) return false;
      const controller = new AbortController();
      const signal = controller.signal;
      // Own timer instead of AbortSignal.timeout so expiry is
      // cleared as soon as the user answers the in-app card.
      const entry: {
        controller: AbortController;
        ids: Set<string>;
        answer: Promise<boolean>;
        settled: boolean;
      } = {
        controller,
        ids: new Set([id, chatId]),
        answer: undefined as unknown as Promise<boolean>,
        settled: false,
      };
      const timer = setTimeout(() => {
        if (!entry.settled) controller.abort();
      }, remaining);
      timer.unref?.();
      const answer = show({
        type: "question",
        buttons: ["Keep current", "Allow once", "Remember up to this size"],
        defaultId: 0,
        cancelId: 0,
        noLink: true,
        signal,
        message: `Increase the context window for ${model}?`,
        detail:
          `Ollama destination: ${destination}\n\n` +
          `This chat needs ${required} tokens for the prompt and reply. The current window is ${current} tokens. ` +
          `Increasing it to ${proposed} tokens may reload the model and use more RAM or GPU memory on the server.\n\n` +
          "Remember applies to this model and destination across projects. Revoke it in File > Forget context approvals.",
      })
        .then((result) => {
          entry.settled = true;
          clearTimeout(timer);
          return result;
        })
        .then(({ response }) => {
          if (
            signal.aborted ||
            Date.now() >= expiresAt ||
            !chats.has(chatId) ||
            !isCurrent() ||
            identity(request, settings.ollamaUrl, providers())?.key !== key
          )
            return false;
          if (response !== 2) return response === 1;
          if (remembered(key, proposed)) return true;
          const previous = settings.contextApprovals;
          settings.contextApprovals = { ...previous, [key]: proposed };
          try {
            save();
          } catch {
            settings.contextApprovals = previous;
            return false;
          }
          return true;
        })
        .finally(() => {
          entry.settled = true;
          clearTimeout(timer);
          if (pending.get(promptKey)?.controller === controller)
            pending.delete(promptKey);
        });
      entry.answer = answer;
      pending.set(promptKey, entry);
      return await answer;
    } catch {
      return false;
    }
  }

  return { track, request, cancel };
}
