import {
  canonicalOrigin,
  createPendingOriginGrant,
  isOriginGrantResultForPending,
  isPendingOriginGrant,
  matchesPendingOriginGrant,
  PENDING_ORIGIN_GRANT_KEY,
} from "./grantFlow.js";

const $ = (id) => document.getElementById(id);
let state = {};

async function send(type, data = {}) {
  const response = await chrome.runtime.sendMessage({ type, ...data });
  if (!response?.ok)
    throw new Error(response?.error ?? "Extension request failed");
  return response.result;
}

function showError(error) {
  $("error").textContent =
    error instanceof Error ? error.message : String(error);
}

function exactPattern(origin) {
  return `${canonicalOrigin(origin)}/*`;
}

async function currentTabOrigin() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab || typeof tab.id !== "number" || typeof tab.url !== "string") {
    throw new Error("No active website tab is available");
  }
  const url = new URL(tab.url);
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error("Chrome internal and restricted pages cannot be granted");
  }
  return { tabId: tab.id, origin: url.origin };
}

async function currentTabDocument(tabId) {
  const [frame] = await chrome.scripting.executeScript({
    target: { tabId },
    func: () => ({
      origin: location.origin,
      documentTimeOrigin: Math.round(performance.timeOrigin),
    }),
  });
  if (
    !frame?.result ||
    typeof frame.result.origin !== "string" ||
    typeof frame.result.documentTimeOrigin !== "number"
  ) {
    throw new Error("Chrome could not identify the active page document");
  }
  return { tabId, ...frame.result };
}

async function sendPendingOriginGrant(pending) {
  const [activeTab] = await chrome.tabs.query({
    active: true,
    currentWindow: true,
  });
  if (activeTab?.id !== pending.tabId) {
    throw new Error(
      "Return to the original tab before resuming its site grant",
    );
  }
  const document = await currentTabDocument(pending.tabId);
  if (!matchesPendingOriginGrant(pending, document)) {
    await chrome.storage.local.remove(PENDING_ORIGIN_GRANT_KEY);
    throw new Error(
      "The page changed during the site grant. Start the grant again.",
    );
  }
  const pattern = exactPattern(pending.origin);
  if (!(await chrome.permissions.contains({ origins: [pattern] }))) {
    await chrome.storage.local.remove(PENDING_ORIGIN_GRANT_KEY);
    throw new Error(
      "Chrome does not hold the exact origin and port permission",
    );
  }
  const sent = { ...pending, requestSentAt: Date.now() };
  await chrome.storage.local.set({ [PENDING_ORIGIN_GRANT_KEY]: sent });
  try {
    await send("ui:grant-origin", {
      tabId: pending.tabId,
      origin: pending.origin,
      documentTimeOrigin: pending.documentTimeOrigin,
      createdAt: pending.createdAt,
      requestId: pending.requestId,
    });
  } catch (error) {
    await chrome.storage.local.set({ [PENDING_ORIGIN_GRANT_KEY]: pending });
    throw error;
  }
}

async function recoverPendingOriginGrant(currentState = state) {
  const stored = await chrome.storage.local.get(PENDING_ORIGIN_GRANT_KEY);
  const pending = stored[PENDING_ORIGIN_GRANT_KEY];
  if (!pending) return;
  if (!isPendingOriginGrant(pending)) {
    await chrome.storage.local.remove(PENDING_ORIGIN_GRANT_KEY);
    showError("The pending site grant expired. Start the grant again.");
    return;
  }

  const [activeTab] = await chrome.tabs.query({
    active: true,
    currentWindow: true,
  });
  if (activeTab?.id !== pending.tabId) {
    showError(
      "Return to the original tab and reopen Continue Browser to resume its site grant.",
    );
    return;
  }

  const document = await currentTabDocument(pending.tabId);
  if (!matchesPendingOriginGrant(pending, document)) {
    await chrome.storage.local.remove(PENDING_ORIGIN_GRANT_KEY);
    showError("The page changed during the site grant. Start the grant again.");
    return;
  }

  if (
    isOriginGrantResultForPending(pending, currentState.lastDesktopGrantResult)
  ) {
    await chrome.storage.local.remove(PENDING_ORIGIN_GRANT_KEY);
    showError(
      currentState.lastDesktopGrantResult.approved
        ? "Desktop approved this site."
        : "Desktop denied this site.",
    );
    return;
  }

  const pattern = exactPattern(pending.origin);
  const permitted = await chrome.permissions.contains({ origins: [pattern] });
  if (!permitted) {
    await chrome.storage.local.remove(PENDING_ORIGIN_GRANT_KEY);
    showError("Chrome did not grant the exact origin and port.");
    return;
  }

  if (!pending.requestSentAt) {
    await sendPendingOriginGrant(pending);
  }
}

function render() {
  $("status").textContent = state.stopped
    ? "Stopped"
    : state.connected
      ? "Connected"
      : "Disconnected";
  $("pairing-state").textContent = state.paired
    ? `Paired with Desktop ${state.pairing?.desktopFingerprint ?? ""}`
    : "Not paired";
  $("profile").textContent = state.profileId
    ? `Profile ${state.profileId.slice(0, 8)}`
    : "";
  $("instances").replaceChildren();
  for (const instance of state.instances ?? []) {
    const option = document.createElement("option");
    option.value = instance.installationId;
    option.textContent = `Desktop ${instance.installationId.slice(0, 8)} · PID ${instance.pid}`;
    option.selected = instance.installationId === state.selectedInstallationId;
    $("instances").append(option);
  }
  $("challenge").hidden = !state.challenge;
  if (state.challenge) {
    $("sas").textContent = state.challenge.sas;
    $("desktop-fingerprint").textContent = state.challenge.desktopFingerprint;
    $("extension-fingerprint").textContent =
      state.challenge.extensionFingerprint;
    $("confirm-pair").disabled = state.challenge.confirmed === true;
    $("confirm-pair").textContent = state.challenge.confirmed
      ? "Now confirm the same code in Desktop"
      : "Confirm this pairing";
  }
  $("activity").replaceChildren();
  for (const entry of state.activity ?? []) {
    const item = document.createElement("li");
    item.textContent = `${new Date(entry.at).toLocaleTimeString()} · ${entry.message}`;
    $("activity").append(item);
  }
}

async function refresh() {
  state = { ...state, ...(await send("ui:get-state")) };
  render();
  try {
    const { origin } = await currentTabOrigin();
    $("site-origin").textContent = origin;
    await recoverPendingOriginGrant(state);
  } catch {
    $("site-origin").textContent = "The active tab is not a grantable website.";
  }
}

$("discover").addEventListener("click", async () => {
  try {
    showError("");
    const result = await send("ui:discover");
    state.instances = result.instances ?? [];
    state.connected = false;
    render();
  } catch (error) {
    showError(error);
  }
});

$("connect").addEventListener("click", async () => {
  try {
    showError("");
    const installationId = $("instances").value;
    if (!installationId)
      throw new Error("Discover and select a Desktop instance first");
    await send("ui:connect", { installationId });
    state.selectedInstallationId = installationId;
    await refresh();
  } catch (error) {
    showError(error);
  }
});

$("pair").addEventListener("click", async () => {
  try {
    showError("");
    await send("ui:pair");
  } catch (error) {
    showError(error);
  }
});

$("confirm-pair").addEventListener("click", async () => {
  try {
    showError("");
    await send("ui:confirm-pair");
    await refresh();
  } catch (error) {
    showError(error);
  }
});

$("start").addEventListener("click", async () => {
  try {
    showError("");
    await send("ui:start");
    await refresh();
  } catch (error) {
    showError(error);
  }
});

$("stop").addEventListener("click", async () => {
  try {
    showError("");
    await send("ui:stop");
    await refresh();
  } catch (error) {
    showError(error);
  }
});

$("grant").addEventListener("click", async () => {
  try {
    showError("");
    const { tabId, origin } = await currentTabOrigin();
    const document = await currentTabDocument(tabId);
    if (document.origin !== origin) {
      throw new Error(
        "The active page changed before its site grant could be prepared",
      );
    }
    const pending = createPendingOriginGrant({
      ...document,
      createdAt: Date.now(),
    });
    await chrome.storage.local.set({ [PENDING_ORIGIN_GRANT_KEY]: pending });
    const pattern = exactPattern(origin);
    const alreadyGranted = await chrome.permissions.contains({
      origins: [pattern],
    });
    const permitted =
      alreadyGranted ||
      (await chrome.permissions.request({ origins: [pattern] }));
    if (
      !permitted ||
      !(await chrome.permissions.contains({ origins: [pattern] }))
    ) {
      await chrome.storage.local.remove(PENDING_ORIGIN_GRANT_KEY);
      throw new Error("Chrome did not grant the exact origin and port");
    }
    await sendPendingOriginGrant(pending);
  } catch (error) {
    showError(error);
  }
});

$("disconnect").addEventListener("click", async () => {
  try {
    showError("");
    await send("ui:disconnect");
    await refresh();
  } catch (error) {
    showError(error);
  }
});

chrome.runtime.onMessage.addListener((message) => {
  if (message.type === "browser:pairing-challenge") {
    state.challenge = message;
    render();
  } else if (message.type === "browser:pairing-complete") {
    state.challenge = undefined;
    state.paired = true;
    render();
  } else if (message.type === "browser:state") {
    state = { ...state, ...message };
    render();
  } else if (message.type === "browser:activity") {
    state.activity = message.activity ?? [];
    render();
  } else if (message.type === "browser:grant-result") {
    void (async () => {
      const stored = await chrome.storage.local.get(PENDING_ORIGIN_GRANT_KEY);
      const pending = stored[PENDING_ORIGIN_GRANT_KEY];
      if (isOriginGrantResultForPending(pending, message)) {
        await chrome.storage.local.remove(PENDING_ORIGIN_GRANT_KEY);
      }
      showError(
        message.approved
          ? "Origin approved by Desktop."
          : "Origin denied by Desktop.",
      );
      await refresh();
    })();
  }
});

void refresh();
