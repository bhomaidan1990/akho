export async function connect(port, urlPart, diagnostics = () => "") {
  for (let attempt = 0; attempt < 60; attempt++) {
    try {
      const pages = await (
        await fetch(`http://localhost:${port}/json`, {
          signal: AbortSignal.timeout(2000),
        })
      ).json();
      const page = pages.find(
        (p) => p.type === "page" && p.url.includes(urlPart),
      );
      if (page) {
        return page.webSocketDebuggerUrl;
      }
    } catch {}
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error(`Electron window did not open: ${diagnostics("")}`);
}

export async function openCdp(url) {
  const ws = new WebSocket(url);
  await new Promise((resolve, reject) => {
    ws.onopen = resolve;
    ws.onerror = () => reject(new Error("CDP websocket failed to open"));
  });
  let id = 0;
  const pending = new Map();
  const rejectAll = (error) => {
    for (const { reject, timer } of pending.values()) {
      clearTimeout(timer);
      reject(error);
    }
    pending.clear();
  };
  ws.onmessage = (event) => {
    const message = JSON.parse(event.data);
    const entry = pending.get(message.id);
    if (!entry) {
      return;
    }
    pending.delete(message.id);
    clearTimeout(entry.timer);
    if (message.error) {
      entry.reject(new Error(`CDP error: ${JSON.stringify(message.error)}`));
    } else {
      entry.resolve(message.result);
    }
  };
  // A closed/errored socket must fail fast instead of leaving every pending
  // call (and therefore the test) hanging until its outer timeout.
  ws.onclose = () => rejectAll(new Error("CDP websocket closed"));
  ws.onerror = () => rejectAll(new Error("CDP websocket error"));
  const call = (method, params = {}, timeoutMs = 30000) =>
    new Promise((resolve, reject) => {
      const callId = ++id;
      const timer = setTimeout(() => {
        pending.delete(callId);
        reject(new Error(`CDP ${method} timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      pending.set(callId, { resolve, reject, timer });
      ws.send(JSON.stringify({ id: callId, method, params }));
    });
  return {
    call,
    close: () => ws.close(),
    evaluate: async (expression) => {
      const result = await call("Runtime.evaluate", {
        expression,
        awaitPromise: true,
        returnByValue: true,
      });
      if (result.exceptionDetails) {
        throw new Error(
          `Runtime.evaluate failed: ${JSON.stringify(result.exceptionDetails).slice(0, 1000)}`,
        );
      }
      return result.result.value;
    },
  };
}

export async function waitFor(check, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      if (await check()) {
        return true;
      }
    } catch {
      // Page may still be loading/navigating; keep polling until deadline.
    }
    await new Promise((r) => setTimeout(r, 500));
  }
  return false;
}
