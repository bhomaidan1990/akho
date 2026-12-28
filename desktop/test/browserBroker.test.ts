import assert from "node:assert/strict";
import test from "node:test";

import {
  BrowserBroker,
  requiresBrowserActionConfirmation,
} from "../src/main/browser/browserBroker.ts";

function createBroker() {
  const persisted: Array<[string, string, unknown]> = [];
  const audit: unknown[] = [];
  const secretStore = {
    canPersist: true,
    async set(name: string, value: string, options?: unknown) {
      persisted.push([name, value, options]);
    },
    get() {
      return undefined;
    },
    names() {
      return [];
    },
    delete() {},
  };
  const broker = new BrowserBroker({
    installationId: "7e0c3f49-16b2-44c9-85c1-a6d64d76f170",
    desktopVersion: "2.10.0",
    secretStore: secretStore as never,
    appendAudit: async (_project, entry) => {
      audit.push(entry);
    },
    showPairingCode: async () => undefined,
    confirmPairing: async () => false,
    confirmAction: async () => false,
  });
  return { broker, persisted, audit };
}

test("Autonomous skips routine browser confirmations but keeps explicit gates", () => {
  const click = {
    kind: "click",
    tabHandle: "00000000-0000-4000-8000-000000000001",
    elementHandle: "00000000-0000-4000-8000-000000000002",
  } as const;
  const submit = {
    kind: "submit-form",
    tabHandle: "00000000-0000-4000-8000-000000000001",
    formHandle: "00000000-0000-4000-8000-000000000003",
  } as const;
  const javascript = {
    kind: "run-javascript",
    tabHandle: "00000000-0000-4000-8000-000000000001",
    code: "document.title",
  } as const;

  assert.equal(requiresBrowserActionConfirmation(click, false), true);
  assert.equal(requiresBrowserActionConfirmation(click, true), false);
  assert.equal(requiresBrowserActionConfirmation(click, true, true), true);
  assert.equal(requiresBrowserActionConfirmation(submit, true), true);
  assert.equal(requiresBrowserActionConfirmation(javascript, true), true);
});

test("Autonomous keeps explicit gates for cross-origin, JavaScript and Enter navigation", () => {
  const { broker } = createBroker();
  const tabHandle = "00000000-0000-4000-8000-000000000001";
  const externalHandle = "00000000-0000-4000-8000-000000000002";
  const javascriptHandle = "00000000-0000-4000-8000-000000000003";
  const metadata = (destination?: string) => ({
    label: "Continue",
    role: "link",
    elementType: "a",
    highImpact: false,
    sensitive: false,
    destination,
    createdAt: Date.now(),
  });
  (broker as any).elements.set(
    tabHandle + ":" + externalHandle,
    metadata("https://other.example:443"),
  );
  (broker as any).elements.set(
    tabHandle + ":" + javascriptHandle,
    metadata("javascript:"),
  );

  const crossOrigin = (broker as any).classifyMutation(
    { kind: "click", tabHandle, elementHandle: externalHandle },
    "https://example.com:443",
  );
  const javascriptLink = (broker as any).classifyMutation(
    { kind: "click", tabHandle, elementHandle: javascriptHandle },
    "https://example.com:443",
  );
  const enter = (broker as any).classifyMutation(
    { kind: "press-key", tabHandle, key: "Enter" },
    "https://example.com:443",
  );
  const plannedJavascriptLink = (broker as any).classifyMutation(
    {
      kind: "action-plan",
      tabHandle,
      actions: [{ kind: "click", elementHandle: javascriptHandle }],
    },
    "https://example.com:443",
  );

  assert.equal(crossOrigin.requiresExplicitApproval, true);
  assert.equal(javascriptLink.requiresExplicitApproval, true);
  assert.equal(enter.requiresExplicitApproval, true);
  assert.equal(plannedJavascriptLink.ok, false);
  assert.equal(plannedJavascriptLink.code, "unsupported");
});

test("cancelling an active browser request rejects it and latches Stop", async () => {
  const { broker, persisted, audit } = createBroker();
  const clientMessages: unknown[] = [];
  const client = {
    send(message: unknown) {
      clientMessages.push(message);
    },
    close() {},
  };
  let rejected = false;
  const pendingResult = new Promise<never>((_resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error("test timeout")), 60_000);
    (broker as any).session = {
      client,
      sessionId: "session-id",
      profileId: "profile-id",
      pairingId: "pairing-id",
      workspaceId: "workspace-id",
      engineGeneration: 3,
      continueSessionId: "continue-session-id",
      browserRunId: "browser-run-id",
      epoch: 0,
      sendKey: {} as CryptoKey,
      receiveKey: {} as CryptoKey,
      sendNoncePrefix: new Uint8Array(4),
      receiveNoncePrefix: new Uint8Array(4),
      sendSequence: 0,
      receiveSequence: 0,
      startedAt: Date.now(),
      pending: new Map([
        [
          "4cfe4c8f-c59d-4c8b-9f32-5b76d43c71bd",
          {
            resolve() {},
            reject,
            timeout,
          },
        ],
      ]),
    };
  });
  void pendingResult.catch(() => {
    rejected = true;
  });
  (broker as any).client = client;
  (broker as any).pairings.set("profile-id", {
    pairingId: "pairing-id",
    profileId: "profile-id",
  });
  (broker as any).activeRequests.set("4cfe4c8f-c59d-4c8b-9f32-5b76d43c71bd", {
    workspaceId: "workspace-id",
    engineGeneration: 3,
    continueSessionId: "continue-session-id",
  });

  const result = await broker.cancelAgentRequest(
    {
      workspaceId: "workspace-id",
      engineGeneration: 3,
      continueSessionId: "continue-session-id",
      isCurrent: () => true,
    },
    "4cfe4c8f-c59d-4c8b-9f32-5b76d43c71bd",
    "continue-session-id",
  );

  await Promise.resolve();
  assert.deepEqual(result, { cancelled: true });
  assert.equal(rejected, true);
  assert.deepEqual(clientMessages, [{ type: "browser:stop" }]);
  assert.ok(
    persisted.some(
      ([name, value]) => name === "BROWSER_STOP_LATCH" && value === "true",
    ),
  );
  assert.equal(audit.length, 1);
  assert.equal((broker as any).isStopped, true);
});

test("rejects SecretStore references in direct fills and bounded plans", () => {
  const { broker } = createBroker();
  (broker as any).elements.set("tab-handle:element-handle", {
    label: "Company",
    role: "textbox",
    elementType: "text",
    highImpact: false,
    sensitive: false,
    createdAt: Date.now(),
  });
  const value = "${{ secrets.OPENAI_API_KEY }}";
  const direct = (broker as any).classifyMutation(
    {
      kind: "fill",
      tabHandle: "tab-handle",
      elementHandle: "element-handle",
      value,
    },
    "https://example.com:443",
  );
  const selected = (broker as any).classifyMutation(
    {
      kind: "select",
      tabHandle: "tab-handle",
      elementHandle: "element-handle",
      value,
    },
    "https://example.com:443",
  );
  const planned = (broker as any).classifyMutation(
    {
      kind: "action-plan",
      tabHandle: "tab-handle",
      actions: [
        {
          kind: "fill",
          elementHandle: "element-handle",
          value,
        },
      ],
    },
    "https://example.com:443",
  );

  assert.equal(direct.ok, false);
  assert.equal(direct.code, "sensitive-field");
  assert.equal(selected.ok, false);
  assert.equal(selected.code, "sensitive-field");
  assert.equal(planned.ok, false);
  assert.equal(planned.code, "sensitive-field");
});

test("renders exact fill values with control characters escaped", () => {
  const { broker } = createBroker();
  const detail = (broker as any).describeAction(
    {
      kind: "fill",
      tabHandle: "tab-handle",
      elementHandle: "element-handle",
      value: "first line\nsecond line\u202e",
    },
    { label: "Company\nApprove\u202e", role: "textbox\u202e" },
  );

  assert.match(detail, /JSON-escaped/);
  assert.match(detail, /Company\\nApprove\\u202e/);
  assert.match(detail, /textbox\\u202e/);
  assert.match(detail, /first line\\nsecond line\\u202e/);
  assert.equal(detail.includes("first line\nsecond line"), false);
});

test("rejects mutation approvals that cannot be displayed in full", () => {
  const { broker } = createBroker();
  (broker as any).elements.set("tab-handle:element-handle", {
    label: "Company",
    role: "textbox",
    elementType: "text",
    highImpact: false,
    sensitive: false,
    createdAt: Date.now(),
  });
  const direct = (broker as any).classifyMutation(
    {
      kind: "fill",
      tabHandle: "tab-handle",
      elementHandle: "element-handle",
      value: "x".repeat(2050),
    },
    "https://example.com:443",
  );
  const planned = (broker as any).classifyMutation(
    {
      kind: "action-plan",
      tabHandle: "tab-handle",
      actions: [
        {
          kind: "fill",
          elementHandle: "element-handle",
          value: "x".repeat(1100),
        },
        {
          kind: "fill",
          elementHandle: "element-handle",
          value: "y".repeat(1100),
        },
      ],
    },
    "https://example.com:443",
  );

  assert.equal(direct.ok, false);
  assert.equal(direct.code, "unsupported");
  assert.equal(planned.ok, false);
  assert.equal(planned.code, "unsupported");
});

test("does not cancel a request from a different workspace generation", async () => {
  const { broker, persisted } = createBroker();
  const client = { send() {}, close() {} };
  const timeout = setTimeout(() => undefined, 60_000);
  let rejected = false;
  (broker as any).activeRequests.set("4cfe4c8f-c59d-4c8b-9f32-5b76d43c71bd", {
    workspaceId: "workspace-id",
    engineGeneration: 3,
    continueSessionId: "continue-session-id",
  });
  (broker as any).session = {
    client,
    sessionId: "session-id",
    profileId: "profile-id",
    pairingId: "pairing-id",
    workspaceId: "workspace-id",
    engineGeneration: 3,
    continueSessionId: "continue-session-id",
    browserRunId: "browser-run-id",
    epoch: 0,
    sendKey: {} as CryptoKey,
    receiveKey: {} as CryptoKey,
    sendNoncePrefix: new Uint8Array(4),
    receiveNoncePrefix: new Uint8Array(4),
    sendSequence: 0,
    receiveSequence: 0,
    startedAt: Date.now(),
    pending: new Map([
      [
        "4cfe4c8f-c59d-4c8b-9f32-5b76d43c71bd",
        {
          resolve() {},
          reject() {
            rejected = true;
          },
          timeout,
        },
      ],
    ]),
  };

  const result = await broker.cancelAgentRequest(
    {
      workspaceId: "workspace-id",
      engineGeneration: 4,
      continueSessionId: "continue-session-id",
      isCurrent: () => false,
    },
    "4cfe4c8f-c59d-4c8b-9f32-5b76d43c71bd",
    "continue-session-id",
  );

  clearTimeout(timeout);
  assert.deepEqual(result, { cancelled: false });
  assert.equal(rejected, false);
  assert.equal(persisted.length, 0);
});

test("cancelling during the session handshake rejects setup and latches Stop", async () => {
  const { broker, persisted, audit } = createBroker();
  const clientMessages: unknown[] = [];
  const client = {
    send(message: unknown) {
      clientMessages.push(message);
    },
    close() {},
  };
  let rejected = false;
  const timeout = setTimeout(() => undefined, 60_000);
  (broker as any).client = client;
  (broker as any).activeProfileId = "profile-id";
  (broker as any).pairings.set("profile-id", {
    pairingId: "pairing-id",
    profileId: "profile-id",
  });
  (broker as any).activeRequests.set("4cfe4c8f-c59d-4c8b-9f32-5b76d43c71bd", {
    workspaceId: "workspace-id",
    engineGeneration: 3,
    continueSessionId: "continue-session-id",
  });
  (broker as any).pendingSession = {
    baseTranscript: {
      workspaceId: "workspace-id",
      engineGeneration: 3,
      continueSessionId: "continue-session-id",
    },
    timeout,
    reject() {
      rejected = true;
    },
  };

  const result = await broker.cancelAgentRequest(
    {
      workspaceId: "workspace-id",
      engineGeneration: 3,
      continueSessionId: "continue-session-id",
      isCurrent: () => true,
    },
    "4cfe4c8f-c59d-4c8b-9f32-5b76d43c71bd",
    "continue-session-id",
  );

  assert.deepEqual(result, { cancelled: true });
  assert.equal(rejected, true);
  assert.deepEqual(clientMessages, [{ type: "browser:stop" }]);
  assert.ok(
    persisted.some(
      ([name, value]) => name === "BROWSER_STOP_LATCH" && value === "true",
    ),
  );
  assert.equal(audit.length, 1);
});

test("durable audit failure stops the session and persists the Stop latch", async () => {
  const { broker, persisted } = createBroker();
  (broker as any).stopped = false;
  const clientMessages: unknown[] = [];
  (broker as any).client = {
    send(message: unknown) {
      clientMessages.push(message);
    },
    close() {},
  };
  (broker as any).options.appendAudit = async () => {
    throw new Error("audit disk failure");
  };

  const project = {
    workspaceId: "workspace-id",
    engineGeneration: 3,
    continueSessionId: "continue-session-id",
    isCurrent: () => true,
  };
  const pairing = { pairingId: "pairing-id", profileId: "profile-id" };
  const session = {
    sessionId: "session-id",
    browserRunId: "browser-run-id",
  };

  await assert.rejects(
    (broker as any).audit(
      project,
      pairing,
      session,
      { kind: "list-tabs" },
      undefined,
      "request",
      "none",
    ),
    /audit disk failure/,
  );

  assert.equal(broker.isStopped, true);
  assert.deepEqual(clientMessages, [{ type: "browser:stop" }]);
  assert.ok(
    persisted.some(
      ([name, value]) => name === "BROWSER_STOP_LATCH" && value === "true",
    ),
  );
});
