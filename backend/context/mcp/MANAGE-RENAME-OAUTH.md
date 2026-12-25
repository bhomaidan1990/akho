# MCP manage / rename / OAuth (Phase 3 slice 3B) — mini-design

Base: `devel` `b8babc1d4` (desktop-only, PR-B MCP manager, Phase 1.4
`mcp-fp-v1` fingerprint + golden fixtures). This slice closes the PR-B/1.4
gaps: YAML servers read-only in the manager, no rename, OAuth only in the
Tools tab, header/apiKey changes not re-consenting, tool pinning not
re-keyed on rename.

## Fingerprint v2 (headers / apiKey)

`mcp-fp-v1` covered command/args/cwd/url/env-key-names/transport only, so
adding an `Authorization` header or an `apiKey` to a trusted workspace
server silently kept trust. Per ADR-05, secret _values_ must never enter
the fingerprint or the trust store, so `mcp-fp-v2` adds exactly:

- `apiKey`: `null`, `"present"` (plaintext), or `"secret-ref:NAME"` when
  the value is/contains a `${{ secrets.NAME }}` / `${NAME}` reference.
- `headers`: sorted `name=value` strings, name lower-cased (HTTP names
  are case-insensitive). Sensitive headers (auth/key/token/secret/
  password/credential/cookie) collapse to the auth scheme plus
  `present`/`secret-ref:NAME` (e.g. `authorization=Bearer present`);
  non-sensitive header values are verbatim. Secret references anywhere
  become `secret-ref:NAME`.

Consequences, deliberately: adding/removing a header, changing a
non-sensitive header value, switching which secret a header/apiKey
points at, or adding/removing an apiKey all change the fingerprint and
force re-consent with a field-level diff. Rotating a plaintext secret
value (like env-value rotation in v1) does not — that is the ADR-05
trade-off, unchanged. Env secret-ref identity is likewise still not
covered (env key names only); noted as a residual gap.

Migration: v1 trust entries are recognized (integrity-checked against
the retained v1 canonicalization) but no longer trusted — the server is
untrusted-by-change, the diff leads with
`fingerprint: mcp-fp-v1 -> mcp-fp-v2 …` plus current headers/apiKey, and
re-trusting writes a v2 entry. One deliberate re-consent per workspace
server; no silent carry-over, because v1 never saw headers/apiKey.
Golden fixtures: v1 fixtures retained and verified through the legacy
path; new v2 fixtures pin the extended canonical form.

## Rename

Rename is an edit of the definition's name in its source file, through
the same manager update path (JSON record key, single-server JSON file
rename to `<slug>.json`, YAML `name:` field). Rules:

- New name must not collide with another known server or an entry in
  the same file; single-file rename refuses to overwrite an existing
  file. The loaded name of a single-file server is its filename slug,
  which is reported back as the actual new name.
- Trust: the trust-store entry is re-keyed to `(newId, newSourceFile)`
  only as an identity move. Trust itself carries over **only if the
  fingerprint is unchanged**; if the same edit also changed a
  security field, the re-keyed snapshot produces the usual
  untrusted + diff re-consent state under the new name. Nothing is
  trusted under the new name that was not trusted, byte-identical,
  under the old.
- Disabled state is re-keyed. OAuth tokens are keyed by server URL
  (`MCPOauth.ts`), so a pure rename keeps them; a URL change in the
  same edit does not transfer tokens to the new URL.
- Tool pinning: tool function names derive from the server name, so
  the GUI re-keys `toolSettings` + `approvedToolDefinitions` +
  `toolGroupSettings` for the tools known at rename time, refusing to
  overwrite an existing key (collision = keep both, warn). If the
  server was not connected, its tools are unknown and approvals are
  not guessed by prefix — they fail safe to ask-first under the new
  name, and the GUI says so.

## YAML servers editable

`.yaml`/`.yml` definitions are edited via the `yaml` Document API
(already a core dependency), preserving comments, unknown fields,
other `mcpServers` entries, and unrelated config. Inline entries only:
`uses:` hub blocks are refused with an explicit message (edit the
block/override by hand). HTTP entries map headers to
`requestOptions.headers` (other request options preserved) and keep
`apiKey` as its own field; JSON entries have no apiKey field in the
schema, so a manager-set apiKey is stored as an `Authorization: Bearer`
header there (refusing to clobber an existing Authorization header).
Masked env/header/apiKey placeholders round-trip to on-disk values for
both formats. Removal works for YAML entries too, and removal now
also revokes the trust entry and clears disabled state so re-adding a
same-named server cannot resurrect old trust.

## OAuth consistency

One pure helper (`mcpOAuthAction`) decides Authenticate /
Authenticating / Remove-authentication from
`isProtectedResource` + status + URL presence; both the MCP manager
and the Tools tab use it, so the two surfaces cannot drift. The
manager never offers OAuth for an untrusted workspace server (trust
first; it is not running). Core auth handlers fail with a clear error
instead of crashing when the connection does not exist.

## Out of scope / residual

- Env secret-ref identity, requestOptions proxy/verifySsl/caBundle,
  and TLS identity are still outside the fingerprint.
- `uses:` YAML blocks and per-project `projects` JSON remain
  hand-edited.
- No full build/E2E in this slice (light targeted tests only);
  GUI click-through still needs the ai-pc gate before merge.
