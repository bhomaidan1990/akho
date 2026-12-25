# Context providers removed

Context providers and the `@` provider menu were removed completely.
There is no feature flag and no hidden disabled provider path. In
Agent and Plan mode the model gathers context itself with Agent
tools. Plain file attachments, slash commands, system rules,
AGENTS.md rules, MCP tools, and codebase indexing for the codebase
Agent tool are preserved. Old sessions still render their saved
context items.

## Old configuration

Legacy `context:` entries in YAML config, `contextProviders:` entries
in JSON config, and indexed `docs:` entries are ignored. Each
distinct legacy entry warns once per process, naming the Agent tool
migration. Startup continues, models still load, and the user config
file is never rewritten automatically. Remove the legacy entries by
hand when convenient.

## Provider to Agent tool mapping

| Removed provider | Agent tool replacement                                                                        |
| ---------------- | --------------------------------------------------------------------------------------------- |
| file             | `read_file`, or a plain file attachment                                                       |
| folder           | `codebase` with the optional `directory` argument, `view_subdirectory`, or `ls`               |
| codebase         | `codebase` (indexed embeddings, full text, chunk, and code snippet indexes)                   |
| capabilities     | `search_mcp_tools`, `search_skills`, or `load_tools`                                          |
| currentFile      | `read_currently_open_file`                                                                    |
| diff             | `view_diff`                                                                                   |
| terminal         | `terminal_session` or `run_terminal_command`                                                  |
| problems         | `run_terminal_command` with the project checker (no direct diagnostics tool)                  |
| rules            | System rules are always applied; invokable rules stay slash commands                          |
| tree             | `ls` or `view_subdirectory`                                                                   |
| open             | `read_currently_open_file` (no list-open-files tool; loss)                                    |
| debugger         | No replacement; debugger locals are unavailable (loss)                                        |
| http             | `fetch_url_content` (custom HTTP provider params are gone; loss)                              |
| search           | `grep_search`                                                                                 |
| os               | `run_terminal_command`                                                                        |
| jira             | An MCP server tool; the built-in Jira provider is removed                                     |
| code             | `grep_search` and `read_file` (symbol submenu behavior is gone; loss)                         |
| docs             | `search_web` or `fetch_url_content`; indexed documentation search is removed (loss)           |
| url              | `fetch_url_content`                                                                           |
| repo-map         | `view_repo_map`                                                                               |
| web              | `search_web`                                                                                  |
| mcp resources    | MCP tools via `search_mcp_tools` and `call_mcp_tool` (resource mention submenu is gone; loss) |

## Losses and behavior changes

- Indexed documentation: docs crawling, docs indexing settings, and
  the Add Docs dialog are removed with the docs provider, because
  indexed docs would otherwise have no query path. Use `search_web`
  or `fetch_url_content` instead.
- Web provider params: old `@web` config params such as engines,
  region, safesearch, timeout, and max results are no longer
  configurable through context config. The persisted web search
  preset and environment based selection remain.
- PDF page ranges named after an `@file` mention are gone. The Agent
  reads PDFs with `read_file` and continues with `read_file_range`.
- The current file is no longer attached by default and there is no
  active-file send toggle. The Agent uses
  `read_currently_open_file` when it needs the open file.
- Prompt files: `@path` file attachments are inlined as plain
  attached file content, nested `.prompt` attachments inline
  recursively, URLs and legacy provider names stay plain text for
  the Agent, and legacy V1 placeholders such as `{{{ diff }}}`
  render a migration note telling the Agent to use tools.
