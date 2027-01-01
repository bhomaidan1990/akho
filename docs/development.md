# Development

## Sibling layout

Clone the components next to this repo:

```text
workspace/
  akho/                  this repo, branch test
  akho-backend/
  akho-frontend/
  akho-code-editor/
  akho-plugins/
  akho-chrome-extension/
  akho-inference/
```

Build and run from your local checkouts instead of the pinned commits:

```bash
cd akho
cp .env.example .env   # once, then edit
docker compose -f compose.yaml -f compose.dev.yaml up -d --build
```

Each component is developed, tested, and reviewed in its own repo on its
own `devel` branch. This repo never carries component changes. Pull
requests here intentionally target `test`, the meta-repo default branch,
while component pull requests, including akho-inference, intentionally
target `devel`.

## Bumping a pin

1. Land the change in the component repo and wait for its CI to pass at
   the exact commit you want to pin.
2. Open a pull request here updating the component's `ref` in
   `components.yaml` and, for backend, frontend, and editor, the build
   context and image tag in `compose.yaml` in the same commit. Inference
   and extension pins live only in `components.yaml`. Update the
   gateway image digest in both files when its version changes. This is the
   only authoritative component pin manifest. Pin only merged commits
   whose own CI passed; a component with no CI checks must be called out
   explicitly as a no-check component in the pull request. The plugins
   pin moves only together with a backend whose Dockerfile consumes that
   exact plugin commit and release.
3. CI verifies every remote commit (including inference), Compose context
   and image tag, the backend's plugin commit/release consumption, and
   the frontend's protocol contract hashes against the pinned backend.
   Canonical deployment is `compose.yaml` alone: no temporary compose
   override, and the dev override above is for local development only,
   never for canonical validation.
4. The GitHub smoke workflow builds the pinned stack, checks health and
   browser-facing routes, verifies the default inference-network attachment,
   and confirms the legacy Ollama forwarder stays absent. It also
   syntax-checks the authenticated inference smoke client.
5. For live inference qualification, start akho-inference with its local
   `.env`, export the three required values, then run
   `make validate-inference-auth` from this repository root. This check
   joins the private Docker network and verifies authenticated LlamaRack
   model discovery plus local-swarm-mcp initialization and tool listing.
   It is read-only: it does not generate model output or create delegated
   tasks. The hosted CI runner cannot run this check because it has neither
   access to the private network nor the deployment's local credentials.
6. Rollback is reverting the bump pull request.

For plugins, pin the release tag and its commit together. For the Chrome
extension, the pin records the version that matches this stack; users
install it separately, so note user-visible extension changes in the
bump pull request.
