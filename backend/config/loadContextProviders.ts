import {
  AssistantUnrolledNonNullable,
  ConfigValidationError,
} from "./yaml-schema";
import { IContextProvider } from "..";
import { contextProviderClassFromName } from "../context/providers";
import CapabilityContextProvider from "../context/providers/CapabilityContextProvider";
import CodebaseContextProvider from "../context/providers/CodebaseContextProvider";
import CurrentFileContextProvider from "../context/providers/CurrentFileContextProvider";
import DiffContextProvider from "../context/providers/DiffContextProvider";
import DocsContextProvider from "../context/providers/DocsContextProvider";
import FileContextProvider from "../context/providers/FileContextProvider";
import FolderContextProvider from "../context/providers/FolderContextProvider";
import ProblemsContextProvider from "../context/providers/ProblemsContextProvider";
import RulesContextProvider from "../context/providers/RulesContextProvider";
import TerminalContextProvider from "../context/providers/TerminalContextProvider";

/**
 * Providers that existed in older Continue configs but are no longer
 * shipped, mapped to the closest current replacement (or removal).
 * Used only to make the unknown-provider warning actionable.
 */
const REMOVED_CONTEXT_PROVIDERS: Record<string, string> = {
  google: 'use "web" or "search" instead',
  greptile: 'use "codebase" instead',
  highlights: 'use "code" or "codebase" instead',
  outline: 'use "code" or "tree" instead',
  postgres: "remove it; query via an MCP server instead",
  "gitlab-mr": 'remove it; use "diff" or an MCP server instead',
  issue: 'remove it; use "jira" or an MCP server instead',
};

export function unknownContextProviderMessage(provider: string): string {
  const hint = REMOVED_CONTEXT_PROVIDERS[provider];
  return (
    `Unknown context provider ${provider}: it will be ignored. ` +
    (hint
      ? `Migration: ${hint}. `
      : "Check the provider name for typos, or remove it from your config. ") +
    "Valid providers are listed in the config reference (context providers)."
  );
}

/**
 * Unknown providers already warned about in this process. Config is
 * reloaded on every edit/session, so without this the same stale entry
 * re-warns forever; warn once per provider name, dedupe repeats.
 */
const warnedUnknownProviders = new Set<string>();

/** Test-only: forget which unknown providers have been warned about. */
export function resetUnknownContextProviderWarnings(): void {
  warnedUnknownProviders.clear();
}

/*
    Loads context providers based on configuration
    - default providers will always be loaded, using config params if present
    - other providers will be loaded if configured

    NOTE the MCPContextProvider is added in doLoadConfig if any resources are present
*/
export function loadConfigContextProviders(
  configContext: AssistantUnrolledNonNullable["context"],
  hasDocs: boolean,
): {
  providers: IContextProvider[];
  errors: ConfigValidationError[];
} {
  const providers: IContextProvider[] = [];
  const errors: ConfigValidationError[] = [];

  const defaultProviders: IContextProvider[] = [
    new FileContextProvider({}),
    new FolderContextProvider({}),
    // Retrieve relevant snippets from the opened workspace for every chat turn.
    new CodebaseContextProvider({}),
    // Capability metadata is opt-in via @capabilities; no tools are invoked.
    new CapabilityContextProvider({}),
    new CurrentFileContextProvider({}),
    new DiffContextProvider({}),
    new TerminalContextProvider({}),
    new ProblemsContextProvider({}),
    new RulesContextProvider({}),
  ];

  // Add from config
  if (configContext) {
    for (const config of configContext) {
      const cls = contextProviderClassFromName(config.provider) as any;
      if (!cls) {
        if (
          defaultProviders.find((p) => p.description.title === config.provider)
        ) {
          // Default provider named in config but not in the registry:
          // the default instance is added below; don't instantiate
          // an undefined class.
          continue;
        }
        if (!warnedUnknownProviders.has(config.provider)) {
          warnedUnknownProviders.add(config.provider);
          errors.push({
            fatal: false,
            message: unknownContextProviderMessage(config.provider),
          });
        }
        continue;
      }
      providers.push(
        new cls({
          name: config.name,
          ...config.params,
        }),
      );
    }
  }

  // Add from defaults if not found in config
  for (const defaultProvider of defaultProviders) {
    if (
      !providers.find(
        (p) => p.description.title === defaultProvider.description.title,
      )
    ) {
      providers.push(defaultProvider);
    }
  }

  if (hasDocs && !providers?.some((cp) => cp.description.title === "docs")) {
    providers.push(new DocsContextProvider({}));
  }

  return {
    providers,
    errors,
  };
}
