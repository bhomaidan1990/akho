import { useContext, useEffect, useState } from "react";
import { Input } from "../../../components";
import { Button, Card } from "../../../components/ui";
import { IdeMessengerContext } from "../../../context/IdeMessenger";

/**
 * Settings GUI for custom OpenAI-compatible providers: add, edit, and
 * remove (Phase 3 slice 3A).
 *
 * Design adapted from aaif-goose/goose (Apache-2.0), specifically the
 * custom provider configuration form idea in
 * `ui/desktop/src/components/settings/providers/` (CustomProviderForm).
 * Clean-room reimplementation in Continue's component style; no goose
 * code or branding.
 *
 * The token field is write-only: existing providers are listed with
 * `hasKey` only (never a value or secret reference), editing with a
 * blank token keeps the current key, entering one rotates it, and
 * "Remove stored key" / removing the provider deletes it from the
 * system keychain via desktop main. Desktop main strips tokens into
 * the SecretStore (safeStorage, no plaintext fallback; session-only
 * with a warning when no keychain is available) and app settings only
 * gets a `${{ secrets.NAME }}` reference. A legacy plaintext key is
 * flagged here and migrated explicitly in desktop Settings, never
 * automatically.
 */

type Status =
  | { kind: "idle" }
  | { kind: "testing" }
  | { kind: "saving" }
  | { kind: "success"; message: string }
  | { kind: "error"; message: string };

interface CustomProviderInfo {
  name: string;
  model: string;
  apiBase: string;
  contextLength?: number;
  hasKey: boolean;
  plaintextKey?: boolean;
}

const ERROR_LABELS: Record<string, string> = {
  auth: "Authentication failed",
  not_found: "Endpoint not found",
  timeout: "Timed out",
  network: "Network error",
  http: "Provider error",
  invalid_url: "Invalid URL",
  invalid_response: "Unexpected response",
};

export function CustomProviderSection() {
  const ideMessenger = useContext(IdeMessengerContext);
  const [name, setName] = useState("");
  const [apiBase, setApiBase] = useState("http://localhost:11434/v1");
  const [apiKey, setApiKey] = useState("");
  const [showApiKey, setShowApiKey] = useState(false);
  const [models, setModels] = useState<string[]>([]);
  const [model, setModel] = useState("");
  const [contextLength, setContextLength] = useState("");
  const [status, setStatus] = useState<Status>({ kind: "idle" });
  const [providers, setProviders] = useState<CustomProviderInfo[]>([]);
  const [editing, setEditing] = useState<CustomProviderInfo | null>(null);
  const [clearKey, setClearKey] = useState(false);
  const [confirmRemove, setConfirmRemove] = useState<string | null>(null);

  const busy = status.kind === "testing" || status.kind === "saving";
  const canTest = apiBase.trim().length > 0 && !busy;
  const canSave = canTest && model.trim().length > 0;

  async function refreshProviders() {
    const response = await ideMessenger.request(
      "config/listCustomProviderModels",
      undefined,
    );
    if (response.status === "success" && response.content) {
      setProviders(response.content);
    }
  }

  useEffect(() => {
    void refreshProviders();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  function resetForm() {
    setEditing(null);
    setClearKey(false);
    setConfirmRemove(null);
    setName("");
    setApiBase("http://localhost:11434/v1");
    setApiKey("");
    setShowApiKey(false);
    setModels([]);
    setModel("");
    setContextLength("");
  }

  function startEdit(provider: CustomProviderInfo) {
    setEditing(provider);
    setClearKey(false);
    setConfirmRemove(null);
    setName(provider.name);
    setApiBase(provider.apiBase);
    setApiKey("");
    setShowApiKey(false);
    setModels([]);
    setModel(provider.model);
    setContextLength(
      provider.contextLength ? String(provider.contextLength) : "",
    );
    setStatus({ kind: "idle" });
  }

  async function handleTestConnection() {
    setStatus({ kind: "testing" });
    const response = await ideMessenger.request("config/testCustomProvider", {
      apiBase: apiBase.trim(),
      apiKey: apiKey || undefined,
    });
    if (response.status === "error" || !response.content) {
      setStatus({
        kind: "error",
        message: "Test connection failed unexpectedly. See core logs.",
      });
      return;
    }
    const result = response.content;
    if (!result.ok) {
      const label = ERROR_LABELS[result.error?.kind ?? ""] ?? "Error";
      setStatus({
        kind: "error",
        message: `${label}: ${result.error?.message ?? "Unknown error"}`,
      });
      return;
    }
    setModels(result.models);
    if (result.models.length > 0 && !result.models.includes(model)) {
      setModel(result.models[0]);
    }
    setStatus({
      kind: "success",
      message:
        result.models.length > 0
          ? `Connected. Found ${result.models.length} model(s) — pick one below.`
          : "Connected, but the provider returned no models. Enter a model id manually.",
    });
  }

  async function handleSave() {
    setStatus({ kind: "saving" });
    const parsedContextLength = Number.parseInt(contextLength, 10);
    const context =
      Number.isFinite(parsedContextLength) && parsedContextLength > 0
        ? parsedContextLength
        : undefined;
    if (editing) {
      const response = await ideMessenger.request(
        "config/updateCustomProviderModel",
        {
          original: {
            name: editing.name,
            model: editing.model,
            apiBase: editing.apiBase,
          },
          name: name.trim() || model.trim(),
          apiBase: apiBase.trim(),
          apiKey: apiKey || undefined,
          model: model.trim(),
          // Blank field on edit clears a previously set context length.
          contextLength: context ?? null,
          clearKey: clearKey || undefined,
        },
      );
      if (response.status === "error" || !response.content) {
        setStatus({
          kind: "error",
          message: "Updating the provider failed unexpectedly. See core logs.",
        });
        return;
      }
      const result = response.content;
      if (!result.updated) {
        setStatus({
          kind: "error",
          message: result.error ?? "Provider was not updated.",
        });
        return;
      }
      setStatus({
        kind: "success",
        message:
          `Updated "${result.name}".` +
          (clearKey
            ? " Stored key removed from the keychain."
            : result.hasKey
              ? " Key stored in the system keychain (session-only if no keychain is available); config holds only a secret reference."
              : " No key stored."),
      });
    } else {
      const response = await ideMessenger.request(
        "config/addCustomProviderModel",
        {
          name: name.trim() || model.trim(),
          apiBase: apiBase.trim(),
          apiKey: apiKey || undefined,
          model: model.trim(),
          contextLength: context,
        },
      );
      if (response.status === "error" || !response.content) {
        setStatus({
          kind: "error",
          message: "Adding the model failed unexpectedly. See core logs.",
        });
        return;
      }
      const result = response.content;
      if (!result.added) {
        setStatus({
          kind: "error",
          message: result.error ?? "Model was not added.",
        });
        return;
      }
      setStatus({
        kind: "success",
        message:
          `Added "${result.name}" to app settings.` +
          (result.hasKey
            ? " Token stored in the system keychain (session-only if no keychain is available); config holds only a secret reference."
            : " No token was stored."),
      });
    }
    // Never keep the plaintext token around after it has been stored.
    resetForm();
    await refreshProviders();
  }

  async function handleRemove(provider: CustomProviderInfo) {
    const response = await ideMessenger.request(
      "config/removeCustomProviderModel",
      {
        name: provider.name,
        model: provider.model,
        apiBase: provider.apiBase,
      },
    );
    setConfirmRemove(null);
    if (response.status === "error" || !response.content) {
      setStatus({
        kind: "error",
        message: "Removing the provider failed unexpectedly. See core logs.",
      });
      return;
    }
    const result = response.content;
    if (!result.removed) {
      setStatus({
        kind: "error",
        message: result.error ?? "Provider was not removed.",
      });
      return;
    }
    if (editing?.name === provider.name) {
      resetForm();
    }
    setStatus({
      kind: "success",
      message: `Removed "${result.name}" from config; its stored key was deleted from the keychain.`,
    });
    await refreshProviders();
  }

  return (
    <Card>
      <div className="flex flex-col gap-3">
        <div>
          <h3 className="m-0 text-sm font-semibold">
            Custom OpenAI-compatible provider
          </h3>
          <p className="m-0 mt-1 text-xs text-description-muted">
            Point Continue at any OpenAI-compatible endpoint (local server,
            gateway, hosted API). The token is stored in your system keychain —
            app settings only gets a secret reference, never the plaintext
            token. Without a keychain it is kept for this session only.
          </p>
        </div>

        {providers.length > 0 && (
          <div className="flex flex-col gap-2">
            {providers.map((provider) => (
              <div
                key={`${provider.name}\n${provider.model}\n${provider.apiBase}`}
                className="flex items-center gap-2 text-xs"
              >
                <span className="font-medium">{provider.name}</span>
                <span className="text-description-muted">
                  {provider.model} · {provider.apiBase}
                </span>
                <span className="text-description-muted">
                  {provider.plaintextKey
                    ? "Plaintext key in config — migrate it in desktop Settings"
                    : provider.hasKey
                      ? "Key stored"
                      : "No key"}
                </span>
                <Button
                  type="button"
                  variant="outline"
                  disabled={busy}
                  onClick={() => startEdit(provider)}
                >
                  Edit
                </Button>
                {confirmRemove === provider.name ? (
                  <>
                    <Button
                      type="button"
                      variant="outline"
                      disabled={busy}
                      onClick={() => void handleRemove(provider)}
                    >
                      Confirm remove
                    </Button>
                    <Button
                      type="button"
                      variant="outline"
                      onClick={() => setConfirmRemove(null)}
                    >
                      Cancel
                    </Button>
                  </>
                ) : (
                  <Button
                    type="button"
                    variant="outline"
                    disabled={busy}
                    onClick={() => setConfirmRemove(provider.name)}
                  >
                    Remove
                  </Button>
                )}
              </div>
            ))}
          </div>
        )}

        {editing && (
          <p className="m-0 text-xs" role="status">
            Editing "{editing.name}". Leave the token blank to keep the current
            key, or enter a new one to rotate it.
          </p>
        )}

        <label className="block text-xs font-medium">
          Display name
          <Input
            className="mt-1 w-full"
            placeholder="My provider"
            value={name}
            onChange={(e) => setName(e.target.value)}
          />
        </label>

        <label className="block text-xs font-medium">
          API base URL
          <Input
            className="mt-1 w-full"
            placeholder="http://localhost:11434/v1"
            value={apiBase}
            onChange={(e) => setApiBase(e.target.value)}
          />
        </label>

        <label className="block text-xs font-medium">
          API token (optional for local servers)
          <div className="mt-1 flex items-center gap-2">
            <Input
              className="w-full"
              type={showApiKey ? "text" : "password"}
              autoComplete="off"
              placeholder={
                editing?.hasKey ? "Leave blank to keep current key" : "••••••••"
              }
              value={apiKey}
              disabled={clearKey}
              onChange={(e) => setApiKey(e.target.value)}
            />
            <Button
              type="button"
              variant="outline"
              onClick={() => setShowApiKey(!showApiKey)}
            >
              {showApiKey ? "Hide" : "Show"}
            </Button>
          </div>
          {apiKey && (
            <span className="mt-1 block text-xs text-description-muted">
              Will be stored in the system keychain, referenced from app
              settings as a secret.
            </span>
          )}
        </label>

        {editing?.hasKey && (
          <label className="flex items-center gap-2 text-xs font-medium">
            <input
              type="checkbox"
              checked={clearKey}
              onChange={(e) => {
                setClearKey(e.target.checked);
                if (e.target.checked) setApiKey("");
              }}
            />
            Remove stored key
          </label>
        )}

        <div className="flex items-center gap-2">
          <Button
            type="button"
            variant="secondary"
            disabled={!canTest}
            onClick={() => void handleTestConnection()}
          >
            {status.kind === "testing" ? "Testing…" : "Test connection"}
          </Button>
          <span className="text-xs text-description-muted">
            Fetches the model list from /v1/models
          </span>
        </div>

        {models.length > 0 ? (
          <label className="block text-xs font-medium">
            Model
            <select
              className="mt-1 w-full rounded bg-input px-2 py-1.5 text-sm text-foreground"
              value={model}
              onChange={(e) => setModel(e.target.value)}
            >
              {models.map((id) => (
                <option key={id} value={id}>
                  {id}
                </option>
              ))}
            </select>
          </label>
        ) : (
          <label className="block text-xs font-medium">
            Model id
            <Input
              className="mt-1 w-full"
              placeholder="Run Test connection, or type a model id"
              value={model}
              onChange={(e) => setModel(e.target.value)}
            />
          </label>
        )}

        <label className="block text-xs font-medium">
          Context length (optional)
          <Input
            className="mt-1 w-full"
            type="number"
            min={1}
            placeholder="e.g. 32768"
            value={contextLength}
            onChange={(e) => setContextLength(e.target.value)}
          />
        </label>

        {status.kind === "error" && (
          <p className="m-0 text-xs text-error" role="alert">
            {status.message}
          </p>
        )}
        {status.kind === "success" && (
          <p className="m-0 text-xs" role="status">
            {status.message}
          </p>
        )}

        <div className="flex items-center gap-2">
          <Button
            type="button"
            disabled={!canSave}
            onClick={() => void handleSave()}
          >
            {status.kind === "saving"
              ? "Saving…"
              : editing
                ? "Save changes"
                : "Add model to config"}
          </Button>
          {editing && (
            <Button
              type="button"
              variant="outline"
              onClick={() => {
                resetForm();
                setStatus({ kind: "idle" });
              }}
            >
              Cancel edit
            </Button>
          )}
        </div>
      </div>
    </Card>
  );
}
