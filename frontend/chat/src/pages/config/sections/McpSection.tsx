import {
  ArrowPathIcon,
  ChevronDownIcon,
  PlusIcon,
  ShieldCheckIcon,
  ShieldExclamationIcon,
  TrashIcon,
} from "@heroicons/react/24/outline";
import type {
  ManagedMcpServer,
  McpSessionRecoverySetting,
} from "@continuedev/shared";
import { BUILT_IN_GROUP_NAME } from "@continuedev/shared/tools/builtIn";
import {
  MCP_PRESETS,
  type McpPreset,
} from "@continuedev/shared/context/mcp/mcpPresets";
import {
  formatKeyValueLines,
  isIncompleteMcpServer,
  isSecretRef,
  McpServerInput,
  normalizeMcpServerInput,
  parseArgsLines,
  parseKeyValueLines,
  parseMcpServerJsonPaste,
} from "@continuedev/shared/context/mcp/mcpServerInput";
import {
  useCallback,
  useContext,
  useEffect,
  useId,
  useRef,
  useState,
} from "react";
import { useSearchParams } from "react-router-dom";
import Alert from "../../../components/gui/Alert";
import { ToolTip } from "../../../components/gui/Tooltip";
import { Button, Card, EmptyState } from "../../../components/ui";
import { IdeMessengerContext } from "../../../context/IdeMessenger";
import { useAppDispatch, useAppSelector } from "../../../redux/hooks";
import {
  renameMcpServerToolPolicies,
  toggleToolGroupSetting,
} from "../../../redux/slices/uiSlice";
import { ConfigHeader } from "../components/ConfigHeader";
import { ToolPolicyItem } from "../components/ToolPolicyItem";
import { mcpOAuthAction } from "./mcpOAuth";
import { mcpPresetRowState } from "./mcpPresetRow";
import { mcpToolPinningState, planToolPolicyRename } from "./mcpPinning";
import { duplicateToolNames, MCP_ACCESS_TOOLS } from "./ToolsSection";

/**
 * MCP server manager.
 *
 * Design adapted from aaif-goose/goose (Apache-2.0) extension manager
 * (ui/desktop/src/components/settings/extensions), reimplemented for
 * Continue's config sources, workspace trust (#24) and tool pinning (#25).
 */

const ORIGIN_LABELS: Record<ManagedMcpServer["origin"], string> = {
  global: "Global (~/.continue/mcpServers)",
  "workspace-continue": "Workspace (.continue/mcpServers)",
  "workspace-mcp-json": "Workspace (.mcp.json)",
  "workspace-cursor": "Workspace (.cursor/mcp.json)",
  "workspace-config": "Workspace config",
  config: "Config file",
  unknown: "Unknown source",
};

const STATUS_LABELS: Record<ManagedMcpServer["status"], string> = {
  connected: "Connected",
  connecting: "Connecting",
  "not-connected": "Not connected",
  disabled: "Disabled",
  authenticating: "Authenticating",
  error: "Connection failed",
  untrusted: "Awaiting trust",
};

const STATUS_COLORS: Record<ManagedMcpServer["status"], string> = {
  connected: "bg-success",
  connecting: "bg-warning",
  "not-connected": "bg-description-muted",
  disabled: "bg-description-muted",
  authenticating: "bg-warning",
  error: "bg-error",
  untrusted: "bg-warning",
};

const inputClassName =
  "border-command-border bg-vsc-input-background text-foreground box-border w-full rounded-md border border-solid px-2 py-1 text-sm";
const labelClassName = "text-description mb-1 block text-xs font-medium";

type Scope = "global" | "workspace";
type TransportChoice = "stdio" | "streamable-http" | "sse";

interface ServerFormState {
  name: string;
  /** Declared session recovery, carried through edits (issue 440). */
  sessionRecovery?: McpSessionRecoverySetting;
  transport: TransportChoice;
  command: string;
  args: string;
  cwd: string;
  env: string;
  url: string;
  headers: string;
  apiKey: string;
}

const EMPTY_FORM: ServerFormState = {
  name: "",
  transport: "stdio",
  command: "",
  args: "",
  cwd: "",
  env: "",
  url: "",
  headers: "",
  apiKey: "",
};

function formFromServer(server: ManagedMcpServer): ServerFormState {
  // One credential only: an Authorization secret reference wins, so
  // do not also populate the apiKey field from a duplicate definition.
  const authorization = Object.entries(server.headers ?? {}).find(
    ([key]) => key.toLowerCase() === "authorization",
  )?.[1];
  const duplicateApiKey = authorization && isSecretRef(authorization);
  return {
    name: server.name,
    sessionRecovery: server.sessionRecovery,
    transport:
      server.transport === "sse"
        ? "sse"
        : server.transport === "stdio"
          ? "stdio"
          : "streamable-http",
    command: server.command ?? "",
    args: (server.args ?? []).join("\n"),
    cwd: server.cwd ?? "",
    env: formatKeyValueLines(server.env),
    url: server.url ?? "",
    headers: formatKeyValueLines(server.headers),
    apiKey: duplicateApiKey ? "" : (server.apiKey ?? ""),
  };
}

function inputFromForm(form: ServerFormState): McpServerInput {
  return normalizeMcpServerInput({
    name: form.name,
    sessionRecovery: form.sessionRecovery,
    type: form.transport,
    command: form.transport === "stdio" ? form.command : undefined,
    args: form.transport === "stdio" ? parseArgsLines(form.args) : undefined,
    cwd: form.transport === "stdio" ? form.cwd || undefined : undefined,
    env:
      form.transport === "stdio"
        ? parseKeyValueLines(form.env, "environment variable")
        : undefined,
    url: form.transport === "stdio" ? undefined : form.url,
    headers:
      form.transport === "stdio"
        ? undefined
        : parseKeyValueLines(form.headers, "header"),
    apiKey: form.transport === "stdio" ? undefined : form.apiKey || undefined,
  });
}

function sessionRecoverySummaryText(
  server: ManagedMcpServer,
): string | undefined {
  const summary = server.sessionRecoverySummary ?? server.sessionRecovery;
  if (summary === false) {
    return "Session recovery: off (explicit opt-out). Session loss stays guidance-only.";
  }
  if (!summary) return undefined;
  const initKeys = Object.keys(summary.initArguments ?? {}).sort();
  const bound = summary.sessionBoundTools?.length
    ? ` Session-bound tools: ${summary.sessionBoundTools.join(", ")}.`
    : "";
  return `Session recovery: one ${summary.initTool} re-init${
    initKeys.length ? ` with declared arguments (${initKeys.join(", ")})` : ""
  } and one retry after session loss, only with approval.${bound}`;
}

function ServerFormFields({
  form,
  setForm,
  nameDisabled,
}: {
  form: ServerFormState;
  setForm: (form: ServerFormState) => void;
  nameDisabled?: boolean;
}) {
  const id = useId();
  const set = (patch: Partial<ServerFormState>) =>
    setForm({ ...form, ...patch });
  return (
    <div className="space-y-3">
      <div className="flex flex-wrap gap-3">
        <div className="min-w-0 flex-auto">
          <label className={labelClassName} htmlFor={`${id}-name`}>
            Name
          </label>
          <input
            id={`${id}-name`}
            className={inputClassName}
            value={form.name}
            disabled={nameDisabled}
            placeholder="echo"
            onChange={(e) => set({ name: e.target.value })}
          />
        </div>
        <div>
          <label className={labelClassName} htmlFor={`${id}-transport`}>
            Transport
          </label>
          <select
            id={`${id}-transport`}
            className={inputClassName}
            value={form.transport}
            onChange={(e) =>
              set({ transport: e.target.value as TransportChoice })
            }
          >
            <option value="stdio">stdio (local command)</option>
            <option value="streamable-http">Streamable HTTP</option>
            <option value="sse">SSE</option>
          </select>
        </div>
      </div>
      {form.transport === "stdio" ? (
        <>
          <div>
            <label className={labelClassName} htmlFor={`${id}-command`}>
              Command
            </label>
            <input
              id={`${id}-command`}
              className={inputClassName}
              value={form.command}
              placeholder="node"
              onChange={(e) => set({ command: e.target.value })}
            />
          </div>
          <div>
            <label className={labelClassName} htmlFor={`${id}-args`}>
              Arguments (one per line)
            </label>
            <textarea
              id={`${id}-args`}
              className={inputClassName}
              rows={3}
              value={form.args}
              placeholder={"/path/to/server.mjs"}
              onChange={(e) => set({ args: e.target.value })}
            />
          </div>
          <div>
            <label className={labelClassName} htmlFor={`${id}-cwd`}>
              Working directory (optional)
            </label>
            <input
              id={`${id}-cwd`}
              className={inputClassName}
              value={form.cwd}
              onChange={(e) => set({ cwd: e.target.value })}
            />
          </div>
          <div>
            <label className={labelClassName} htmlFor={`${id}-env`}>
              Environment variables (KEY=VALUE per line)
            </label>
            <textarea
              id={`${id}-env`}
              className={inputClassName}
              rows={3}
              value={form.env}
              placeholder={"TOKEN=${{ secrets.MY_TOKEN }}"}
              onChange={(e) => set({ env: e.target.value })}
            />
          </div>
        </>
      ) : (
        <>
          <div>
            <label className={labelClassName} htmlFor={`${id}-url`}>
              URL
            </label>
            <input
              id={`${id}-url`}
              className={inputClassName}
              value={form.url}
              placeholder="https://example.com/mcp"
              onChange={(e) => set({ url: e.target.value })}
            />
          </div>
          <div>
            <label className={labelClassName} htmlFor={`${id}-headers`}>
              Headers (KEY=VALUE per line)
            </label>
            <textarea
              id={`${id}-headers`}
              className={inputClassName}
              rows={3}
              value={form.headers}
              placeholder={"Authorization=Bearer ${{ secrets.API_KEY }}"}
              onChange={(e) => set({ headers: e.target.value })}
            />
          </div>
          <div>
            <label className={labelClassName} htmlFor={`${id}-apiKey`}>
              API key (optional)
            </label>
            <input
              id={`${id}-apiKey`}
              type="password"
              className={inputClassName}
              value={form.apiKey}
              placeholder={"${{ secrets.API_KEY }}"}
              onChange={(e) => set({ apiKey: e.target.value })}
            />
            <p className="mt-1 text-xs text-description">
              Sent as a Bearer token. Stored as the YAML apiKey field, or as an
              Authorization header in JSON definitions. Changing it (or headers)
              on a workspace server asks for trust again.
            </p>
          </div>
        </>
      )}
      <p className="text-xs text-description">
        Use {"${{ secrets.NAME }}"} for secrets: the value is read from the
        system keychain, ~/.continue/.env or the process environment when the
        server starts and is never stored in the server definition. A token
        typed into API key or the Authorization header moves to the system
        keychain when you save.
      </p>
    </div>
  );
}

/** ideMessenger.request wraps results; surface core errors as throws. */
async function unwrap<T>(
  request: Promise<
    { status: "success"; content: T } | { status: "error"; error: string }
  >,
): Promise<T> {
  const result = await request.catch(() => {
    throw new Error(
      "The MCP manager is unavailable. Check the app connection and refresh before retrying.",
    );
  });
  if (result.status === "error") {
    if (result.error.includes("MCP server definition changed")) {
      throw new Error(
        "MCP server definition changed. Refresh and review it again before changing trust.",
      );
    }
    if (
      /already exists|duplicate MCP server|rename refused/i.test(result.error)
    ) {
      throw new Error(
        "This server name or filename is already in use. Edit the existing server or choose another name.",
      );
    }
    if (/No workspace folder is open/.test(result.error)) {
      throw new Error(
        "Open a workspace folder before adding a workspace server.",
      );
    }
    throw new Error(
      "Could not update MCP servers. Check the definition and file permissions, then refresh before retrying.",
    );
  }
  return result.content;
}

function Badge({ children }: { children: React.ReactNode }) {
  return (
    <span className="rounded bg-input px-1.5 py-0.5 text-2xs text-description">
      {children}
    </span>
  );
}

export function McpSection() {
  const ideMessenger = useContext(IdeMessengerContext);
  const [searchParams] = useSearchParams();
  const dispatch = useAppDispatch();
  const toolSettings = useAppSelector((state) => state.ui.toolSettings);
  const approvedToolDefinitions = useAppSelector(
    (state) => state.ui.approvedToolDefinitions,
  );
  const configStatuses = useAppSelector(
    (state) => state.config.config.mcpServerStatuses,
  );
  const availableTools = useAppSelector((state) => state.config.config.tools);
  const toolGroupSettings = useAppSelector(
    (state) => state.ui.toolGroupSettings,
  );
  const duplicateDetection = duplicateToolNames(availableTools);
  const accessTools = availableTools.filter((tool) =>
    MCP_ACCESS_TOOLS.has(tool.function.name),
  );

  const [servers, setServers] = useState<ManagedMcpServer[] | undefined>(
    undefined,
  );
  const [error, setError] = useState<string | undefined>(undefined);
  const [listFailed, setListFailed] = useState(false);
  const errorRef = useRef<HTMLDivElement>(null);
  const [notice, setNotice] = useState<string | undefined>(undefined);
  const [busy, setBusy] = useState<string | undefined>(undefined);
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});
  const [editingId, setEditingId] = useState<string | undefined>(undefined);
  const [editForm, setEditForm] = useState<ServerFormState>(EMPTY_FORM);
  const [confirmRemoveId, setConfirmRemoveId] = useState<string | undefined>(
    undefined,
  );
  const [showAdd, setShowAdd] = useState(searchParams.get("add") === "1");
  const [addMode, setAddMode] = useState<"form" | "json">("form");
  const [addForm, setAddForm] = useState<ServerFormState>(EMPTY_FORM);
  const [addJson, setAddJson] = useState("");
  const [addScope, setAddScope] = useState<Scope>("workspace");
  const requestSeq = useRef(0);

  useEffect(() => {
    if (error) errorRef.current?.focus();
  }, [error]);

  const refresh = useCallback(
    async (reload = false) => {
      const seq = ++requestSeq.current;
      try {
        const result = await unwrap(
          ideMessenger.request("mcp/listServers", { reload }),
        );
        if (requestSeq.current === seq) {
          setServers(result);
          setListFailed(false);
        }
      } catch {
        if (requestSeq.current === seq) {
          setListFailed(true);
          setServers(undefined);
        }
      }
    },
    [ideMessenger],
  );

  // Connection state changes arrive as config updates; re-list so health,
  // tools and stderr stay current after add/enable/restart.
  useEffect(() => {
    void refresh();
  }, [refresh, configStatuses]);

  const run = async (
    label: string,
    action: () => Promise<ManagedMcpServer[] | void>,
  ) => {
    setBusy(label);
    setError(undefined);
    setNotice(undefined);
    try {
      const result = await action();
      if (result) {
        setServers(result);
        setListFailed(false);
      } else {
        await refresh();
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(undefined);
    }
  };

  const onToggleEnabled = (server: ManagedMcpServer) =>
    run(server.id, async () => {
      await unwrap(
        ideMessenger.request("mcp/setServerEnabled", {
          id: server.id,
          enabled: !server.enabled,
        }),
      );
    });

  const onRestart = (server: ManagedMcpServer) =>
    run(server.id, () =>
      unwrap(ideMessenger.request("mcp/reloadServer", { id: server.id })),
    );

  const onSetTrust = (server: ManagedMcpServer, trusted: boolean) =>
    run(server.id, async () => {
      const { id, sourceFile, fingerprint } = server;
      if (!sourceFile || !fingerprint) {
        throw new Error(
          "Missing MCP server details. Refresh and review the definition again.",
        );
      }
      return unwrap(
        ideMessenger.request("mcp/setServerTrust", {
          id,
          trusted,
          sourceFile,
          fingerprint,
        }),
      );
    });

  const onRemove = (server: ManagedMcpServer) =>
    run(server.id, async () => {
      const result = await unwrap(
        ideMessenger.request("mcp/removeServer", { id: server.id }),
      );
      setConfirmRemoveId(undefined);
      return result;
    });

  const onSaveEdit = (server: ManagedMcpServer) =>
    run(server.id, async () => {
      const { servers: result, update } = await unwrap(
        ideMessenger.request("mcp/updateServer", {
          id: server.id,
          server: inputFromForm(editForm),
        }),
      );
      setEditingId(undefined);
      const notes: string[] = [];
      if (update.renamed) {
        const { oldName, newName, toolNames } = update.renamed;
        const plan = planToolPolicyRename(
          oldName,
          newName,
          toolNames,
          toolSettings,
          approvedToolDefinitions,
        );
        dispatch(
          renameMcpServerToolPolicies({
            oldServerName: oldName,
            newServerName: newName,
            moves: plan.moves,
          }),
        );
        notes.push(
          `Renamed "${oldName}" to "${newName}".` +
            (update.trustPreserved
              ? " Workspace trust carried over (definition unchanged)."
              : ""),
        );
        if (toolNames.length === 0) {
          notes.push(
            "It was not connected, so its tools were unknown: existing tool approvals were not carried over and will ask first again.",
          );
        }
        if (plan.collisions.length > 0) {
          notes.push(
            `Tool approvals for ${plan.collisions.join(", ")} already existed under the new name and were left untouched.`,
          );
        }
      }
      if (update.requiresReconsent) {
        notes.push(
          "This workspace server's security-relevant definition changed (or was never trusted): review the diff below and choose Trust & start before it will run.",
        );
      }
      setNotice(notes.length > 0 ? notes.join(" ") : undefined);
      return result;
    });

  const onOAuth = (server: ManagedMcpServer, remove: boolean) =>
    run(server.id, async () => {
      if (!server.url) {
        return;
      }
      await unwrap(
        ideMessenger.request(
          remove ? "mcp/removeAuthentication" : "mcp/startAuthentication",
          { serverId: server.id, serverUrl: server.url },
        ),
      );
      await refresh(true);
    });

  const onAddPreset = (preset: McpPreset) =>
    run(`preset-${preset.id}`, async () => {
      const result = await unwrap(
        ideMessenger.request("mcp/addServers", {
          servers: [preset.server],
          scope: preset.scope,
          disabled: preset.startDisabled,
        }),
      );
      setNotice(
        preset.startDisabled
          ? `${preset.title} added to this workspace, disabled. Use Trust & start or Enable & start in its preset row when you need it.`
          : `${preset.title} added to this workspace, enabled by default. Workspace trust still gates starting it: review it below and choose Trust & start. Disable it any time; that choice persists.`,
      );
      return result;
    });

  const onAdd = () =>
    run("add", async () => {
      const inputs =
        addMode === "json"
          ? parseMcpServerJsonPaste(addJson, addForm.name || undefined)
          : [inputFromForm(addForm)];
      const result = await unwrap(
        ideMessenger.request("mcp/addServers", {
          servers: inputs,
          scope: addScope,
        }),
      );
      setShowAdd(false);
      setAddForm(EMPTY_FORM);
      setAddJson("");
      setAddScope("workspace");
      return result;
    });

  return (
    <>
      <ConfigHeader
        title="MCP Servers"
        subtext="Add, enable, inspect and restart Model Context Protocol servers from every config source"
        className="mb-2"
      />
      <div className="mb-4 flex items-center gap-2">
        <Button
          variant="secondary"
          size="sm"
          disabled={busy !== undefined}
          aria-expanded={showAdd}
          onClick={() => {
            setError(undefined);
            setAddScope("workspace");
            setShowAdd(!showAdd);
          }}
        >
          <PlusIcon className="mr-1 inline h-3 w-3" /> Add server
        </Button>
        <Button
          variant="ghost"
          size="sm"
          disabled={busy !== undefined}
          onClick={() => void refresh(true)}
        >
          <ArrowPathIcon className="mr-1 inline h-3 w-3" /> Refresh
        </Button>
      </div>

      {accessTools.length > 0 && (
        <section className="mb-4" aria-labelledby="mcp-agent-access">
          <h3
            id="mcp-agent-access"
            className="mb-1.5 mt-0 px-1 text-base font-semibold"
          >
            Agent access
          </h3>
          <div className="divide-x-0 divide-y divide-solid divide-border overflow-hidden rounded-default border border-solid border-border bg-input">
            {accessTools.map((tool) => (
              <ToolPolicyItem
                key={tool.function.name}
                tool={tool}
                duplicatesDetected={duplicateDetection[tool.function.name]}
                isGroupEnabled={
                  toolGroupSettings[BUILT_IN_GROUP_NAME] !== "exclude"
                }
              />
            ))}
          </div>
        </section>
      )}

      {servers !== undefined && (
        <Card className="mb-4">
          <p className="mb-2 text-sm font-medium">Optional presets</p>
          <div className="space-y-3">
            {MCP_PRESETS.map((preset) => {
              const row = mcpPresetRowState(preset, servers);
              return (
                <div key={preset.id}>
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="text-sm font-medium">{preset.title}</span>
                    <Badge>
                      {preset.startDisabled
                        ? "disabled by default"
                        : "enabled by default"}
                    </Badge>
                    {row.added && row.statusLabel && (
                      <Badge>
                        <span role="status">{row.statusLabel}</span>
                      </Badge>
                    )}
                    <div className="flex-1" />
                    <Button
                      variant="secondary"
                      size="sm"
                      disabled={busy !== undefined || row.action === "none"}
                      aria-label={
                        row.action === "trust" && row.server
                          ? `Trust and start ${row.server.name}`
                          : row.action === "enable" && row.server
                            ? `Enable and start ${row.server.name}`
                            : undefined
                      }
                      onClick={() => {
                        if (row.action === "add") {
                          onAddPreset(preset);
                        } else if (row.action === "trust" && row.server) {
                          void onSetTrust(row.server, true);
                        } else if (row.action === "enable" && row.server) {
                          void onToggleEnabled(row.server);
                        }
                      }}
                    >
                      {row.buttonLabel}
                    </Button>
                  </div>
                  <p className="mt-1 text-xs text-description">
                    {preset.description}
                  </p>
                  <p className="mt-1 text-xs text-description">
                    {preset.setupNote}{" "}
                    <a
                      href={preset.homepage}
                      target="_blank"
                      rel="noreferrer"
                      className="underline"
                    >
                      {preset.homepage}
                    </a>
                  </p>
                </div>
              );
            })}
          </div>
        </Card>
      )}

      {listFailed && (
        <Alert type="error" size="sm" role="alert" className="mb-4">
          Could not load MCP servers. Check the app connection and select
          Refresh to retry.
        </Alert>
      )}

      {error && (
        <div className="mb-4" role="alert" tabIndex={-1} ref={errorRef}>
          <Alert type="error" size="sm">
            <span className="text-xs">{error}</span>
          </Alert>
        </div>
      )}

      {notice && (
        <div className="mb-4">
          <Alert type="info" size="sm">
            <span className="text-xs">{notice}</span>
          </Alert>
        </div>
      )}

      {showAdd && (
        <Card className="mb-4">
          <div className="mb-3 flex flex-wrap items-center gap-2">
            <Button
              variant={addMode === "form" ? "secondary" : "ghost"}
              size="sm"
              onClick={() => setAddMode("form")}
            >
              Form
            </Button>
            <Button
              variant={addMode === "json" ? "secondary" : "ghost"}
              size="sm"
              onClick={() => setAddMode("json")}
            >
              Paste JSON
            </Button>
            <div className="flex-1" />
            <label className="text-xs text-description" htmlFor="mcp-scope">
              Save to
            </label>
            <select
              id="mcp-scope"
              className="max-w-full rounded-md border border-solid border-command-border bg-vsc-input-background px-2 py-1 text-sm text-foreground"
              value={addScope}
              onChange={(e) => setAddScope(e.target.value as Scope)}
            >
              <option value="global">Global (~/.continue/mcpServers)</option>
              <option value="workspace">
                Workspace (.continue/mcpServers)
              </option>
            </select>
          </div>
          {addMode === "form" ? (
            <ServerFormFields form={addForm} setForm={setAddForm} />
          ) : (
            <div className="space-y-3">
              <div>
                <label className={labelClassName} htmlFor="mcp-json-name">
                  Name (only for a single-server object without one)
                </label>
                <input
                  id="mcp-json-name"
                  className={inputClassName}
                  value={addForm.name}
                  placeholder="echo"
                  onChange={(e) =>
                    setAddForm({ ...addForm, name: e.target.value })
                  }
                />
              </div>
              <div>
                <label className={labelClassName} htmlFor="mcp-json">
                  JSON (single server, or {"{"}"mcpServers": {"{"}...{"}"}
                  {"}"})
                </label>
                <textarea
                  id="mcp-json"
                  className={`${inputClassName} font-mono`}
                  rows={8}
                  value={addJson}
                  placeholder={
                    '{\n  "mcpServers": {\n    "echo": {\n      "command": "node",\n      "args": ["/path/to/echo.mjs"]\n    }\n  }\n}'
                  }
                  onChange={(e) => setAddJson(e.target.value)}
                />
              </div>
            </div>
          )}
          {addScope === "workspace" ? (
            <p className="mt-3 text-xs text-description">
              Workspace servers are trust-gated: after adding, review the
              definition below and choose Trust before it will start.
            </p>
          ) : (
            <Alert type="warning" size="sm">
              Global servers start immediately without a workspace trust prompt.
              Only add commands and URLs you trust.
            </Alert>
          )}
          <div className="mt-3 flex gap-2">
            <Button
              size="sm"
              disabled={busy !== undefined || servers === undefined}
              onClick={onAdd}
            >
              {addScope === "workspace" ? "Add" : "Add & start globally"}
            </Button>
            <Button
              variant="ghost"
              size="sm"
              disabled={busy !== undefined}
              onClick={() => {
                setShowAdd(false);
                setAddScope("workspace");
                setAddForm(EMPTY_FORM);
                setAddJson("");
                setError(undefined);
              }}
            >
              Cancel
            </Button>
          </div>
        </Card>
      )}

      {servers === undefined ? (
        !listFailed && (
          <Card>
            <EmptyState message="Loading MCP servers..." />
          </Card>
        )
      ) : servers.length === 0 ? (
        <Card>
          <EmptyState message="No MCP servers configured. Add one above, or define servers in ~/.continue/mcpServers, workspace .continue/mcpServers, .mcp.json or .cursor/mcp.json." />
        </Card>
      ) : (
        <div className="space-y-3">
          {servers.map((server) => {
            const draft = isIncompleteMcpServer(server);
            const canRun =
              !draft &&
              server.trust !== "untrusted" &&
              server.status !== "untrusted";
            const definition = JSON.stringify([
              server.id,
              server.sourceFile,
              server.fingerprint,
            ]);
            const isExpanded =
              expanded[server.id] ??
              (draft || !canRun || server.status === "error");
            const isEditing = editingId === definition;
            const status = draft ? "Incomplete" : STATUS_LABELS[server.status];
            return (
              <Card key={server.id}>
                <div className="flex flex-wrap items-center gap-3">
                  <ToolTip content={status}>
                    <div
                      className={`h-2 w-2 flex-shrink-0 rounded-full ${STATUS_COLORS[server.status]}`}
                    />
                  </ToolTip>
                  <div className="min-w-0 flex-auto break-words">
                    <div className="flex flex-wrap items-center gap-2">
                      <h3 className="my-0 text-sm font-medium">
                        {server.name}
                      </h3>
                      <Badge>
                        <span role="status">
                          {busy === server.id ? "Updating..." : status}
                        </span>
                      </Badge>
                      <Badge>{ORIGIN_LABELS[server.origin]}</Badge>
                      {server.trust === "trusted" && (
                        <Badge>
                          <ShieldCheckIcon className="mr-0.5 inline h-3 w-3" />
                          Trusted workspace server
                        </Badge>
                      )}
                      {!draft && server.trust === "untrusted" && (
                        <Badge>
                          <ShieldExclamationIcon className="mr-0.5 inline h-3 w-3" />
                          Untrusted workspace server
                        </Badge>
                      )}
                      <Badge>
                        {server.tools.length} tool
                        {server.tools.length === 1 ? "" : "s"}
                        {server.status === "connected" && server.enabled
                          ? " active"
                          : ""}
                      </Badge>
                    </div>
                    <p className="my-0 whitespace-pre-wrap break-all text-xs text-description">
                      {server.command
                        ? [server.command, ...(server.args ?? [])].join(" ")
                        : server.url}
                      {server.sourceFile ? `\n${server.sourceFile}` : ""}
                    </p>
                  </div>
                  {!draft && !isEditing && server.trust === "untrusted" && (
                    <Button
                      size="sm"
                      data-testid={`mcp-trust-${server.name}`}
                      aria-label={`Trust and start ${server.name}`}
                      title="Review the definition by expanding, then trust to start this workspace server"
                      disabled={busy !== undefined}
                      onClick={() => void onSetTrust(server, true)}
                    >
                      <ShieldCheckIcon className="mr-1 inline h-3 w-3" />
                      Trust & start
                    </Button>
                  )}
                  {server.trust === "trusted" && (
                    <Button
                      variant="ghost"
                      size="sm"
                      data-testid={`mcp-revoke-trust-${server.name}`}
                      aria-label={`Revoke trust for ${server.name}`}
                      disabled={busy !== undefined}
                      onClick={() => void onSetTrust(server, false)}
                    >
                      Revoke trust
                    </Button>
                  )}
                  {canRun && (
                    <Button
                      size="sm"
                      variant="secondary"
                      disabled={busy !== undefined}
                      aria-label={`${server.enabled ? "Disable" : "Enable and start"} ${server.name}`}
                      onClick={() => void onToggleEnabled(server)}
                    >
                      {server.enabled ? "Disable" : "Enable & start"}
                    </Button>
                  )}
                  <Button
                    variant="ghost"
                    size="sm"
                    disabled={busy === server.id}
                    aria-expanded={isExpanded}
                    aria-label={`${isExpanded ? "Collapse" : "Expand"} ${server.name} details`}
                    title={`${isExpanded ? "Collapse" : "Expand"} details`}
                    onClick={() =>
                      setExpanded({
                        ...expanded,
                        [server.id]: !isExpanded,
                      })
                    }
                  >
                    <ChevronDownIcon
                      aria-hidden="true"
                      className={`h-4 w-4 transition-transform ${isExpanded ? "rotate-180" : ""}`}
                    />
                  </Button>
                </div>

                {server.errors.length > 0 && (
                  <div className="mt-2 space-y-2">
                    {server.errors.map((message, index) => (
                      <Alert
                        key={index}
                        type={!canRun ? "warning" : "error"}
                        size="sm"
                      >
                        <span className="whitespace-pre-wrap text-xs">
                          {message}
                        </span>
                      </Alert>
                    ))}
                  </div>
                )}

                {server.infos.length > 0 && (
                  <div className="mt-2 space-y-2">
                    {server.infos.map((message, index) => (
                      <Alert key={index} type="info" size="sm">
                        <span className="whitespace-pre-wrap text-xs">
                          {message}
                        </span>
                      </Alert>
                    ))}
                  </div>
                )}

                {isExpanded && (
                  <div className="mt-3 space-y-3">
                    <div className="flex flex-wrap gap-2">
                      {canRun && server.enabled && !isEditing && (
                        <Button
                          variant="secondary"
                          size="sm"
                          disabled={
                            busy !== undefined || server.status === "connecting"
                          }
                          onClick={() => void onRestart(server)}
                        >
                          <ArrowPathIcon className="mr-1 inline h-3 w-3" />
                          {server.status === "error" ? "Retry" : "Restart"}
                        </Button>
                      )}
                      {server.editable && !isEditing && (
                        <Button
                          variant="ghost"
                          size="sm"
                          onClick={() => {
                            setConfirmRemoveId(undefined);
                            setEditForm(formFromServer(server));
                            setEditingId(definition);
                          }}
                        >
                          Edit
                        </Button>
                      )}
                      {(() => {
                        const oauth = mcpOAuthAction(server);
                        if (!oauth) {
                          return null;
                        }
                        return (
                          <Button
                            variant="ghost"
                            size="sm"
                            disabled={
                              busy !== undefined || oauth === "authenticating"
                            }
                            onClick={() =>
                              void onOAuth(
                                server,
                                oauth === "remove-authentication",
                              )
                            }
                          >
                            {oauth === "authenticate"
                              ? "Authenticate"
                              : oauth === "authenticating"
                                ? "Authenticating..."
                                : "Remove authentication"}
                          </Button>
                        );
                      })()}
                      {server.editable &&
                        !isEditing &&
                        (confirmRemoveId === definition ? (
                          <>
                            <Button
                              variant="secondary"
                              size="sm"
                              disabled={busy !== undefined}
                              onClick={() => void onRemove(server)}
                            >
                              Confirm remove
                            </Button>
                            <Button
                              variant="ghost"
                              size="sm"
                              onClick={() => setConfirmRemoveId(undefined)}
                            >
                              Keep
                            </Button>
                          </>
                        ) : (
                          <Button
                            variant="ghost"
                            size="sm"
                            onClick={() => setConfirmRemoveId(definition)}
                          >
                            <TrashIcon className="mr-1 inline h-3 w-3" />
                            Remove
                          </Button>
                        ))}
                    </div>

                    {!server.editable && (
                      <p className="text-xs text-description">
                        Defined in {server.sourceFile ?? "config"} — edit that
                        file to change it; it cannot be rewritten from here.
                      </p>
                    )}
                    {sessionRecoverySummaryText(server) && (
                      <p
                        className="text-xs text-description"
                        data-testid={`mcp-session-recovery-${server.name}`}
                      >
                        {sessionRecoverySummaryText(server)}
                      </p>
                    )}
                    {server.trustDiff && server.trustDiff.length > 0 && (
                      <Alert type="warning" size="sm">
                        <span className="text-xs">
                          This definition changed since you trusted it. Review
                          before re-trusting:
                        </span>
                        <ul className="my-1 list-none pl-0">
                          {server.trustDiff.map((line) => (
                            <li
                              key={line}
                              className="whitespace-pre-wrap font-mono text-xs"
                            >
                              {line}
                            </li>
                          ))}
                        </ul>
                      </Alert>
                    )}
                    {!draft && server.trust !== "not-required" && (
                      <p className="text-xs text-description">
                        Workspace trust is pinned to the security-relevant
                        definition (command, args, cwd, URL, env names,
                        transport, headers, apiKey)
                        {server.fingerprint
                          ? ` — fingerprint ${server.fingerprint.slice(0, 19)}…`
                          : ""}
                        . Changing those asks for trust again before it starts;
                        comments, renames, and secret-value rotation do not.
                      </p>
                    )}

                    {isEditing && (
                      <div>
                        <ServerFormFields
                          form={editForm}
                          setForm={setEditForm}
                        />
                        <p className="mt-2 text-xs text-description">
                          Renaming keeps workspace trust only if the definition
                          is otherwise unchanged; tool approvals move to the new
                          name for tools known while connected.
                        </p>
                        <div className="mt-3 flex gap-2">
                          <Button
                            size="sm"
                            disabled={busy !== undefined}
                            onClick={() => void onSaveEdit(server)}
                          >
                            {server.trust === "not-required" &&
                            server.status !== "disabled"
                              ? "Save & restart"
                              : "Save"}
                          </Button>
                          <Button
                            variant="ghost"
                            size="sm"
                            onClick={() => {
                              setEditingId(undefined);
                              setError(undefined);
                            }}
                          >
                            Cancel
                          </Button>
                        </div>
                      </div>
                    )}

                    <div>
                      <h4 className="my-0 mb-1 text-xs font-semibold text-description">
                        Tools
                      </h4>
                      {server.tools.length === 0 ? (
                        <p className="text-xs italic text-description">
                          {server.status === "connected"
                            ? "This server exposes no tools."
                            : "Tools appear here once the server is connected."}
                        </p>
                      ) : (
                        <div className="space-y-2">
                          {toolGroupSettings[server.name] === "exclude" && (
                            <div className="flex flex-wrap items-center gap-2 text-xs text-description">
                              Tools from this server are turned off.
                              <Button
                                variant="ghost"
                                size="sm"
                                onClick={() =>
                                  dispatch(toggleToolGroupSetting(server.name))
                                }
                              >
                                Turn on
                              </Button>
                            </div>
                          )}
                          <div className="divide-x-0 divide-y divide-solid divide-border overflow-hidden rounded-default border border-solid border-border bg-input">
                            {server.tools.map((tool) => {
                              const pinning = mcpToolPinningState(
                                server.id,
                                server.name,
                                tool,
                                toolSettings,
                                approvedToolDefinitions,
                              );
                              const configTool = availableTools.find(
                                (candidate) =>
                                  candidate.function.name ===
                                  pinning.functionName,
                              );
                              return configTool ? (
                                <ToolPolicyItem
                                  key={tool.name}
                                  tool={configTool}
                                  duplicatesDetected={
                                    duplicateDetection[pinning.functionName]
                                  }
                                  isGroupEnabled={
                                    toolGroupSettings[server.name] !== "exclude"
                                  }
                                />
                              ) : (
                                <div
                                  key={tool.name}
                                  className="flex flex-wrap items-center gap-2 px-3 py-2.5 text-xs"
                                >
                                  <code>{tool.name}</code>
                                  <Badge>{pinning.label}</Badge>
                                  {tool.description && (
                                    <span className="text-description">
                                      {tool.description}
                                    </span>
                                  )}
                                </div>
                              );
                            })}
                          </div>
                          <p className="text-xs text-description">
                            Auto-approved tools are pinned to their current
                            description and schema; if the server changes
                            either, the tool asks first again.
                          </p>
                        </div>
                      )}
                    </div>

                    {(server.prompts.length > 0 ||
                      server.resources.length > 0) && (
                      <p className="text-xs text-description">
                        {server.prompts.length} prompt
                        {server.prompts.length === 1 ? "" : "s"},{" "}
                        {server.resources.length} resource
                        {server.resources.length === 1 ? "" : "s"}
                      </p>
                    )}
                  </div>
                )}
              </Card>
            );
          })}
        </div>
      )}
    </>
  );
}
