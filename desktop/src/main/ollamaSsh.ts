import type { SshConnection, SshStatus } from "@continuedev/shared/editor";
import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { createConnection, createServer, isIPv6 } from "node:net";

const loopback = "127.0.0.1";

export function sshEndpoint(port: number) {
  return `http://${loopback}:${port}`;
}

export function loopbackPort(base?: string) {
  if (!base || !URL.canParse(base)) return;
  const url = new URL(base);
  if (["localhost", loopback, "[::1]"].includes(url.hostname)) {
    return Number(url.port || (url.protocol === "https:" ? 443 : 80));
  }
}

function port(value: number) {
  if (!Number.isInteger(value) || value < 1 || value > 65535) {
    throw new Error("Ports must be whole numbers from 1 to 65535.");
  }
  return value;
}

export function validateSsh(input: SshConnection): SshConnection {
  if (input.mode === "existing") {
    return { mode: "existing", localPort: port(input.localPort) };
  }
  if (
    input.mode !== "managed" ||
    typeof input.host !== "string" ||
    (!/^[a-z0-9_][a-z0-9_.-]*$/i.test(input.host) && !isIPv6(input.host))
  ) {
    throw new Error(
      "Enter an SSH host or alias, without a username or command.",
    );
  }
  if (
    input.user !== undefined &&
    (typeof input.user !== "string" ||
      !/^[a-z0-9_][a-z0-9_.-]*$/i.test(input.user))
  ) {
    throw new Error("Enter a valid SSH username or leave it blank.");
  }
  return {
    mode: "managed",
    host: input.host,
    user: input.user,
    sshPort: input.sshPort === undefined ? undefined : port(input.sshPort),
    remotePort: port(input.remotePort),
    localPort:
      input.localPort === undefined ? undefined : port(input.localPort),
    // SSH stays down by default: a machine connects only when the
    // user activates it (Connect toggle or Save & connect), never
    // on app startup. Legacy autoConnect:true is ignored.
    autoConnect: false,
    startOllama: input.startOllama === true,
  };
}

async function availablePort(
  requested: number | undefined,
  reserved: Set<number>,
) {
  for (;;) {
    const server = createServer();
    server.listen(requested ?? 0, loopback);
    try {
      await once(server, "listening");
    } catch {
      throw new Error(
        requested
          ? `Local port ${requested} is busy or unavailable. Choose another port or Automatic.`
          : "No free local port available.",
      );
    }
    const address = server.address();
    server.close();
    if (address && typeof address !== "string" && !reserved.has(address.port)) {
      return address.port;
    }
  }
}

function listening(localPort: number) {
  return new Promise<boolean>((resolve) => {
    const socket = createConnection(localPort, loopback);
    socket.once("error", () => resolve(false));
    socket.once("connect", () => {
      socket.destroy();
      resolve(true);
    });
  });
}

export interface WatchOllamaSshOptions {
  /** User-configured machine label for actionable status text. */
  label?: string;
  /** Bounded time to establish the SSH forwarding listener. */
  connectTimeoutMs?: number;
  /** Bounded Ollama probe after SSH forwarding is up. */
  probeTimeoutMs?: number;
}

function sshFailureDetail(
  label: string,
  error: string,
  elapsedMs: number,
  timeoutMs: number,
  timedOut = false,
): string {
  const text = error.toLowerCase();
  const seconds = Math.max(1, Math.round(timeoutMs / 1000));
  if (
    /tailscale|authenticate|authentication required|check required|approval|permission denied|publickey|host key verification/.test(
      text,
    )
  ) {
    return (
      `SSH authentication required for ${label}. Approve the ` +
      `Tailscale authentication/check request or fix SSH credentials, ` +
      `then click Connect again.`
    );
  }
  if (
    timedOut ||
    /timed out|timeout|banner exchange|operation timed/.test(text)
  ) {
    return (
      `SSH connection to ${label} timed out after ${seconds}s. ` +
      `Check Tailscale authentication and host reachability, then ` +
      `click Connect again.`
    );
  }
  if (
    /connection refused|no route to host|network is unreachable|could not resolve|name or service not known|host is down/.test(
      text,
    )
  ) {
    return (
      `SSH connection to ${label} failed: host unreachable. ` +
      `Check the machine is online and Tailscale is connected, then ` +
      `click Connect again.`
    );
  }
  void elapsedMs;
  return (
    `SSH connection to ${label} failed. Check the host, SSH agent ` +
    `and known hosts, then click Connect again.`
  );
}

/** Only a validated Tailscale approval URL may leave main. Raw
 * stderr, addresses, secrets, and other URLs stay hidden. */
export function tailscaleApprovalUrl(error: string): string | undefined {
  for (const match of error.matchAll(/https:\/\/[^\s"'<>]+/g)) {
    const candidate = match[0].replace(/[).,;]+$/, "");
    if (!URL.canParse(candidate)) continue;
    const url = new URL(candidate);
    if (
      url.protocol === "https:" &&
      url.hostname === "login.tailscale.com" &&
      url.pathname.startsWith("/a/") &&
      url.pathname.length > 3
    ) {
      return url.href;
    }
  }
  return undefined;
}

function isAuthWait(error: string): boolean {
  return /tailscale|authenticate|authentication required|check required|approval/i.test(
    error,
  );
}

export function watchOllamaSsh(
  input: SshConnection,
  reserved: Set<number>,
  models: (url: string) => Promise<string[] | null>,
  changed: (status: SshStatus) => void,
  launch = spawn,
  options: WatchOllamaSshOptions = {},
) {
  const label = options.label ?? "SSH machine";
  const connectTimeoutMs = options.connectTimeoutMs ?? 60000;
  const probeTimeoutMs = options.probeTimeoutMs ?? 5000;
  let reconnectAttempts = 0;
  let child: ChildProcess | undefined;
  let timer: NodeJS.Timeout | undefined;
  let stopped = false;
  let test: (() => Promise<void>) | undefined;
  let status: SshStatus = { state: "connecting", detail: "Connecting..." };

  function update(next: SshStatus) {
    if (
      stopped ||
      (status.state === next.state &&
        status.port === next.port &&
        status.detail === next.detail &&
        status.authRequired === next.authRequired &&
        status.approvalUrl === next.approvalUrl)
    )
      return;
    status = next;
    changed(next);
  }

  async function start() {
    const ssh = validateSsh(input);
    if (ssh.localPort && reserved.has(ssh.localPort)) {
      throw new Error(`Port ${ssh.localPort} is reserved for another server.`);
    }
    const local =
      ssh.mode === "existing"
        ? ssh.localPort
        : await availablePort(ssh.localPort, reserved);
    if (stopped) return;
    update({ state: "connecting", port: local, detail: "Connecting..." });
    const startedAt = Date.now();
    const deadline = startedAt + connectTimeoutMs;
    if (ssh.mode === "managed") {
      const process = launch(
        "ssh",
        [
          ...(ssh.startOllama ? ["-tt"] : ["-N", "-T"]),
          "-a",
          "-x",
          "-S",
          "none",
          "-o",
          "BatchMode=yes",
          "-o",
          "StrictHostKeyChecking=yes",
          "-o",
          "ExitOnForwardFailure=yes",
          "-o",
          "ForkAfterAuthentication=no",
          "-o",
          "ServerAliveInterval=15",
          "-o",
          "ConnectTimeout=15",
          "-L",
          `${loopback}:${local}:${loopback}:${ssh.remotePort}`,
          ...(ssh.sshPort ? ["-p", String(ssh.sshPort)] : []),
          ...(ssh.user ? ["-l", ssh.user] : []),
          ssh.host,
          ...(ssh.startOllama
            ? [
                `exec env OLLAMA_HOST=${loopback}:${ssh.remotePort} ollama serve`,
              ]
            : []),
        ],
        { stdio: ["ignore", "pipe", "pipe"], windowsHide: true },
      );
      child = process;
      let error = "";
      let timedOut = false;
      const capture = (data: Buffer) => {
        error = (error + data).slice(-1024);
        if (!stopped && status.state === "connecting" && isAuthWait(error)) {
          update({
            state: "connecting",
            port: local,
            authRequired: true,
            approvalUrl: tailscaleApprovalUrl(error),
            detail:
              `Waiting for Tailscale authentication approval for ${label}. ` +
              `Approve it, or wait for the connection timeout and click Connect again.`,
          });
        }
      };
      process.stderr.on("data", capture);
      if (ssh.startOllama) process.stdout.on("data", capture);
      process.once("error", () => {
        error = "Cannot run OpenSSH. Check that ssh is installed.";
      });
      process.once("close", (code) => {
        clearTimeout(timer);
        test = undefined;
        child = undefined;
        if (stopped) return;
        const wasEstablished =
          status.state === "connected" || status.state === "offline";
        if (
          wasEstablished &&
          reconnectAttempts < 1 &&
          (!ssh.startOllama || code === 255)
        ) {
          reconnectAttempts += 1;
          update({
            state: "connecting",
            detail: `SSH connection to ${label} dropped. Reconnecting...`,
          });
          timer = setTimeout(connect, 1000);
          return;
        }
        // Initial auth, permission, unreachable, and timeout failures
        // are terminal and visible. Retrying forever in Connecting
        // hid Tailscale check approval and leaked raw ssh stderr.
        update({
          state: "failed",
          authRequired: isAuthWait(error) || undefined,
          approvalUrl: tailscaleApprovalUrl(error),
          detail: sshFailureDetail(
            label,
            error,
            Date.now() - startedAt,
            connectTimeoutMs,
            timedOut,
          ),
        });
      });
      while (child === process && !stopped && !(await listening(local))) {
        if (Date.now() >= deadline) {
          timedOut = true;
          process.kill();
          // Fake or wedged children may not emit close promptly.
          setTimeout(() => {
            if (!stopped && child === process) {
              child = undefined;
              update({
                state: "failed",
                authRequired: isAuthWait(error) || undefined,
                approvalUrl: tailscaleApprovalUrl(error),
                detail: sshFailureDetail(
                  label,
                  error,
                  Date.now() - startedAt,
                  connectTimeoutMs,
                  true,
                ),
              });
            }
          }, 1000).unref?.();
          return;
        }
        await new Promise((resolve) => setTimeout(resolve, 200));
      }
      if (child !== process || stopped) return;
    }
    const current = child;
    let lastModels: string[] | null = null;
    async function check() {
      const names = await Promise.race([
        models(sshEndpoint(local)),
        new Promise<null>((resolve) => {
          const probeTimer = setTimeout(() => resolve(null), probeTimeoutMs);
          probeTimer.unref?.();
        }),
      ]);
      if (stopped || current !== child) return;
      clearTimeout(timer);
      if (
        !names &&
        ssh.mode === "managed" &&
        ssh.startOllama &&
        Date.now() < deadline
      ) {
        update({
          state: "connecting",
          port: local,
          detail: "Starting remote Ollama...",
        });
        timer = setTimeout(test!, 1000);
        return;
      }
      if (
        names &&
        lastModels &&
        names.length === lastModels.length &&
        names.some((name, i) => name !== lastModels![i])
      ) {
        changed(status);
      }
      lastModels = names;
      reconnectAttempts = 0;
      update({
        state: names ? "connected" : "offline",
        port: local,
        detail: names
          ? `Connected · ${names.length} model${names.length === 1 ? "" : "s"}`
          : ssh.mode === "managed"
            ? `SSH up · Ollama unavailable on remote port ${ssh.remotePort}. ` +
              `Check Ollama is running on the SSH host` +
              (ssh.remotePort === 11434
                ? "."
                : " (usually port 11434, not the local forwarded port).")
            : "No Ollama response. Check your tunnel.",
      });
      timer = setTimeout(test!, 15000);
    }
    let checking: Promise<void> | undefined;
    test = () =>
      (checking ??= check().finally(() => {
        checking = undefined;
      }));
    await test();
  }

  function connect() {
    void start().catch((error) =>
      update({ state: "failed", detail: error.message }),
    );
  }
  queueMicrotask(connect);
  return {
    get status() {
      return status;
    },
    async test() {
      await test?.();
      return { ok: status.state === "connected", detail: status.detail };
    },
    async stop() {
      stopped = true;
      clearTimeout(timer);
      const process = child;
      if (!process) return;
      const closed = (ms: number) =>
        once(process, "close", { signal: AbortSignal.timeout(ms) }).then(
          () => true,
          () => false,
        );
      const exited = closed(3000);
      process.kill();
      if (await exited) return;
      const killed = closed(1000);
      process.kill("SIGKILL");
      await killed;
    },
  };
}
