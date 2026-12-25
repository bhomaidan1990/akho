import {
  BROWSER_CAPABILITY_VERSION,
  BROWSER_PROTOCOL_MINOR_VERSION,
  browserCapabilitySetHash,
  encodeCanonicalTranscript,
  sha256,
  decryptBrowserFrame,
  deriveSharedSecret,
  deriveTrafficKeys,
  encryptBrowserFrame,
  fromBase64,
  generateEphemeralKeyPair,
  generateSigningIdentity,
  importEphemeralPublicKey,
  importSigningPublicKey,
  publicKeyFingerprint,
  signTranscript,
  shortAuthenticationString,
  toBase64,
  verifyTranscript,
} from "../../shared/contracts/browserCrypto.ts";
import { canonicalOrigin } from "./grantFlow.js";
import { detachDebugger, readConsole, runJavaScript } from "./pageDebugger.js";

const NATIVE_HOST = "com.continue.desktop";
const EXTENSION_ID = "pjnnfabgdliijhdadaiaagbagjgehfnf";
const STOPPED_PORT_IDLE_MS = 60_000;
const STARTED_PORT_IDLE_MS = 30 * 60_000;
const MAX_TAB_LIST_BYTES = 16 * 1024;

let nativePort;
let selectedInstallationId;
let instances = [];
let profileId;
let signingIdentity;
let pairing;
let pendingPairing;
let session;
let sessionQueue = Promise.resolve();
let startWaiter;
let discoverWaiter;
const CONTROL_START_DOMAIN = "continue-browser-control-start-v1";
const CONTROL_STOP_DOMAIN = "continue-browser-control-stop-v1";
let stopLatched = true;
let idleTimer;
let activity = [];
const tabHandles = new Map();

const idb = (() => {
  let dbPromise;
  function openDb() {
    if (!dbPromise) {
      dbPromise = new Promise((resolve, reject) => {
        const request = indexedDB.open("continue-browser-identity", 1);
        request.onupgradeneeded = () => {
          const db = request.result;
          if (!db.objectStoreNames.contains("identity")) {
            db.createObjectStore("identity");
          }
        };
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });
    }
    return dbPromise;
  }
  async function get(key) {
    const db = await openDb();
    return await new Promise((resolve, reject) => {
      const request = db
        .transaction("identity", "readonly")
        .objectStore("identity")
        .get(key);
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
  }
  async function put(key, value) {
    const db = await openDb();
    await new Promise((resolve, reject) => {
      const transaction = db.transaction("identity", "readwrite");
      transaction.objectStore("identity").put(value, key);
      transaction.oncomplete = () => resolve();
      transaction.onerror = () => reject(transaction.error);
      transaction.onabort = () => reject(transaction.error);
    });
  }
  async function remove(key) {
    const db = await openDb();
    await new Promise((resolve, reject) => {
      const transaction = db.transaction("identity", "readwrite");
      transaction.objectStore("identity").delete(key);
      transaction.oncomplete = () => resolve();
      transaction.onerror = () => reject(transaction.error);
      transaction.onabort = () => reject(transaction.error);
    });
  }
  return { get, put, remove };
})();

async function identity() {
  if (!profileId) {
    profileId = await idb.get("profileId");
    if (!profileId) {
      profileId = crypto.randomUUID();
      await idb.put("profileId", profileId);
    }
  }
  if (!signingIdentity) {
    signingIdentity = await idb.get("signingIdentity");
    if (!signingIdentity) {
      const generated = await generateSigningIdentity();
      signingIdentity = {
        publicKey: generated.publicKey,
        privateKey: generated.privateKey,
        publicKeySpki: generated.publicKeySpki,
      };
      // The private CryptoKey is non-extractable and remains in IndexedDB.
      await idb.put("signingIdentity", signingIdentity);
    }
  }
  return { profileId, ...signingIdentity };
}

function emit(type, data = {}) {
  void chrome.runtime.sendMessage({ ...data, type }).catch(() => undefined);
}

function note(message, level = "info") {
  activity = [
    { at: Date.now(), level, message: String(message).slice(0, 180) },
    ...activity,
  ].slice(0, 30);
  void chrome.storage.local.set({ browserActivity: activity });
  emit("browser:activity", { activity });
}

function fail(code, message) {
  return { ok: false, code, message };
}

function originOf(url) {
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:")
      return undefined;
    return parsed.origin;
  } catch {
    return undefined;
  }
}

function exactOriginPattern(origin) {
  return `${canonicalOrigin(origin)}/*`;
}

function inSessionOrder(step) {
  const run = sessionQueue.then(step);
  sessionQueue = run.catch(() => undefined);
  return run;
}

async function originIsGranted(origin) {
  const permissionPattern = exactOriginPattern(origin);
  const contains = await chrome.permissions.contains({
    origins: [permissionPattern],
  });
  const stored = await chrome.storage.local.get({ desktopOriginGrants: [] });
  return (
    contains &&
    Array.isArray(stored.desktopOriginGrants) &&
    stored.desktopOriginGrants.includes(canonicalOrigin(origin))
  );
}

function clearIdleTimer() {
  if (idleTimer) clearTimeout(idleTimer);
  idleTimer = undefined;
}

function refreshIdleTimer() {
  clearIdleTimer();
  if (!nativePort || pendingPairing) return;
  idleTimer = setTimeout(
    () => disconnectNative("idle-timeout"),
    stopLatched ? STOPPED_PORT_IDLE_MS : STARTED_PORT_IDLE_MS,
  );
}

function latchStop() {
  stopLatched = true;
  session = undefined;
  tabHandles.clear();
  detachDebugger();
  return chrome.storage.local.set({
    browserStopLatched: true,
    desktopOriginGrants: [],
  });
}

function disconnectNative(reason) {
  clearIdleTimer();
  const port = nativePort;
  nativePort = undefined;
  pendingPairing = undefined;
  void latchStop();
  if (port) {
    try {
      port.disconnect();
    } catch {
      /* already disconnected */
    }
  }
  note(`Desktop bridge disconnected (${reason})`, "warning");
  emit("browser:state", {
    connected: false,
    paired: !!pairing,
    stopped: true,
    challenge: null,
  });
}

function sendNative(message) {
  if (!nativePort)
    throw new Error("Desktop Native Messaging port is not connected");
  nativePort.postMessage(message);
  refreshIdleTimer();
}

async function connectNative() {
  if (nativePort) disconnectNative("reconnect");
  nativePort = chrome.runtime.connectNative(NATIVE_HOST);
  nativePort.onMessage.addListener((message) => {
    void handleNativeMessage(message).catch((error) => {
      note(
        error instanceof Error ? error.message : "Native Messaging error",
        "error",
      );
    });
  });
  nativePort.onDisconnect.addListener(() => {
    const error = chrome.runtime.lastError?.message ?? "Native host closed";
    nativePort = undefined;
    pendingPairing = undefined;
    clearIdleTimer();
    void latchStop();
    note(error, "warning");
    emit("browser:state", {
      connected: false,
      paired: !!pairing,
      stopped: true,
      challenge: null,
    });
  });
  sendNative({ type: "bridge:discover" });
  note("Looking for Continue Desktop instances");
  return true;
}

async function discover() {
  return await new Promise((resolve, reject) => {
    // chrome.runtime.sendMessage does not deliver to the sender, so the
    // service worker cannot hear its own emit("browser:instances").
    // Resolve through an internal waiter set by handleNativeMessage.
    const timeout = setTimeout(() => {
      discoverWaiter = undefined;
      reject(new Error("Desktop discovery timed out"));
    }, 5000);
    discoverWaiter = {
      resolve: (found) => {
        clearTimeout(timeout);
        discoverWaiter = undefined;
        resolve(found);
      },
    };
    void connectNative().catch((error) => {
      clearTimeout(timeout);
      discoverWaiter = undefined;
      reject(error);
    });
  });
}

async function chooseDesktop(installationId) {
  if (!instances.some((item) => item.installationId === installationId)) {
    throw new Error("Select a Desktop instance from the discovered list");
  }
  selectedInstallationId = installationId;
  sendNative({ type: "bridge:connect", installationId });
}

async function ensurePairingRecord() {
  const record = await idb.get("pairing");
  if (record && record.extensionId === EXTENSION_ID) pairing = record;
  return pairing;
}

async function startPairing() {
  if (!nativePort || !selectedInstallationId) {
    throw new Error("Connect to a Continue Desktop instance first");
  }
  // Pairing is a separate, explicit user operation and is permitted while
  // the agent-facing browser session remains stopped.
  const current = await identity();
  const installation = selectedInstallationId;
  const pairingId = crypto.randomUUID();
  const nonceBytes = crypto.getRandomValues(new Uint8Array(32));
  const nonce = toBase64(nonceBytes);
  const pairingEphemeral = await generateEphemeralKeyPair();
  const capabilitySetHash = await browserCapabilitySetHash();
  const proof = {
    protocolVersion: 1,
    protocolMinor: BROWSER_PROTOCOL_MINOR_VERSION,
    capabilityVersion: BROWSER_CAPABILITY_VERSION,
    capabilitySetHash,
    role: "extension",
    extensionId: EXTENSION_ID,
    installationId: installation,
    profileId: current.profileId,
    pairingId,
    extensionPublicKey: current.publicKeySpki,
    extensionNonce: nonce,
    extensionEphemeralPublicKey: pairingEphemeral.publicKeySpki,
  };
  const signature = await signTranscript(
    current.privateKey,
    proof,
    "continue-browser-pairing-extension-hello-v1",
  );
  pendingPairing = {
    proof,
    extensionPublicKey: current.publicKeySpki,
    pairingEphemeral,
  };
  sendNative({
    type: "pair:hello",
    ...proof,
    extensionSignature: signature,
  });
  note("Pairing request sent. Compare the authentication strings in both UIs.");
}

async function confirmPairing() {
  if (!pendingPairing) throw new Error("No pending pairing challenge");
  const current = await identity();
  const transcript = pendingPairing.transcript;
  if (!transcript) throw new Error("Desktop pairing challenge has not arrived");
  const confirmation = { ...transcript, confirmation: "extension-confirmed" };
  const signature = await signTranscript(
    current.privateKey,
    confirmation,
    "continue-browser-pairing-extension-sign-v1",
  );
  sendNative({
    type: "pair:confirm",
    pairingId: transcript.pairingId,
    profileId: current.profileId,
    transcriptHash: pendingPairing.transcriptHash,
    confirmationSignature: signature,
  });
  pendingPairing.confirmed = true;
  note("Extension confirmation sent; waiting for Desktop confirmation.");
}

async function handlePairChallenge(message) {
  const current = await identity();
  if (!pendingPairing || message.installationId !== selectedInstallationId) {
    throw new Error("Unexpected pairing challenge");
  }
  const desktopPublic = await importSigningPublicKey(message.desktopPublicKey);
  const capabilitySetHash = await browserCapabilitySetHash();
  if (
    !(await verifyTranscript(
      desktopPublic,
      message.transcript,
      message.desktopSignature,
      "continue-browser-pairing-desktop-sign-v1",
    ))
  ) {
    throw new Error("Desktop pairing signature verification failed");
  }
  if (
    message.transcript.protocolVersion !== 1 ||
    message.transcript.extensionId !== EXTENSION_ID ||
    message.transcript.profileId !== current.profileId ||
    message.transcript.extensionPublicKey !== current.publicKeySpki ||
    message.transcript.desktopPublicKey !== message.desktopPublicKey ||
    message.transcript.installationId !== selectedInstallationId ||
    message.transcript.protocolMinor !== BROWSER_PROTOCOL_MINOR_VERSION ||
    message.transcript.capabilityVersion !== BROWSER_CAPABILITY_VERSION ||
    message.transcript.capabilitySetHash !== capabilitySetHash ||
    message.transcript.pairingId !== pendingPairing.proof.pairingId ||
    message.transcript.extensionEphemeralPublicKey !==
      pendingPairing.proof.extensionEphemeralPublicKey ||
    message.transcript.role !== "desktop-pairing"
  ) {
    throw new Error("Desktop pairing transcript does not match this extension");
  }
  if (
    fromBase64(message.transcript.extensionNonce).length !== 32 ||
    fromBase64(message.transcript.desktopNonce).length !== 32
  ) {
    throw new Error("Pairing transcript nonce lengths are invalid");
  }
  await importEphemeralPublicKey(message.transcript.desktopEphemeralPublicKey);
  const fingerprint = await publicKeyFingerprint(message.desktopPublicKey);
  const extensionFingerprint = await publicKeyFingerprint(
    current.publicKeySpki,
  );
  if (
    message.transcript.desktopFingerprint !== fingerprint ||
    message.transcript.extensionFingerprint !== extensionFingerprint
  ) {
    throw new Error(
      "Pairing transcript key fingerprints do not match the signing keys",
    );
  }
  const expectedTranscriptHash = [
    ...(await sha256(
      encodeCanonicalTranscript(
        "continue-browser-pairing-v1",
        message.transcript,
      ),
    )),
  ]
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
  const expectedSas = await shortAuthenticationString(message.transcript);
  if (
    message.transcriptHash !== expectedTranscriptHash ||
    message.sas !== expectedSas
  ) {
    throw new Error(
      "Pairing transcript hash or authentication string does not match",
    );
  }
  pendingPairing = {
    ...pendingPairing,
    transcript: message.transcript,
    transcriptHash: message.transcriptHash,
    desktopPublicKey: message.desktopPublicKey,
    fingerprint,
    extensionFingerprint,
    sas: message.sas,
  };
  emit("browser:pairing-challenge", {
    sas: message.sas,
    desktopFingerprint: fingerprint,
    extensionFingerprint,
    desktopInstallation: selectedInstallationId,
  });
  note("Desktop pairing challenge verified. User confirmation required.");
}

async function handlePairComplete(message) {
  const current = await identity();
  if (!pendingPairing?.transcript || !pendingPairing.desktopPublicKey) {
    throw new Error("Unexpected pairing completion");
  }
  const desktopPublic = await importSigningPublicKey(
    pendingPairing.desktopPublicKey,
  );
  const completionTranscript = {
    ...pendingPairing.transcript,
    confirmation: "pairing-complete",
  };
  if (
    !(await verifyTranscript(
      desktopPublic,
      completionTranscript,
      message.desktopSignature,
      "continue-browser-pairing-desktop-complete-v1",
    ))
  ) {
    throw new Error("Desktop pairing completion signature is invalid");
  }
  if (message.pairingId !== pendingPairing.transcript.pairingId) {
    throw new Error("Pairing identifier changed during confirmation");
  }
  pairing = {
    pairingId: message.pairingId,
    profileId: current.profileId,
    installationId: selectedInstallationId,
    extensionId: EXTENSION_ID,
    desktopPublicKeySpki: pendingPairing.desktopPublicKey,
    desktopFingerprint: pendingPairing.fingerprint,
    extensionFingerprint: pendingPairing.extensionFingerprint,
    pairedAt: Date.now(),
  };
  await idb.put("pairing", pairing);
  pendingPairing = undefined;
  note("Chrome profile paired with Continue Desktop");
  emit("browser:pairing-complete", { pairing });
  emit("browser:state", {
    connected: true,
    paired: true,
    stopped: stopLatched,
  });
}

async function handleSessionChallenge(message) {
  if (!pairing || message.pairingId !== pairing.pairingId) {
    throw new Error("Session challenge does not match the paired identity");
  }
  const current = await identity();
  const capabilitySetHash = await browserCapabilitySetHash();
  const extensionFingerprint = await publicKeyFingerprint(
    current.publicKeySpki,
  );
  const desktopFingerprint = await publicKeyFingerprint(
    pairing.desktopPublicKeySpki,
  );
  if (
    message.baseTranscript.protocolVersion !== 1 ||
    message.baseTranscript.protocolMinor !== BROWSER_PROTOCOL_MINOR_VERSION ||
    message.baseTranscript.capabilityVersion !== BROWSER_CAPABILITY_VERSION ||
    message.baseTranscript.capabilitySetHash !== capabilitySetHash ||
    message.baseTranscript.extensionFingerprint !== extensionFingerprint ||
    message.baseTranscript.desktopFingerprint !== desktopFingerprint ||
    message.baseTranscript.initiatorRole !== "desktop" ||
    message.baseTranscript.responderRole !== "extension" ||
    message.baseTranscript.installationId !== selectedInstallationId ||
    message.baseTranscript.profileId !== current.profileId ||
    message.baseTranscript.pairingId !== pairing.pairingId ||
    message.baseTranscript.extensionId !== EXTENSION_ID ||
    message.baseTranscript.workspaceId === undefined ||
    message.baseTranscript.browserRunId === undefined
  ) {
    throw new Error(
      "Session challenge is not bound to the paired profile and run",
    );
  }
  if (
    fromBase64(message.baseTranscript.desktopNonce).length !== 32 ||
    fromBase64(message.baseTranscript.desktopNoncePrefix).length !== 4
  ) {
    throw new Error("Desktop session nonce lengths are invalid");
  }
  await importEphemeralPublicKey(
    message.baseTranscript.desktopEphemeralPublicKey,
  );
  const desktopPublic = await importSigningPublicKey(
    pairing.desktopPublicKeySpki,
  );
  if (
    !(await verifyTranscript(
      desktopPublic,
      message.baseTranscript,
      message.desktopSignature,
      "continue-browser-session-desktop-sign-v1",
    ))
  ) {
    throw new Error("Desktop session challenge signature is invalid");
  }
  const ephemeral = await generateEphemeralKeyPair();
  const extensionNoncePrefix = crypto.getRandomValues(new Uint8Array(4));
  const extensionNonce = toBase64(crypto.getRandomValues(new Uint8Array(32)));
  const transcript = {
    ...message.baseTranscript,
    extensionEphemeralPublicKey: ephemeral.publicKeySpki,
    extensionNonce,
    extensionNoncePrefix: toBase64(extensionNoncePrefix),
  };
  const extensionSignature = await signTranscript(
    current.privateKey,
    transcript,
    "continue-browser-session-extension-sign-v1",
  );
  pendingPairing = {
    ...(pendingPairing ?? {}),
    sessionTranscript: transcript,
    sessionEphemeral: ephemeral,
    sessionNoncePrefix: extensionNoncePrefix,
  };
  sendNative({
    type: "session:finish",
    sessionId: transcript.sessionId,
    transcript,
    extensionSignature,
  });
}

async function handleSessionReady(message) {
  const pending = pendingPairing;
  if (
    !pending?.sessionTranscript ||
    !pending.sessionEphemeral ||
    !pending.sessionNoncePrefix ||
    !pairing ||
    message.sessionId !== pending.sessionTranscript.sessionId
  ) {
    throw new Error("No pending authenticated browser session");
  }
  const desktopPublic = await importSigningPublicKey(
    pairing.desktopPublicKeySpki,
  );
  if (
    !(await verifyTranscript(
      desktopPublic,
      pending.sessionTranscript,
      message.desktopSignature,
      "continue-browser-session-desktop-complete-v1",
    ))
  ) {
    throw new Error("Desktop final session signature is invalid");
  }
  const sharedSecret = await deriveSharedSecret(
    pending.sessionEphemeral.privateKey,
    pending.sessionTranscript.desktopEphemeralPublicKey,
  );
  const trafficKeys = await deriveTrafficKeys(
    sharedSecret,
    pending.sessionTranscript,
    "extension",
  );
  session = {
    sessionId: pending.sessionTranscript.sessionId,
    workspaceId: pending.sessionTranscript.workspaceId,
    engineGeneration: pending.sessionTranscript.engineGeneration,
    browserRunId: pending.sessionTranscript.browserRunId,
    epoch: pending.sessionTranscript.epoch,
    sendKey: trafficKeys.sendKey,
    receiveKey: trafficKeys.receiveKey,
    sendNoncePrefix: pending.sessionNoncePrefix,
    receiveNoncePrefix: fromBase64(
      pending.sessionTranscript.desktopNoncePrefix,
    ),
    sendSequence: 0,
    receiveSequence: 0,
    startedAt: Date.now(),
  };
  pendingPairing = undefined;
  note("Authenticated browser session established");
  emit("browser:session", { connected: true, sessionId: session.sessionId });
}

async function sendEncrypted(origin, message) {
  if (session !== origin) return;
  const frame = await encryptBrowserFrame(
    session.sendKey,
    session.sendNoncePrefix,
    {
      sessionId: session.sessionId,
      direction: "extension-to-desktop",
      workspaceId: session.workspaceId,
      engineGeneration: session.engineGeneration,
      browserRunId: session.browserRunId,
      epoch: session.epoch,
    },
    session.sendSequence,
    message,
  );
  session.sendSequence += 1;
  sendNative(frame);
}

async function decryptRequest(frame) {
  if (!session || frame.sessionId !== session.sessionId) return undefined;
  const message = await decryptBrowserFrame(
    session.receiveKey,
    session.receiveNoncePrefix,
    {
      sessionId: session.sessionId,
      direction: "desktop-to-extension",
      workspaceId: session.workspaceId,
      engineGeneration: session.engineGeneration,
      browserRunId: session.browserRunId,
      epoch: session.epoch,
    },
    session.receiveSequence,
    frame,
  );
  session.receiveSequence += 1;
  if (message.type !== "browser:request") {
    throw new Error("Unsupported authenticated browser message");
  }
  return { origin: session, message };
}

async function handleEncryptedFrame(frame) {
  const request = await inSessionOrder(() => decryptRequest(frame));
  if (!request) return;
  const result = await executeBrowserOperation(request.message.operation);
  await inSessionOrder(() =>
    sendEncrypted(request.origin, {
      type: "browser:result",
      requestId: request.message.requestId,
      result,
    }),
  );
}

async function tabsForGrantedOrigins() {
  const tabs = await chrome.tabs.query({});
  const result = [];
  let bytes = 0;
  for (const tab of tabs) {
    if (typeof tab.id !== "number" || typeof tab.url !== "string") continue;
    const origin = originOf(tab.url);
    if (!origin || !(await originIsGranted(origin))) continue;
    const existing = [...tabHandles.entries()].find(
      ([, value]) => value.tabId === tab.id,
    );
    const tabHandle = existing?.[0] ?? crypto.randomUUID();
    tabHandles.set(tabHandle, {
      tabId: tab.id,
      origin,
      url: tab.url,
      documentId: undefined,
    });
    const entry = {
      tabHandle,
      title: String(tab.title ?? "").slice(0, 200),
      origin,
      active: tab.active === true,
    };
    bytes += new TextEncoder().encode(JSON.stringify(entry)).length;
    if (bytes > MAX_TAB_LIST_BYTES) break;
    result.push(entry);
  }
  return result;
}

async function ensureContentScript(tabId) {
  try {
    await chrome.tabs.sendMessage(tabId, { type: "continue:ping" });
  } catch {
    await chrome.scripting.executeScript({
      target: { tabId },
      files: ["content.js"],
    });
  }
}

async function withTab(tabHandle, callback) {
  const metadata = tabHandles.get(tabHandle);
  if (!metadata) return fail("stale-target", "Tab handle is no longer valid");
  const tab = await chrome.tabs.get(metadata.tabId).catch(() => undefined);
  const currentOrigin = tab?.url ? originOf(tab.url) : undefined;
  if (
    !tab ||
    currentOrigin !== metadata.origin ||
    !(await originIsGranted(metadata.origin))
  ) {
    tabHandles.delete(tabHandle);
    return fail(
      "origin-not-granted",
      "Tab navigated away or the exact-origin grant was revoked",
    );
  }
  await ensureContentScript(metadata.tabId);
  return await callback(metadata);
}

async function executeBrowserOperation(operation) {
  if (stopLatched) return fail("stopped", "Browser bridge is stopped");
  if (!operation || typeof operation !== "object") {
    return fail("invalid-request", "Browser operation is invalid");
  }
  try {
    switch (operation.kind) {
      case "list-tabs":
        return { ok: true, tabs: await tabsForGrantedOrigins() };
      case "read-page":
      case "read-cursor":
      case "wait":
      case "scroll":
      case "click":
      case "fill":
      case "select":
      case "set-checked":
      case "press-key":
      case "action-plan":
      case "inspect-form":
      case "submit-form":
        return await withTab(operation.tabHandle, async (tab) => {
          const response = await chrome.tabs.sendMessage(tab.tabId, {
            type: "continue:operation",
            operation,
          });
          return response?.ok
            ? {
                ok: true,
                ...(response.page ? { page: response.page } : {}),
                ...(response.action ? { action: response.action } : {}),
                ...(response.inspection
                  ? { inspection: response.inspection }
                  : {}),
              }
            : fail(
                response?.code ?? "unsupported",
                response?.message ?? "Browser operation was rejected",
              );
        });
      case "read-console":
        return await withTab(operation.tabHandle, (tab) =>
          readConsole(tab.tabId, tab.origin),
        );
      case "run-javascript":
        return await withTab(operation.tabHandle, (tab) =>
          runJavaScript(tab.tabId, tab.origin, operation.code),
        );
      default:
        return fail("unsupported", "Unsupported browser operation");
    }
  } catch (error) {
    return fail(
      "unsupported",
      error instanceof Error ? error.message : "Browser operation failed",
    );
  }
}

async function handleNativeMessage(message) {
  refreshIdleTimer();
  if (message?.type === "browser:stop") {
    await stopBrowserSession(false);
    return;
  }
  switch (message?.type) {
    case "bridge:instances":
      instances = Array.isArray(message.instances) ? message.instances : [];
      discoverWaiter?.resolve(instances);
      emit("browser:instances", { instances });
      return;
    case "bridge:connected":
      note("Connected to Continue Desktop");
      emit("browser:state", {
        connected: true,
        paired: !!pairing,
        stopped: stopLatched,
      });
      await ensurePairingRecord();
      return;
    case "pair:challenge":
      await handlePairChallenge(message);
      return;
    case "pair:complete":
      await handlePairComplete(message);
      return;
    case "pair:denied":
      pendingPairing = undefined;
      note("Desktop rejected the pairing request", "warning");
      emit("browser:state", {
        connected: !!nativePort,
        paired: !!pairing,
        stopped: stopLatched,
        challenge: null,
      });
      return;
    case "pair:revoked": {
      if (
        !pairing ||
        message.pairingId !== pairing.pairingId ||
        message.installationId !== selectedInstallationId
      ) {
        return;
      }
      pendingPairing = undefined;
      const stored = await chrome.storage.local.get({
        desktopOriginGrants: [],
      });
      const origins = Array.isArray(stored.desktopOriginGrants)
        ? stored.desktopOriginGrants
        : [];
      const patterns = origins
        .map((origin) => {
          try {
            return exactOriginPattern(origin);
          } catch {
            return undefined;
          }
        })
        .filter(Boolean);
      if (patterns.length) {
        await chrome.permissions
          .remove({ origins: patterns })
          .catch(() => false);
      }
      await latchStop();
      await chrome.storage.local.set({ lastDesktopGrantResult: null });
      await idb.remove("pairing");
      pairing = undefined;
      note(
        "Desktop revoked this Chrome pairing and its site permissions",
        "warning",
      );
      emit("browser:state", {
        connected: !!nativePort,
        paired: false,
        stopped: true,
        challenge: null,
      });
      return;
    }
    case "grant:revoked": {
      if (
        !pairing ||
        message.pairingId !== pairing.pairingId ||
        message.installationId !== selectedInstallationId
      ) {
        return;
      }
      const stored = await chrome.storage.local.get({
        desktopOriginGrants: [],
      });
      await chrome.storage.local.set({
        desktopOriginGrants: stored.desktopOriginGrants.filter(
          (origin) => origin !== message.origin,
        ),
      });
      await chrome.permissions
        .remove({ origins: [exactOriginPattern(message.origin)] })
        .catch(() => false);
      note(`Desktop revoked access to ${message.origin}`, "warning");
      return;
    }
    case "session:challenge":
      await inSessionOrder(() => handleSessionChallenge(message));
      return;
    case "session:ready":
      await inSessionOrder(() => handleSessionReady(message));
      return;
    case "session:frame":
      await handleEncryptedFrame(message);
      return;
    case "browser:start:result":
      startWaiter?.resolve(message);
      return;
    case "browser:stop:result":
      note("Desktop confirmed browser access is stopped", "warning");
      return;
    case "grant:result": {
      if (
        !pairing ||
        typeof message.signature !== "string" ||
        message.pairingId !== pairing.pairingId ||
        message.profileId !== pairing.profileId ||
        message.installationId !== selectedInstallationId ||
        typeof message.origin !== "string" ||
        typeof message.requestId !== "string" ||
        !Number.isSafeInteger(message.createdAt)
      ) {
        throw new Error(
          "Desktop origin-grant response is not bound to the paired profile",
        );
      }
      const desktopPublic = await importSigningPublicKey(
        pairing.desktopPublicKeySpki,
      );
      const grantResult = {
        pairingId: message.pairingId,
        profileId: message.profileId,
        installationId: message.installationId,
        origin: message.origin,
        requestId: message.requestId,
        approved: message.approved === true,
        createdAt: message.createdAt,
      };
      if (
        !(await verifyTranscript(
          desktopPublic,
          grantResult,
          message.signature,
          "continue-browser-grant-desktop-v1",
        ))
      ) {
        throw new Error("Desktop origin-grant signature is invalid");
      }
      const grantResultRecord = {
        origin: message.origin,
        requestId: message.requestId,
        approved: message.approved === true,
        createdAt: message.createdAt,
        receivedAt: Date.now(),
      };
      if (message.approved && typeof message.origin === "string") {
        const current = await chrome.storage.local.get({
          desktopOriginGrants: [],
        });
        const grants = new Set(
          Array.isArray(current.desktopOriginGrants)
            ? current.desktopOriginGrants
            : [],
        );
        grants.add(message.origin);
        await chrome.storage.local.set({
          desktopOriginGrants: [...grants],
          lastDesktopGrantResult: grantResultRecord,
        });
        note(`Desktop granted browser origin ${message.origin}`);
      } else {
        await chrome.storage.local.set({
          lastDesktopGrantResult: grantResultRecord,
        });
        note("Desktop denied browser origin grant", "warning");
      }
      emit("browser:grant-result", message);
      return;
    }
    default:
      throw new Error("Unknown Native Messaging message type");
  }
}

async function startBrowserSession() {
  if (!nativePort || !pairing)
    throw new Error("Connect and pair with Desktop first");
  const current = await identity();
  const startId = crypto.randomUUID();
  const createdAt = Date.now();
  const transcript = {
    type: "browser:start",
    installationId: selectedInstallationId,
    pairingId: pairing.pairingId,
    profileId: current.profileId,
    startId,
    createdAt,
  };
  const signature = await signTranscript(
    current.privateKey,
    transcript,
    CONTROL_START_DOMAIN,
  );
  await new Promise((resolve, reject) => {
    const timeout = setTimeout(() => {
      startWaiter = undefined;
      reject(new Error("Desktop did not confirm the browser start request"));
    }, 5000);
    startWaiter = {
      resolve: (message) => {
        clearTimeout(timeout);
        startWaiter = undefined;
        if (!message.approved || message.startId !== startId) {
          reject(new Error("Desktop rejected browser access"));
          return;
        }
        resolve();
      },
    };
    sendNative({ type: "browser:start", ...transcript, signature });
  });
  stopLatched = false;
  refreshIdleTimer();
  await chrome.storage.local.set({ browserStopLatched: false });
  note("Browser bridge started by user");
  emit("browser:state", { connected: true, paired: true, stopped: false });
}

async function stopBrowserSession(notifyDesktop = true) {
  await latchStop();
  refreshIdleTimer();
  try {
    if (notifyDesktop && nativePort && pairing) {
      const current = await identity();
      const stopId = crypto.randomUUID();
      const createdAt = Date.now();
      const transcript = {
        type: "browser:stop",
        installationId: selectedInstallationId,
        pairingId: pairing.pairingId,
        profileId: current.profileId,
        stopId,
        createdAt,
      };
      const signature = await signTranscript(
        current.privateKey,
        transcript,
        CONTROL_STOP_DOMAIN,
      );
      sendNative({ type: "browser:stop", ...transcript, signature });
    }
  } catch {
    /* the persisted latch remains authoritative */
  }
  note("Browser bridge stopped by user", "warning");
  emit("browser:state", {
    connected: !!nativePort,
    paired: !!pairing,
    stopped: true,
  });
}

async function grantOrigin(
  origin,
  tabId,
  documentTimeOrigin,
  createdAt = Date.now(),
  requestId,
) {
  if (!nativePort || !pairing || stopLatched) {
    throw new Error(
      "Start a paired Desktop browser session before granting a site",
    );
  }
  const tab = await chrome.tabs.get(tabId);
  const currentOrigin =
    typeof tab.url === "string" ? originOf(tab.url) : undefined;
  if (!currentOrigin || currentOrigin !== origin) {
    throw new Error(
      "The selected tab changed; grant the currently selected origin again",
    );
  }
  const [frame] = await chrome.scripting.executeScript({
    target: { tabId },
    func: () => ({
      origin: location.origin,
      documentTimeOrigin: Math.round(performance.timeOrigin),
    }),
  });
  if (
    frame?.result?.origin !== origin ||
    frame.result.documentTimeOrigin !== documentTimeOrigin
  ) {
    throw new Error(
      `The selected page document changed before the site grant was sent (${frame?.result?.origin} ${frame?.result?.documentTimeOrigin} vs ${origin} ${documentTimeOrigin})`,
    );
  }
  const pattern = exactOriginPattern(origin);
  if (!(await chrome.permissions.contains({ origins: [pattern] }))) {
    throw new Error("Chrome does not hold the exact host-and-port permission");
  }
  const current = await identity();
  const grant = {
    protocolVersion: 1,
    role: "extension-origin-grant",
    extensionId: EXTENSION_ID,
    installationId: selectedInstallationId,
    profileId: current.profileId,
    pairingId: pairing.pairingId,
    origin,
    tabId,
    documentTimeOrigin,
    requestId,
    createdAt,
  };
  const signature = await signTranscript(
    current.privateKey,
    grant,
    "continue-browser-grant-extension-v1",
  );
  sendNative({ type: "grant:request", grant, signature });
  note(`Requested Desktop approval for ${origin}`);
}

async function handleUiMessage(message) {
  switch (message?.type) {
    case "ui:get-state": {
      await ensurePairingRecord();
      const local = await chrome.storage.local.get({
        browserStopLatched: true,
        browserActivity: [],
        desktopOriginGrants: [],
        lastDesktopGrantResult: null,
      });
      return {
        connected: !!nativePort,
        paired: !!pairing,
        stopped: stopLatched || local.browserStopLatched !== false,
        selectedInstallationId,
        instances,
        profileId: (await identity()).profileId,
        activity: local.browserActivity,
        desktopOriginGrants: local.desktopOriginGrants,
        lastDesktopGrantResult: local.lastDesktopGrantResult,
        challenge: pendingPairing?.sas
          ? {
              sas: pendingPairing.sas,
              desktopFingerprint: pendingPairing.fingerprint,
              extensionFingerprint: pendingPairing.extensionFingerprint,
              confirmed: pendingPairing.confirmed === true,
            }
          : null,
      };
    }
    case "ui:discover":
      instances = await discover();
      return { instances };
    case "ui:connect":
      if (!nativePort) await connectNative();
      await chooseDesktop(message.installationId);
      return { connecting: true };
    case "ui:pair":
      await ensurePairingRecord();
      await startPairing();
      return { pending: true };
    case "ui:confirm-pair":
      await confirmPairing();
      return { pending: true };
    case "ui:start":
      await startBrowserSession();
      return { stopped: false };
    case "ui:stop":
      await stopBrowserSession();
      return { stopped: true };
    case "ui:grant-origin":
      await grantOrigin(
        message.origin,
        message.tabId,
        message.documentTimeOrigin,
        message.createdAt,
        message.requestId,
      );
      return { pending: true };
    case "ui:disconnect":
      disconnectNative("user-disconnected");
      return { disconnected: true };
    default:
      throw new Error("Unsupported extension UI operation");
  }
}

function isExtensionPage(sender) {
  return (
    sender?.id === chrome.runtime.id &&
    !!sender.url?.startsWith(chrome.runtime.getURL(""))
  );
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (!message?.type?.startsWith("ui:")) return false;
  if (!isExtensionPage(sender)) {
    sendResponse({ ok: false, error: "Sender is not an extension page" });
    return false;
  }
  void handleUiMessage(message)
    .then((result) => sendResponse({ ok: true, result }))
    .catch((error) =>
      sendResponse({
        ok: false,
        error:
          error instanceof Error ? error.message : "Browser extension error",
      }),
    );
  return true;
});

// A service-worker restart must never resume a browser session or pending action.
void latchStop();
void ensurePairingRecord().catch(() => undefined);
