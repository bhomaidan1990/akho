// Valid config tab names
export type ConfigTab =
  | "models"
  | "providers"
  | "rules"
  | "tools"
  | "websearch"
  | "configs"
  | "diagnostics"
  | "indexing"
  | "settings"
  | "help";

// TODO: Move all the routes here
export const ROUTES = {
  HOME: "/",
  HOME_INDEX: "/index.html",
  CONFIG: "/config",
  THEME: "/theme",
  STATS: "/stats",
  DASHBOARD: "/dashboard",
} as const;

// Helper function to build config URLs with tabs
export const buildConfigRoute = (tab?: ConfigTab): string => {
  return tab ? `${ROUTES.CONFIG}?tab=${tab}` : ROUTES.CONFIG;
};

// Typed config route builders for common tabs
export const CONFIG_ROUTES = {
  MODELS: buildConfigRoute("models"),
  PROVIDERS: buildConfigRoute("providers"),
  RULES: buildConfigRoute("rules"),
  TOOLS: buildConfigRoute("tools"),
  WEBSEARCH: buildConfigRoute("websearch"),
  CONFIGS: buildConfigRoute("configs"),
  DIAGNOSTICS: buildConfigRoute("diagnostics"),
  INDEXING: buildConfigRoute("indexing"),
  SETTINGS: buildConfigRoute("settings"),
  HELP: buildConfigRoute("help"),
} as const;
