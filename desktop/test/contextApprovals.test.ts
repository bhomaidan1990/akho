import assert from "node:assert/strict";
import { test } from "node:test";
import type { Message } from "@continuedev/shared/protocol/messenger";
import type { MessageBoxOptions, MessageBoxReturnValue } from "electron";

import { IPCMessengerBase } from "../src/engine/IpcMessenger.ts";
import {
  createContextApprovals,
  forgetContextApprovals,
} from "../src/main/contextApprovals.ts";

const growth = {
  apiBase: "http://localhost:11434/",
  model: "org/qwen:7b",
  digest: "sha256:123",
  current: 2048,
  required: 3000,
  proposed: 4096,
};

const chat = { messageId: "chat", messageType: "llm/compileChat", data: {} };

function fixture(source: Message = chat) {
  const settings: Parameters<typeof createContextApprovals>[0] = {
    ollamaUrl: "http://localhost:11434",
  };
  const providers: ReturnType<Parameters<typeof createContextApprovals>[1]> =
    [];
  const prompts: MessageBoxOptions[] = [];
  const saved: string[] = [];
  const save = () =>
    saved.push(JSON.stringify(settings.contextApprovals ?? {}));
  const replies: ((choice: number) => void)[] = [];
  const consent = createContextApprovals(
    settings,
    () => providers,
    (options) => {
      prompts.push(options);
      return new Promise<MessageBoxReturnValue>((resolve) => {
        replies.push((response) =>
          resolve({ response, checkboxChecked: false }),
        );
      });
    },
    save,
  );
  const pending = Promise.withResolvers<void>();
  consent.track(source, pending.promise);
  let current = true;
  return {
    providers,
    prompts,
    saved,
    consent,
    pending,
    ask: (
      request = growth,
      id = "a",
      focused = true,
      expiresAt = Date.now() + 10000,
    ) =>
      consent.request(
        id,
        { request, chatId: "chat", expiresAt },
        () => current,
        focused,
      ),
    reply: (choice: number) => replies.shift()!(choice),
    stale: () => {
      current = false;
    },
    forget: () => forgetContextApprovals(settings, [{ consent }], save),
  };
}

test("equivalent concurrent resizes share one native choice; allow once, dismissal and denial never persist", async () => {
  const f = fixture();
  const first = f.ask();
  const second = f.ask({ ...growth, required: 3010 }, "b");
  assert.equal(f.prompts.length, 1);
  const box = f.prompts[0];
  assert.deepEqual(box.buttons, [
    "Keep current",
    "Allow once",
    "Remember up to this size",
  ]);
  assert.equal(box.defaultId, 0);
  assert.equal(box.cancelId, 0);
  for (const value of [
    "org/qwen:7b",
    "localhost:11434",
    "2048",
    "3000",
    "4096",
    "reload",
    "memory",
  ])
    assert.ok(`${box.message} ${box.detail}`.includes(value));
  f.reply(1);
  assert.deepEqual(await Promise.all([first, second]), [true, true]);
  for (const choice of [0, -1]) {
    const again = f.ask();
    f.reply(choice);
    assert.equal(await again, false);
  }
  assert.equal(f.prompts.length, 3);
  assert.deepEqual(f.saved, []);
});

test("allow once never transfers to a different concurrent chat", async () => {
  const f = fixture();
  f.consent.track({ ...chat, messageId: "other" }, f.pending.promise);
  const first = f.ask();
  const other = f.consent.request(
    "b",
    { chatId: "other", request: growth, expiresAt: Date.now() + 10000 },
    () => true,
    false,
  );
  assert.equal(f.prompts.length, 2);
  f.reply(1);
  f.reply(0);
  assert.deepEqual(await Promise.all([first, other]), [true, false]);
});

test("unfocused window still prompts when remembered size is too small", async () => {
  const f = fixture();
  const base = { ...growth, current: 8192, required: 16384, proposed: 16384 };
  const first = f.ask(base);
  f.reply(2);
  assert.equal(await first, true);
  const exact = {
    ...growth,
    current: 16384,
    required: 16869,
    proposed: 32768,
  };
  const next = f.ask(exact, "b", false);
  assert.equal(f.prompts.length, 2);
  assert.match(f.prompts[1].detail!, /16869/);
  assert.match(f.prompts[1].detail!, /32768/);
  f.reply(2);
  assert.equal(await next, true);
  assert.equal(await f.ask(exact, "c", false), true);
  assert.equal(f.prompts.length, 2);
});

test("remember only grants the same endpoint, model and digest through the approved size, until forgotten", async () => {
  const f = fixture();
  const first = f.ask();
  f.reply(2);
  assert.equal(await first, true);
  assert.match(f.saved[0], /^\{"[a-f0-9]{64}":4096\}$/);
  assert.equal(await f.ask({ ...growth, proposed: 3500 }), true);
  assert.equal(await f.ask(growth, "b", false), true); // remembered consent survives focus loss
  assert.equal(f.prompts.length, 1);
  const apiBase = "https://gpu.example";
  f.providers.push({
    id: "direct",
    provider: "ollama",
    title: "Direct",
    models: [],
    apiBase,
  });
  for (const change of [
    { apiBase },
    { model: "other" },
    { digest: "new" },
    { proposed: 8192 },
  ]) {
    const next = f.ask({ ...growth, ...change });
    f.reply(0);
    assert.equal(await next, false);
  }
  f.forget();
  assert.equal(f.saved.at(-1), "{}");
  f.consent.track(chat, f.pending.promise);
  const after = f.ask();
  f.reply(0);
  assert.equal(await after, false);
  assert.equal(f.prompts.length, 6);
});

test("managed SSH uses the remote destination across local port changes without exposing credentials", async () => {
  const f = fixture();
  const provider = {
    id: "remote",
    title: "private-title",
    provider: "ollama",
    models: [],
    key: "private-key",
    apiBase: "http://127.0.0.1:2020",
    ssh: {
      mode: "managed" as const,
      host: "gpu01",
      user: "private-user",
      sshPort: 22,
      remotePort: 11434,
    },
    sshStatus: { state: "connected" as const, port: 2020, detail: "" },
  };
  f.providers.push(provider);
  const ask = () => f.ask({ ...growth, apiBase: provider.apiBase });
  const first = ask();
  f.reply(2);
  assert.equal(await first, true);
  assert.match(f.prompts[0].detail!, /gpu01:22.*11434/);
  assert.doesNotMatch(JSON.stringify([f.prompts, f.saved]), /private-|2020/);
  provider.apiBase = "http://127.0.0.1:3030";
  provider.sshStatus.port = 3030;
  assert.equal(await ask(), true);
  assert.equal(f.prompts.length, 1);
  provider.ssh.host = "gpu02";
  const changed = ask();
  f.reply(0);
  assert.equal(await changed, false);
  assert.equal(f.prompts.length, 2);
  f.providers[0].ssh = { mode: "existing", localPort: 3030 };
  assert.equal(await ask(), false);
  assert.equal(f.prompts.length, 2);
});

test("invalid endpoints, stale requests and cancellations cannot create a grant", async () => {
  const f = fixture();
  for (const apiBase of [
    "ssh://host",
    "https://other",
    "http://u:p@localhost:11434",
    "http://localhost:11434/?token=key",
  ])
    assert.equal(await f.ask({ ...growth, apiBase }), false);
  assert.equal(await f.ask(growth, "a", true, Date.now() - 1), false);
  assert.equal(f.prompts.length, 0);
  const first = f.ask();
  const second = f.ask(growth, "b");
  f.consent.cancel("b");
  assert.equal(f.prompts[0].signal?.aborted, true);
  f.reply(2);
  assert.deepEqual(await Promise.all([first, second]), [false, false]);
  const stale = f.ask();
  f.stale();
  f.reply(2);
  assert.equal(await stale, false);
  assert.deepEqual(f.saved, []);
});

test("timeout and revocation invalidate a pending Remember choice", async (t) => {
  t.mock.timers.enable({ apis: ["Date"] });
  const f = fixture();
  const late = f.ask();
  t.mock.timers.tick(10000);
  f.reply(2);
  assert.equal(await late, false);
  const pending = f.ask();
  f.forget();
  f.reply(2);
  assert.equal(await pending, false);
  assert.deepEqual(f.saved, ["{}"]);
  assert.equal(await f.ask(), false);
  assert.equal(f.prompts.length, 2);
});

class Messenger extends IPCMessengerBase<any, any> {
  readonly engineGeneration = 1;
  readonly workspaceId = "workspace";
  frames: Message[] = [];
  _sendMsg(msg: Message) {
    this.frames.push(msg);
  }
  receive(msg: unknown) {
    this._handleData(JSON.stringify(msg) + "\r\n");
  }
}

test("engine forwards chat approval only while interactive, and abort rejects late approval", async () => {
  const ipc = new Messenger();
  const { frames } = ipc;
  assert.equal(await ipc.requestContextGrowth(growth), false);
  const controller = new AbortController();
  const result = Promise.withResolvers<boolean>();
  ipc.on("llm/compileChat", async () => {
    result.resolve(await ipc.requestContextGrowth(growth, controller.signal));
  });
  ipc.receive({ messageId: "chat", messageType: "llm/compileChat" });
  const [sent] = frames;
  assert.equal(sent.messageType, "desktop/requestContextGrowth");
  assert.equal(sent.data.chatId, "chat");
  assert.deepEqual(sent.data.request, growth);
  controller.abort();
  assert.equal(frames[1].messageType, "desktop/cancelContextGrowth");
  assert.equal(frames[1].messageId, sent.messageId);
  ipc.receive({ ...sent, data: true });
  assert.equal(await result.promise, false);
  assert.equal(ipc.pending.size, 0);
  assert.equal(ipc.idListeners.size, 0);
});

test("cancel and expiry after the dialog answered do not abort its signal", async () => {
  const f = fixture();
  const answer = f.ask(growth, "a", true, Date.now() + 30);
  f.reply(1);
  assert.equal(await answer, true);
  // Tracked work finishing cancels by id, and the expiry timer would
  // fire next. Neither may abort a settled dialog: Electron would
  // log CloseMessageBox called with nonexistent ID.
  f.consent.cancel("a");
  f.consent.cancel();
  await new Promise((resolve) => setTimeout(resolve, 60));
  assert.equal(f.prompts[0].signal?.aborted, false);
});
