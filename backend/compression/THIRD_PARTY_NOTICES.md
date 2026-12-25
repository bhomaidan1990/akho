# Third-party notices: tool output compression

Parts of `backend/compression` are derived from the projects below. Each is licensed under the Apache License, Version 2.0 (https://www.apache.org/licenses/LICENSE-2.0). The derived files were modified: rules and algorithms were converted from Rust/Python and TOML to TypeScript and JSON.

| Upstream                                                                      | Version                                             | Used in                                                                                                                                                                      |
| ----------------------------------------------------------------------------- | --------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| rtk (https://github.com/rtk-ai/rtk), Apache-2.0 core only                     | commit `a73d9bb7546d175c1fcf2cf3bc9a0dd3e1bd6caa`   | `commands/rtkRules.json` and `commands/fixtures/rtkRuleTests.json` (converted from `src/filters/*.toml`), `commands/ruleEngine.ts`, command parsers in `commands/parsers.ts` |
| headroom (https://github.com/headroomlabs-ai/headroom)                        | `main` at time of port                              | `jsonCrusher.ts` (SmartCrusher), `codeCompressor.ts` (CodeCompressor), `originalStore.ts` and `expand_tool_output` (CCR retrieval), `kompress.ts` inference                  |
| Kompress v2 base model (https://huggingface.co/headroomlabs/kompress-v2-base) | revision `e00cc5e60ff73b01674ef8fa6da6c5acf6d54181` | Not bundled. `kompress.ts` loads it from a user-supplied directory and verifies the pinned SHA-256 checksums.                                                                |

No code from rtk's BUSL-1.1 licensed proxy was used.
