# Continue Desktop

A standalone Electron editor built on the Continue core and GUI. It works with local Ollama models and your own API keys, and does not need VS Code.

![Continue Desktop with a folder open, the file explorer, the chat with the model menu listing Ollama models, and the editor](media/workbench.png)

## Using the app

- **Start:** `continue-desktop` opens a welcome screen with Open Folder, your recent folders and the models on your Ollama server. `continue-desktop <path>` opens that folder directly.
- **Folders as tabs:** every open folder is a tab in the top bar, with its own chat, file tree and editor tabs. `+` opens another folder, the logo returns to the welcome screen.
- **Models:** Ollama is the default. Every chat model on the server shows up in the model menu under the chat box, embedding-only models are left out. The status pill in the top bar shows whether the server answers.
- **Model servers** (`Ctrl+,`, or click the status pill): the Ollama address with a Test button, and optional cloud providers (OpenAI, Anthropic, Gemini, OpenRouter, Mistral, DeepSeek, Groq or any OpenAI-compatible endpoint).
- **Command palette** (`Ctrl+Shift+P`): open or switch folders, new chat, history, panels and settings.

![Welcome screen with Open Folder, recent folders and the models on the Ollama server](media/welcome.png)

| Shortcut       | Action               |
| -------------- | -------------------- |
| `Ctrl+O`       | Open folder          |
| `Ctrl+Shift+P` | Command palette      |
| `Ctrl+,`       | Model servers        |
| `Ctrl+L`       | New chat             |
| `Ctrl+H`       | Chat history         |
| `Ctrl+B`       | Toggle file explorer |
| `Ctrl+S`       | Save the open file   |

### Cloud providers and keys

![Model servers dialog with the Ollama address and the optional cloud providers](media/settings.png)

Cloud providers are off until you connect one. The app keeps the API key encrypted with the system keychain (Electron `safeStorage`) in its secret store, never in plain text settings, and passes it to the engine as an environment variable. An engine only gets the keys that `config.yaml` or the config files of its folder reference. The generated `config.yaml` only references it as `${{ secrets.DESKTOP_<id>_API_KEY }}`, so no key is written in plain text. When you change a provider to another server address, enter its key again: the stored key is not sent to a new address.

**Edit as YAML** shows keys that stand in `config.yaml` as `<hidden key N, ...>`. Leave the placeholder to keep the key. A key you type there moves to the system keychain when you save, and the file gets a reference. Without a keychain, the save is refused.

The engine, and the terminal commands it runs, get a fixed list of environment variables (paths, locale, proxies, common toolchains) plus the variables that your config references. The app log reports how many variables were left out, once per run. Set `CONTINUE_DEBUG_ENGINE_ENV=1` to list their names. To pass more, list them in `CONTINUE_ENGINE_ENV`, for example `CONTINUE_ENGINE_ENV=AWS_ACCESS_KEY_ID,AWS_SECRET_ACCESS_KEY`. After you add a reference to a stored key in a config file by hand, reopen the folder. Terminal commands do not get the referenced variables or stored keys; list a name in `CONTINUE_ENGINE_ENV` if a command needs it.

The app manages `~/.continue/config.yaml` only when it created it: the file then starts with `name: Continue Desktop` and is rewritten when you change model servers. Documentation sources added in Settings are kept, and model entries that no model server generates, such as cloud models added by hand with a secret reference like `${{ secrets.GEMINI_API_KEY }}`, are preserved across rewrites instead of being silently dropped. Removing a model server still removes the models it generated. If you keep your own `config.yaml`, the app leaves it alone, and the dialog offers to open it instead of adding providers.

## Architecture

- **Main process** (`src/main/main.ts`): owns the window, the open folders, the settings (`settings.json` in the app's user data folder) and the managed `config.yaml`, and routes messages.
- **Engine** (`out/engine.cjs`): the Continue core bundled with esbuild, one process per open folder. Main spawns it with `ELECTRON_RUN_AS_NODE=1`. They exchange JSON lines terminated by `\r\n` over stdio. The engine answers the GUI's IDE requests (`ReverseMessageIde`) and handles `applyToFile`, `acceptDiff` and `rejectDiff`.
- **Workbench** (`frontend/editor`): the main window with the folder tabs, the welcome screen, the explorer, the Monaco editor, the diff review bar, the model servers dialog and the command palette. File icons come from `icons.ts`. Preload: `workbench-preload.cjs`.
- **Chat GUI** (`frontend/chat/dist`, copied to `out/gui`): one `WebContentsView` per open folder, placed over the workbench's chat slot. Only the active folder's view is visible, and it is hidden while a dialog is open. Preload: `preload.cjs`. The dark theme CSS from `src/main/theme.ts` is injected on load.

All views use `contextIsolation` and the Chromium sandbox. The preloads only use `electron` APIs.

## Interactive terminal

The agent has a separate interactive_terminal tool for live PTY sessions. It is intended for interactive CLIs and REPLs that need one persistent shell process. It does not replace run_terminal_command or terminal_session, which remain the preferred tools for commands with reliable exit codes. See [the PTY design and limitations](../docs/terminal-pty.md).

The PTY addon is rebuilt for the Electron ABI during desktop installation and unpacked from ASAR. Linux ships as a deb. Windows ships as an exe and uses upstream ConPTY support on Windows 10 1809 or newer. There is no winpty fallback and no macOS build. If the addon cannot load, the interactive tool reports the failure and the structured terminal tools remain available.

Interactive PTY access always asks for approval, including Autonomous mode. Typed input is not written to the permission audit log. Provider and credential-looking environment variables are removed from the PTY environment; askpass helpers are cleared, while SSH_AUTH_SOCK is preserved for explicitly approved SSH-agent use. Writes accept text, tabs, line breaks and supported line-editing keys, not terminal escape sequences. Do not use it to enter passwords, API keys, tokens, OTPs or sudo responses. The PTY runs with the application's OS privileges and is not restricted to the workspace.

## IPC channels

| Channel                                                        | Direction                 | Purpose                                                                                        |
| -------------------------------------------------------------- | ------------------------- | ---------------------------------------------------------------------------------------------- |
| `host-info`                                                    | GUI to main               | Window and workspace details for the GUI                                                       |
| `to-host` / `to-gui`                                           | GUI and main              | Continue protocol messages, forwarded to the engine                                            |
| `layout`                                                       | workbench to main         | Position of the chat slot                                                                      |
| `workspace:info`                                               | workbench to main         | Active folder path and git branch                                                              |
| `projects:*`, `recent:*`                                       | workbench to main         | Open, switch, close and list folders                                                           |
| `projects`, `command`                                          | main to workbench         | Folder tab state, and menu shortcuts                                                           |
| `ollama:status`                                                | workbench to main         | Models on the configured or a given Ollama address                                             |
| `settings:*`                                                   | workbench to main         | Ollama address, cloud providers and SSH connections; stored provider keys are never returned   |
| `chat:visible`, `gui:send`                                     | workbench to main         | Hide the chat view under dialogs, send `newSession` or `navigateTo` to the chat                |
| `fs:list`, `fs:read`, `fs:readImage`, `fs:readPdf`, `fs:write` | workbench to main         | File access inside the workspace (see below)                                                   |
| `fs:watch` / `fs:changed`                                      | workbench and main        | Watch open explorer folders, and report changes in them                                        |
| `config:read`, `config:write`                                  | workbench to main         | Text of `config.yaml` for Edit as YAML, with keys hidden; a typed key goes to the secret store |
| `secrets:*`                                                    | workbench to main         | List plaintext keys by name, and move one into the secret store                                |
| `shell:*`                                                      | workbench and main        | Run and cancel shell panel commands; `shell:started` reports the run                           |
| `logs:*`                                                       | GUI and workbench to main | Show, copy and save the app log                                                                |
| `theme:toggle`, `menu:popup`                                   | workbench to main         | Switch the theme, open a native menu                                                           |
| `editor:context`                                               | workbench to main         | Open tabs, current file and selection for the engine                                           |
| `diff:settle`                                                  | workbench to main         | Accept or reject a diff (`acceptDiff` / `rejectDiff`)                                          |
| `diff:review`                                                  | workbench to main         | Store a pending edit with some of its changes rejected (`editTx/review`)                       |
| `open-file`                                                    | main to workbench         | Open a file in the editor (`showFile`)                                                         |
| `apply-state`                                                  | main to workbench         | Apply progress from the engine (`updateApplyState`)                                            |
| `insert-text`, `model-state`                                   | main to workbench         | Insert Code text, and the chat model list and state                                            |
| `ssh:status`                                                   | main to workbench         | An Ollama SSH connection changed state                                                         |
| `showToast`                                                    | engine to main            | Prompts with buttons, such as the workspace MCP trust prompt, shown as a native dialog         |
| `desktop/notice`                                               | main to GUI               | Engine messages without buttons and failed desktop requests, shown above the chat input        |

Each engine, tool and context error writes one `[error] {json}` line to the app log, with its category, source, message and whether it is shown in the chat. Secrets are redacted.

The `fs:*` handlers resolve symlinks on both the workspace and the target. They reject paths outside the workspace and anything inside `.git` or `node_modules`. `openUrl` only opens `http:`, `https:` and `mailto:` links.

Main answers workbench channels only when the call comes from the top frame of the workbench page, and chat channels only from the top frame of a project's chat page. Page navigation, new windows and `<webview>` are denied. A new window for an `http:`, `https:` or `mailto:` link opens in the system browser or mail app instead. The only web permission granted is the clipboard. A shell panel command that starts a shell or a destructive program (such as `sh`, `sudo` or `rm`) asks for confirmation each time, also when it is run without a shell.

## Build and run

Requires Node.js 24.24.0 (see `.nvmrc`). The order matters: the chat build needs the root workspace dependencies, and the desktop build needs `frontend/chat/dist`. From the repository root:

```bash
# Single ordered build: stamp version from git tag -> root workspace
# install -> desktop install (native installs run
# one at a time under a machine-wide lock; parallel `npm ci` corrupts the
# shared ~/.cache/node-gyp header cache) -> backend and chat -> desktop.
# Add -- --skip-install to reuse node_modules, or -- --dry-run to print the plan.
npm run build:desktop
cd desktop
npm start -- /path/to/workspace
```

Without a folder argument, the welcome screen opens. On Linux, the first `npm start` also installs a user-local desktop entry and icon (`continue-desktop.desktop` under `$XDG_DATA_HOME/applications`, or `~/.local/share/applications` when `XDG_DATA_HOME` is unset, no sudo) so Continue appears in the start menu. Set `CONTINUE_NO_DESKTOP_ENTRY=1` to skip that, or run `node scripts/install-desktop-entry.mjs` manually. If the Electron `chrome-sandbox` helper is missing or not root-owned mode 4755 on Ubuntu, `npm start` stops with the exact fix instead of a raw Chromium crash, and never silently disables the sandbox. On GNOME Wayland, screenshot capture uses the xdg-desktop-portal and PipeWire screen-share picker, so approve the portal prompt when it appears. On Linux, Open Folder uses the GTK picker rather than the xdg-desktop-portal one, because some desktops cancel portal requests at once.

## Use Ollama on another machine

Open **Model servers** (`Ctrl+,`), enter the server address, press Test, then Save. The app remembers it and restarts the open folders' engines. On first start the address defaults to `OLLAMA_HOST`, or `http://localhost:11434`. A value without a scheme, such as `gpu-box:11434`, gets `http://`.

![Continue Desktop reaching Ollama on a GPU machine through an SSH tunnel](media/remote-ollama.svg)

To reach a GPU machine over SSH, forward a free local port. If Ollama also runs on your laptop, port 11434 is taken: the tunnel then binds only `[::1]:11434`, and the app keeps talking to the local Ollama on `127.0.0.1:11434`.

```bash
ssh -N -L 11435:127.0.0.1:11434 user@gpu-box
```

Then set `http://localhost:11435` as the Ollama address in Model servers.

If you keep your own `config.yaml`, list the server's models with `provider: ollama` and `model: AUTODETECT`, and add `apiBase: http://localhost:11435` to the model.

## Package

```bash
npm run build:desktop -- --dist
# or, with dependencies already installed:
cd desktop && npm run dist
```

This writes the installer for the current OS to `dist/`: a deb on Linux and an .exe on Windows (no AppImage or macOS release). The version is stamped from git tags by `desktop/scripts/desktop-version.mjs` (or `DESKTOP_VERSION` in the release workflow) and floored at major 2: the historical `desktop-v0.10.0` tag stamps `2.10.0`, and builds ahead of a tag stamp a `-dev.<count>` prerelease of the next patch. There is no `0.0.1` placeholder artifact. The app ships with `asar: true`; native modules, models, wasm and worker files are `asarUnpack`ed so they remain real files.

## Tests

```bash
npm run test:engine
xvfb-run -a npm run test:shell
```

`test:shell` uses a deterministic fake provider (`provider: mock`) by default and needs no Ollama; it submits chat via the submit button rather than a synthetic Enter key. Set `TEST_OLLAMA=1` to run it against the first chat model on `OLLAMA_HOST`, or pin one with `TEST_CHAT_MODEL`. `test:engine` still needs a running Ollama with a chat and an embedding model (`ollama pull nomic-embed-text`) and skips otherwise; set `TEST_CHAT_MODEL` and `TEST_EMBED_MODEL` to pin small, fast models, for example `TEST_CHAT_MODEL=qwen2.5-coder:1.5b`.

Codebase indexing in the app needs a model with the `embed` role in `config.yaml`: either an Ollama embedding model or `provider: transformers.js`, which uses the bundled all-MiniLM-L6-v2 and needs no download.

`test:shell` and `test:resume` drive the app over the Chrome DevTools Protocol. Set `DESKTOP_EXECUTABLE` to test a packaged build.

## Dependency notes

- In the root workspace, `dompurify` is overridden to `^3.5.1`. `monaco-editor` 0.58 pins `3.4.17`, which `npm audit` reports as vulnerable.
- `node-domexception` is replaced by the local shim in `backend/vendor/node-domexception`, which re-exports the native `DOMException`.
