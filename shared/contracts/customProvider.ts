export type CustomProviderErrorKind =
  | "auth"
  | "not_found"
  | "timeout"
  | "network"
  | "http"
  | "invalid_url"
  | "invalid_response";

export interface CustomProviderError {
  kind: CustomProviderErrorKind;
  message: string;
  status?: number;
}

export interface CustomProviderTestResult {
  ok: boolean;
  /** Model ids returned by GET <apiBase>/v1/models (may be empty). */
  models: string[];
  error?: CustomProviderError;
}

export interface AddCustomProviderModelInput {
  /** Display name for the model entry in app settings. */
  name: string;
  apiBase: string;
  /**
   * Plaintext token. Desktop main strips this before the engine sees it
   * and passes secretName/secretRef instead; if a plaintext token does
   * arrive here without a reference it is refused (no .env fallback).
   */
  apiKey?: string;
  /** SecretStore name supplied by desktop main, e.g. CUSTOM_X_ABC123_API_KEY. */
  secretName?: string;
  /** `${{ secrets.NAME }}` reference written to config. */
  secretRef?: string;
  model: string;
  contextLength?: number;
}

export interface AddCustomProviderModelResult {
  added: boolean;
  /** Final (possibly de-duplicated) display name in config. */
  name: string;
  /** UI payloads carry hasKey only; main strips secretName/secretRef. */
  hasKey: boolean;
  /** Name of the secret in the SecretStore, if a token was stored. */
  secretName?: string;
  /** `${{ secrets.NAME }}` reference written to config, if any. */
  secretRef?: string;
  error?: string;
}

/** Identity of one custom-provider model entry in config. */
export interface CustomProviderIdentity {
  name: string;
  model: string;
  apiBase: string;
}

/**
 * UI-safe view of a custom provider (Phase 3 slice 3A): hasKey only.
 * Never carries an apiKey value, a secretRef, or a secret name.
 * `plaintextKey` flags a legacy literal key awaiting explicit
 * migration in Settings (ADR-06); the value is never returned.
 */
export interface CustomProviderModelInfo extends CustomProviderIdentity {
  contextLength?: number;
  hasKey: boolean;
  plaintextKey?: boolean;
}

export interface UpdateCustomProviderModelInput {
  /** Entry to edit, as returned by listCustomProviderModels. */
  original: CustomProviderIdentity;
  name: string;
  apiBase: string;
  model: string;
  /** <= 0 or null clears the field; undefined keeps the current value. */
  contextLength?: number | null;
  /**
   * Plaintext rotation token. Desktop main strips this into the
   * SecretStore and forwards secretName/secretRef instead; a plaintext
   * token arriving here without a reference is refused, config
   * untouched. Omit to keep the current key.
   */
  apiKey?: string;
  secretName?: string;
  secretRef?: string;
  /** Remove the stored key (config field dropped, secret deleted by main). */
  clearKey?: boolean;
}

export interface UpdateCustomProviderModelResult {
  updated: boolean;
  name: string;
  hasKey: boolean;
  secretName?: string;
  secretRef?: string;
  /**
   * Secret names no longer referenced anywhere in the primary config
   * after this edit (rotation away from an old name, or clearKey).
   * Desktop main deletes them from the SecretStore and strips this
   * field before the result reaches a renderer.
   */
  removedSecretNames?: string[];
  error?: string;
}

export interface RemoveCustomProviderModelResult {
  removed: boolean;
  name: string;
  hasKey: false;
  /** See UpdateCustomProviderModelResult.removedSecretNames. */
  removedSecretNames?: string[];
  error?: string;
}
