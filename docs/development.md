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
```

Build and run from your local checkouts instead of the pinned commits:

```bash
cd akho
cp .env.example .env   # once, then edit
docker compose -f compose.yaml -f compose.dev.yaml up -d --build
```

Each component is developed, tested, and reviewed in its own repo on its
own `devel` branch. This repo never carries component changes.

## Bumping a pin

1. Land the change in the component repo and wait for its CI to pass at
   the exact commit you want to pin.
2. Open a pull request here updating that component's `ref` in
   `components.yaml` and, for backend, frontend, and editor, the build
   context and image tag in `compose.yaml` in the same commit.
3. The smoke workflow builds the new combination and checks health. Merge
   only when it passes.
4. Rollback is reverting the bump pull request.

For plugins, pin the release tag and its commit together. For the Chrome
extension, the pin records the version that matches this stack; users
install it separately, so note user-visible extension changes in the
bump pull request.
