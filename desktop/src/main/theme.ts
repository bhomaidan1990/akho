const dark = {
  background: "#0f1115",
  chrome: "#0c0e12",
  surface: "#151920",
  card: "#12151b",
  raised: "#1b2029",
  border: "#262c38",
  text: "#e6e9ef",
  menuText: "#b6bccb",
  muted: "#8b93a7",
  accent: "#2fbf8f",
  accentHover: "#5ff0b5",
  primary: "#159a72",
  primaryHover: "#0f7a5a",
  link: "#95a2ff",
  onAccent: "#0b0d12",
  selected: "#232a3a",
  success: "#3ecf8e",
  warning: "#f5b74f",
  error: "#f26d6d",
};

type Palette = typeof dark;

export const palettes: Record<"dark" | "light", Palette> = {
  dark,
  light: {
    background: "#f6f7fb",
    chrome: "#eceef4",
    surface: "#ffffff",
    card: "#fbfbfd",
    raised: "#eef0f6",
    border: "#d9dde7",
    text: "#1b1f2a",
    menuText: "#4a5163",
    muted: "#5d6578",
    accent: "#159a72",
    accentHover: "#0f7a5a",
    primary: "#159a72",
    primaryHover: "#0f7a5a",
    link: "#4a5ae0",
    onAccent: "#ffffff",
    selected: "#e3e7f7",
    success: "#1f9d63",
    warning: "#b7791f",
    error: "#d64545",
  },
};

function themeCss(p: Palette) {
  const variables: Record<string, string> = {
    "font-family":
      "Inter, 'Segoe UI', system-ui, -apple-system, Ubuntu, sans-serif",
    "font-size": "13px",
    "editor-font-family":
      "'JetBrains Mono', 'Fira Code', 'Cascadia Code', ui-monospace, monospace",
    "editor-font-size": "13px",
    "editor-background": p.background,
    "editor-foreground": p.text,
    "sideBar-background": p.background,
    "sideBar-foreground": p.text,
    "sideBar-border": p.border,
    "panel-background": p.surface,
    "panel-foreground": p.text,
    "panel-border": p.border,
    border: p.border,
    focusBorder: p.accent,
    foreground: p.text,
    descriptionForeground: p.muted,
    "input-background": p.surface,
    "input-foreground": p.text,
    "input-border": p.border,
    "input-placeholderForeground": p.muted,
    "button-background": p.primary,
    "button-foreground": p.onAccent,
    "button-hoverBackground": p.primaryHover,
    "button-secondaryBackground": p.raised,
    "button-secondaryForeground": p.text,
    "button-secondaryHoverBackground": p.border,
    "badge-background": p.raised,
    "badge-foreground": p.text,
    "list-activeSelectionBackground": p.selected,
    "list-activeSelectionForeground": p.text,
    "list-hoverBackground": p.raised,
    "list-deemphasizedForeground": p.muted,
    "list-errorForeground": p.error,
    "list-warningForeground": p.warning,
    "textLink-foreground": p.link,
    "textCodeBlock-background": p.surface,
    "editorError-foreground": p.error,
    "editorWarning-foreground": p.warning,
    "editor-findMatchBackground": "#2fbf8f55",
    "editor-findMatchHighlightBackground": "#2fbf8f33",
    "charts-blue": p.accent,
    "charts-green": p.success,
    "testing-iconPassed": p.success,
    "terminal-ansiGreen": p.success,
    "gitDecoration-addedResourceForeground": p.success,
    "notebookStatusRunningIcon-foreground": p.accent,
    "notebookStatusSuccessIcon-foreground": p.success,
    "commandCenter-background": p.surface,
    "commandCenter-foreground": p.text,
    "commandCenter-activeBorder": p.accent,
    "commandCenter-inactiveBorder": p.border,
    "tab-activeBorderTop": p.accent,
    "tree-tableOddRowsBackground": p.surface,
  };

  const polish = `
* { transition: background-color 0.15s, border-color 0.15s, color 0.15s, box-shadow 0.15s; }
body { -webkit-font-smoothing: antialiased; letter-spacing: 0.1px; }

a { color: ${p.accentHover}; }
button { border-radius: 6px; }
button:focus-visible { outline: 2px solid ${p.accent}; outline-offset: 1px; }
button svg[stroke] { stroke-width: 1.8; }

[role="listbox"], [role="menu"], [role="dialog"] .bg-vsc-input-background {
  background: ${p.raised} !important;
  border: 1px solid ${p.border} !important;
  border-radius: 8px !important;
  padding: 4px !important;
  box-shadow: 0 18px 40px -12px #000c, 0 0 0 1px #ffffff08 inset !important;
}
[role="option"], [role="menuitem"] {
  border-radius: 5px !important;
  padding: 6px 8px !important;
  margin: 1px 0;
  gap: 8px;
}
[role="option"]:hover, [role="option"][data-headlessui-state~="active"], [role="option"][data-focus], [role="menuitem"]:hover {
  background: #2fbf8f1f !important;
  color: ${p.text} !important;
}
[role="option"][aria-selected="true"], [role="option"][data-selected] {
  background: #2fbf8f14 !important;
}
[role="option"] svg, [role="menuitem"] svg { width: 15px !important; height: 15px !important; flex-shrink: 0; }

div.cursor-text:has(.ProseMirror) {
  background: ${p.surface} !important;
  border: 1px solid ${p.border} !important;
  border-radius: 12px !important;
}
div.cursor-text:has(.ProseMirror):focus-within {
  border-color: #2fbf8f99 !important;
  box-shadow: 0 0 0 2px #2fbf8f1f;
}
.ProseMirror { font-size: 14px; line-height: 1.55; min-height: 48px; }
div.cursor-text:has(.ProseMirror) svg { width: 16px !important; height: 16px !important; }
div.cursor-text:has(.ProseMirror) button:not([data-testid="submit-input-button"]):hover { background: ${p.raised} !important; color: ${p.text} !important; }

[data-testid="mode-select-button"], [data-testid="model-select-button"], [data-testid="assistant-select-button"] {
  background: transparent !important;
  border: 1px solid transparent !important;
  border-radius: 6px !important;
  padding: 3px 7px !important;
  color: ${p.menuText} !important;
  font-size: 12px !important;
  gap: 6px !important;
}
[data-testid="mode-select-button"]:hover, [data-testid="model-select-button"]:hover, [data-testid="assistant-select-button"]:hover {
  background: ${p.raised} !important;
  color: ${p.text} !important;
}
[data-testid="mode-select-button"] svg, [data-testid="model-select-button"] svg { width: 13px !important; height: 13px !important; }

[data-testid="submit-input-button"] {
  background: ${p.primary} !important;
  color: #ffffff !important;
  border-radius: 999px !important;
  font-weight: 600;
}
[data-testid="submit-input-button"]:disabled {
  background: ${p.raised} !important;
  color: ${p.muted} !important;
  opacity: 0.7;
  cursor: not-allowed;
}
[data-testid="submit-input-button"]:focus-visible {
  outline: 2px solid ${p.accent};
  outline-offset: 1px;
}
[data-testid="chat-main"] { background: ${p.card}; }
[data-testid="chat-main"] .thread-message, [data-testid="chat-main"] .thread-message > div, [data-testid="chat-main"] .thread-message .bg-background { background: transparent !important; }
[data-testid="user-bubble"] .ProseMirror { min-height: 0; }
[data-testid="user-bubble"] .cursor-pointer:has(.ProseMirror) {
  background: transparent !important;
  border-color: transparent !important;
}
[data-testid="submit-input-button"]:hover:not(:disabled) { background: ${p.primaryHover} !important; }

[role="tablist"] {
  background: ${p.background} !important;
  border-bottom: 1px solid ${p.border} !important;
}
[role="tab"] {
  border: none !important;
  border-right: 1px solid ${p.border} !important;
  border-radius: 0 !important;
  color: ${p.muted};
}
[role="tab"][aria-selected="true"] {
  background: ${p.surface} !important;
  color: ${p.text};
  box-shadow: inset 0 2px 0 ${p.accent};
}
[role="tab"]:hover { color: ${p.text}; }

td span.font-semibold { font-weight: 500 !important; font-size: 13px !important; }
input[type="text"], input:not([type]), textarea {
  border-radius: 6px !important;
  border: 1px solid ${p.border} !important;
  background: ${p.surface} !important;
}
input:focus, textarea:focus { border-color: #2fbf8f99 !important; box-shadow: 0 0 0 2px #2fbf8f1f; outline: none; }

[role="tooltip"], .react-tooltip {
  background: ${p.raised} !important;
  color: ${p.text} !important;
  border: 1px solid ${p.border} !important;
  border-radius: 6px !important;
  box-shadow: 0 10px 24px -10px #000c !important;
  font-size: 12px !important;
  padding: 5px 9px !important;
}

pre, code { border-radius: 6px; }
a { text-decoration-color: #95a2ff66; text-underline-offset: 2px; }
aside[class*="4xl:flex"] { display: none !important; }
`;

  return `
:root {
  color-scheme: light dark;
  accent-color: ${p.accent};
${Object.entries(variables)
  .map(([name, value]) => `  --vscode-${name}: ${value};`)
  .join("\n")}
}
body { font-family: var(--vscode-font-family); }
::-webkit-scrollbar { width: 10px; height: 10px; }
::-webkit-scrollbar-thumb { background: ${p.border}; border-radius: 8px; border: 2px solid transparent; background-clip: padding-box; }
::-webkit-scrollbar-track, ::-webkit-scrollbar-corner { background: transparent; }
${polish}`;
}

export const guiTheme = `${themeCss(palettes.dark)}
@media (prefers-color-scheme: light) {
${themeCss(palettes.light)}
}`;
