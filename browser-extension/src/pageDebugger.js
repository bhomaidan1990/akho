import { canonicalOrigin } from "./grantFlow.js";

const MAX_CONSOLE_ENTRIES = 100;
const MAX_CONSOLE_TEXT = 1000;
const MAX_OBJECT_PROPERTIES = 20;
const MAX_RESULT_BYTES = 16 * 1024;
const SCRIPT_TIMEOUT_MS = 5000;
const PROMISE_TIMEOUT_MS = 10_000;

const CREDENTIALS =
  /(bearer\s+|(?:password|passwd|pwd|token|secret|api[-_ ]?key|authorization)["']?\s*[:=]\s*["']?)[^\s"',}]+|eyJ[\w-]+\.[\w-]+\.[\w-]*/gi;

const attachedTabs = new Set();

export function detachDebugger() {
  for (const tabId of attachedTabs) {
    void chrome.debugger.detach({ tabId }).catch(() => undefined);
  }
  attachedTabs.clear();
}

async function withDebugger(tabId, grantedOrigin, callback) {
  const target = { tabId };
  const events = [];
  const onEvent = (source, method, params) => {
    if (source.tabId === tabId && !source.sessionId) {
      events.push({ method, params });
    }
  };
  const send = async (method, params) => {
    if (!attachedTabs.has(tabId)) throw new Error("Browser access was stopped");
    return await chrome.debugger.sendCommand(target, method, params);
  };
  attachedTabs.add(tabId);
  try {
    await chrome.debugger.attach(target, "1.3");
    chrome.debugger.onEvent.addListener(onEvent);
    await send("Runtime.enable");
    const contexts = events
      .filter(({ method }) => method === "Runtime.executionContextCreated")
      .map(({ params }) => params.context)
      .filter(({ origin }) => isOrigin(origin, grantedOrigin));
    return await callback(send, events, contexts);
  } finally {
    chrome.debugger.onEvent.removeListener(onEvent);
    attachedTabs.delete(tabId);
    await chrome.debugger.detach(target).catch(() => undefined);
  }
}

function isOrigin(candidate, grantedOrigin) {
  try {
    return canonicalOrigin(candidate) === canonicalOrigin(grantedOrigin);
  } catch {
    return false;
  }
}

function byteLength(value) {
  return new TextEncoder().encode(JSON.stringify(value)).length;
}

function redact(text) {
  return String(text).replace(CREDENTIALS, (_match, name) =>
    name ? `${name}[redacted]` : "[redacted]",
  );
}

function describeValue(value) {
  if (value.type === "string") return value.value;
  return (
    value.description ??
    value.unserializableValue ??
    (value.type === "undefined" ? "undefined" : JSON.stringify(value.value))
  );
}

async function describeArgument(send, value) {
  const isPlain =
    value.type === "object" && (!value.subtype || value.subtype === "array");
  if (!isPlain || !value.objectId) return describeValue(value);
  const { result } = await send("Runtime.getProperties", {
    objectId: value.objectId,
    ownProperties: true,
  });
  const properties = result.filter((property) => property.enumerable);
  const items = properties
    .slice(0, MAX_OBJECT_PROPERTIES)
    .map(
      ({ name, value: item }) =>
        `${name}: ${item ? describeValue(item) : "(getter)"}`,
    );
  if (properties.length > items.length) items.push("...");
  return `${value.description} {${items.join(", ")}}`;
}

function describeException(details) {
  return details.exception?.description ?? details.text;
}

function describeSource(url, lineNumber) {
  try {
    const { origin, pathname } = new URL(url);
    const line = Number.isInteger(lineNumber) ? `:${lineNumber + 1}` : "";
    return `${origin}${pathname}`.slice(0, 480) + line;
  } catch {
    return undefined;
  }
}

async function toConsoleEntry(send, { method, params }) {
  if (method === "Runtime.consoleAPICalled") {
    const text = await Promise.all(
      params.args.map((value) => describeArgument(send, value)),
    );
    const frame = params.stackTrace?.callFrames[0];
    return {
      timestamp: params.timestamp,
      level: params.type,
      text: text.join(" "),
      source: describeSource(frame?.url, frame?.lineNumber),
    };
  }
  if (method === "Runtime.exceptionThrown") {
    const details = params.exceptionDetails;
    return {
      timestamp: params.timestamp,
      level: "exception",
      text: describeException(details),
      source: describeSource(details.url, details.lineNumber),
    };
  }
  return {
    timestamp: params.entry.timestamp,
    level: params.entry.level,
    text: params.entry.text,
    source: describeSource(params.entry.url, params.entry.lineNumber),
  };
}

function isConsoleEvent({ method, params }, contextIds) {
  switch (method) {
    case "Runtime.consoleAPICalled":
      return contextIds.has(params.executionContextId);
    case "Runtime.exceptionThrown":
      return contextIds.has(params.exceptionDetails.executionContextId);
    default:
      return method === "Log.entryAdded";
  }
}

function eventTime({ params }) {
  return params.timestamp ?? params.entry.timestamp;
}

export async function readConsole(tabId, origin) {
  return await withDebugger(tabId, origin, async (send, events, contexts) => {
    await send("Log.enable");
    const contextIds = new Set(contexts.map(({ id }) => id));
    const messages = events
      .filter((event) => isConsoleEvent(event, contextIds))
      .sort((left, right) => eventTime(left) - eventTime(right));
    const entries = await Promise.all(
      messages
        .slice(-MAX_CONSOLE_ENTRIES)
        .map((event) => toConsoleEntry(send, event)),
    );
    const newest = entries.map(({ timestamp, level, text, source }) => ({
      timestamp: Math.round(timestamp),
      level: level.slice(0, 32),
      text: redact(text).slice(0, MAX_CONSOLE_TEXT),
      ...(source ? { source } : {}),
    }));
    while (byteLength(newest) > MAX_RESULT_BYTES) newest.shift();
    return {
      ok: true,
      console: {
        entries: newest,
        truncated: newest.length < messages.length,
      },
    };
  });
}

export async function runJavaScript(tabId, origin, code) {
  return await withDebugger(tabId, origin, async (send, _events, contexts) => {
    const { frameTree } = await send("Page.getFrameTree");
    const context = contexts.find(
      ({ auxData }) =>
        auxData?.isDefault && auxData.frameId === frameTree.frame.id,
    );
    if (!context) {
      return {
        ok: false,
        code: "stale-target",
        message: "The page changed before the script could run",
      };
    }
    let timer;
    const response = await Promise.race([
      send("Runtime.evaluate", {
        expression: code,
        uniqueContextId: context.uniqueId,
        awaitPromise: true,
        returnByValue: true,
        timeout: SCRIPT_TIMEOUT_MS,
      }),
      new Promise((_resolve, reject) => {
        timer = setTimeout(
          () =>
            reject(
              new Error(
                "The script did not finish in time; it may still be running",
              ),
            ),
          PROMISE_TIMEOUT_MS,
        );
      }),
    ]).finally(() => clearTimeout(timer));
    const threw = !!response.exceptionDetails;
    const full = threw
      ? describeException(response.exceptionDetails)
      : describeValue(response.result);
    let text = full.slice(0, MAX_RESULT_BYTES);
    while (byteLength(text) > MAX_RESULT_BYTES) {
      text = text.slice(0, Math.floor(text.length * 0.8));
    }
    return {
      ok: true,
      evaluation: { threw, text, truncated: text.length < full.length },
    };
  });
}
