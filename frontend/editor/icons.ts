interface Badge {
  label: string;
  color: string;
}

const badges: Record<string, Badge> = {
  ts: { label: "TS", color: "#4f8ff7" },
  tsx: { label: "TSX", color: "#4f8ff7" },
  mts: { label: "TS", color: "#4f8ff7" },
  cts: { label: "TS", color: "#4f8ff7" },
  js: { label: "JS", color: "#f0c94a" },
  jsx: { label: "JSX", color: "#f0c94a" },
  mjs: { label: "JS", color: "#f0c94a" },
  cjs: { label: "JS", color: "#f0c94a" },
  py: { label: "PY", color: "#5aa9f0" },
  ipynb: { label: "NB", color: "#f59e5b" },
  rs: { label: "RS", color: "#e07b53" },
  go: { label: "GO", color: "#4fc3d8" },
  java: { label: "JV", color: "#e06c5a" },
  kt: { label: "KT", color: "#a78bfa" },
  c: { label: "C", color: "#7f9cf5" },
  cc: { label: "C++", color: "#7f9cf5" },
  cpp: { label: "C++", color: "#7f9cf5" },
  h: { label: "H", color: "#a78bfa" },
  hpp: { label: "H", color: "#a78bfa" },
  cs: { label: "C#", color: "#9b7cf0" },
  rb: { label: "RB", color: "#ef5b6b" },
  php: { label: "PHP", color: "#8892f0" },
  swift: { label: "SW", color: "#f6814f" },
  sh: { label: "$_", color: "#3ecf8e" },
  bash: { label: "$_", color: "#3ecf8e" },
  zsh: { label: "$_", color: "#3ecf8e" },
  ps1: { label: "PS", color: "#56b6f2" },
  json: { label: "{ }", color: "#e8a64b" },
  jsonc: { label: "{ }", color: "#e8a64b" },
  yaml: { label: "YML", color: "#c678dd" },
  yml: { label: "YML", color: "#c678dd" },
  toml: { label: "TML", color: "#b0b7c6" },
  xml: { label: "XML", color: "#ef7f53" },
  md: { label: "MD", color: "#8fb3ff" },
  mdx: { label: "MDX", color: "#8fb3ff" },
  txt: { label: "TXT", color: "#9aa3b5" },
  html: { label: "HTM", color: "#ef7f53" },
  css: { label: "CSS", color: "#56b6f2" },
  scss: { label: "SCS", color: "#e06cb0" },
  sql: { label: "SQL", color: "#e8a64b" },
  csv: { label: "CSV", color: "#3ecf8e" },
  vue: { label: "VUE", color: "#3ecf8e" },
  svelte: { label: "SV", color: "#f26d3d" },
  lua: { label: "LUA", color: "#6c8cf5" },
  dart: { label: "DT", color: "#4fc3d8" },
};

const imageExtensions = new Set([
  "png",
  "jpg",
  "jpeg",
  "gif",
  "webp",
  "svg",
  "ico",
  "bmp",
]);

function svg(body: string) {
  return `<svg viewBox="0 0 16 16" class="ficon" aria-hidden="true">${body}</svg>`;
}

function page(color: string, inner: string) {
  return svg(
    `<path d="M3.5 1.5h6l3 3v9.25a.75.75 0 0 1-.75.75h-8.5a.75.75 0 0 1-.75-.75V2.25a.75.75 0 0 1 .75-.75z" fill="${color}22" stroke="${color}" stroke-width="1"/>` +
      `<path d="M9.5 1.5v2.25c0 .41.34.75.75.75h2.25" fill="none" stroke="${color}" stroke-width="1"/>` +
      inner,
  );
}

function badge({ label, color }: Badge) {
  const size = label.length > 2 ? 5.2 : 6.5;
  return svg(
    `<rect x="1" y="1" width="14" height="14" rx="3.25" fill="${color}40"/>` +
      `<text x="8" y="10.4" text-anchor="middle" font-size="${size}" font-weight="800" font-family="Inter, system-ui, sans-serif" fill="${color}">${label}</text>`,
  );
}

const glyphs: Record<string, string> = {
  package: svg(
    '<path d="M8 1.75l5.5 3v6.5L8 14.25l-5.5-3v-6.5z" fill="#ef5b6b22" stroke="#ef5b6b"/><path d="M2.5 4.75L8 7.75l5.5-3M8 7.75v6.5" fill="none" stroke="#ef5b6b"/>',
  ),
  readme: svg(
    '<path d="M2 3.25c2-.9 4-.9 6 .5 2-1.4 4-1.4 6-.5v9.5c-2-.9-4-.9-6 .5-2-1.4-4-1.4-6-.5z" fill="#8fb3ff22" stroke="#8fb3ff"/><path d="M8 3.75v9.5" stroke="#8fb3ff"/>',
  ),
  license: svg(
    '<circle cx="8" cy="6.25" r="3.75" fill="#f0c94a22" stroke="#f0c94a"/><path d="M5.75 9.25l-1 5 3.25-1.75 3.25 1.75-1-5" fill="none" stroke="#f0c94a"/>',
  ),
  docker: svg(
    '<path d="M1.75 8.5h11.5c0 3-2.5 5-6 5s-5.5-2-5.5-5z" fill="#4fc3d822" stroke="#4fc3d8"/><path d="M3.5 6h2v2.5M6 6h2v2.5M8.5 6h2v2.5M6 3.5h2V6" fill="none" stroke="#4fc3d8"/>',
  ),
  git: svg(
    '<path d="M8 1.5l6.5 6.5L8 14.5 1.5 8z" fill="#f0503222" stroke="#f05032"/><circle cx="8" cy="5.5" r="1" fill="#f05032"/><circle cx="8" cy="10.5" r="1" fill="#f05032"/><circle cx="10.5" cy="8" r="1" fill="#f05032"/><path d="M8 5.5v5M8 5.5l2.5 2.5" stroke="#f05032"/>',
  ),
  image: svg(
    '<rect x="1.75" y="2.75" width="12.5" height="10.5" rx="1.5" fill="#3ecf8e22" stroke="#3ecf8e"/><circle cx="5.5" cy="6.25" r="1.25" fill="#3ecf8e"/><path d="M2 12l4-3.5 2.5 2 2.5-3 3.25 3.5" fill="none" stroke="#3ecf8e"/>',
  ),
  lock: svg(
    '<rect x="3" y="7" width="10" height="7" rx="1.5" fill="#8b93a722" stroke="#8b93a7"/><path d="M5.25 7V5a2.75 2.75 0 0 1 5.5 0v2" fill="none" stroke="#8b93a7"/><circle cx="8" cy="10.5" r="1" fill="#8b93a7"/>',
  ),
  env: svg(
    '<circle cx="5.25" cy="8" r="3" fill="#f5b74f22" stroke="#f5b74f"/><path d="M8.25 8h6M12 8v2.25M14.25 8v1.5" fill="none" stroke="#f5b74f"/>',
  ),
};

function special(name: string) {
  const lower = name.toLowerCase();
  if (
    lower === "package.json" ||
    lower === "cargo.toml" ||
    lower === "pyproject.toml"
  ) {
    return glyphs.package;
  }
  if (lower.startsWith("readme")) {
    return glyphs.readme;
  }
  if (lower.startsWith("license") || lower.startsWith("copying")) {
    return glyphs.license;
  }
  if (
    lower.startsWith("dockerfile") ||
    lower.startsWith("docker-compose") ||
    lower.startsWith("compose.y")
  ) {
    return glyphs.docker;
  }
  if (lower.startsWith(".git")) {
    return glyphs.git;
  }
  if (
    lower.endsWith(".lock") ||
    lower.endsWith("-lock.json") ||
    lower.endsWith(".lockb")
  ) {
    return glyphs.lock;
  }
  if (lower === ".env" || lower.startsWith(".env.")) {
    return glyphs.env;
  }
  return undefined;
}

export function fileIcon(name: string) {
  const special_ = special(name);
  if (special_) {
    return special_;
  }
  const ext = name.includes(".") ? name.split(".").pop()!.toLowerCase() : "";
  if (imageExtensions.has(ext)) {
    return glyphs.image;
  }
  const known = Object.hasOwn(badges, ext) && badges[ext];
  return known
    ? badge(known)
    : page(
        "#9aa3b5",
        '<path d="M5.5 8h5M5.5 10.25h5M5.5 12.5h3" stroke="#9aa3b5"/>',
      );
}

const folderRoles: [RegExp, string, string][] = [
  [
    /^(src|source|lib|app|apps|packages|core|backend|frontend|shared|desktop)$/,
    "#6c8cf5",
    '<path d="M6.5 8.25l-1.5 1.5 1.5 1.5M9.5 8.25l1.5 1.5-1.5 1.5" fill="none" stroke="#6c8cf5"/>',
  ],
  [
    /^(tests?|__tests__|spec|e2e)$/,
    "#3ecf8e",
    '<path d="M5.75 9.75l1.5 1.5 3-3" fill="none" stroke="#3ecf8e"/>',
  ],
  [
    /^(docs?|documentation)$/,
    "#8fb3ff",
    '<path d="M5.5 8.5h5M5.5 10.5h3.5" stroke="#8fb3ff"/>',
  ],
  [
    /^(scripts|bin|tools)$/,
    "#3ecf8e",
    '<path d="M5.5 8.5l1.5 1.25-1.5 1.25M8 11h2.5" fill="none" stroke="#3ecf8e"/>',
  ],
  [
    /^(assets|media|images|img|public|static|icons)$/,
    "#e06cb0",
    '<circle cx="8" cy="9.75" r="1.5" fill="none" stroke="#e06cb0"/>',
  ],
  [
    /^(build|dist|out|target)$/,
    "#8b93a7",
    '<path d="M8 8v3.25M6.5 9.75L8 11.25l1.5-1.5" fill="none" stroke="#8b93a7"/>',
  ],
  [
    /^\.(github|gitlab|vscode|husky|idea|continue|cursor)$/,
    "#8b93a7",
    '<circle cx="8" cy="9.75" r="1" fill="#8b93a7"/>',
  ],
  [
    /^(config|configs|settings)$/,
    "#c678dd",
    '<circle cx="8" cy="9.75" r="1.5" fill="none" stroke="#c678dd"/><path d="M8 7.5v.75M8 11.25V12M5.75 9.75h.75M9.5 9.75h.75" stroke="#c678dd"/>',
  ],
];

export function folderIcon(name: string, open: boolean) {
  const role = folderRoles.find(([pattern]) =>
    pattern.test(name.toLowerCase()),
  );
  const color = role?.[1] ?? "#c9a86a";
  const inner = role?.[2] ?? "";
  const shape = open
    ? `<path d="M1.75 4a1 1 0 0 1 1-1h3.1l1.4 1.4h5.25a1 1 0 0 1 1 1V6.5" fill="none" stroke="${color}"/><path d="M1.75 13V6.5a1 1 0 0 1 1-1h11.5l-1.6 7.5H2.75" fill="${color}2e" stroke="${color}"/>`
    : `<path d="M1.75 4a1 1 0 0 1 1-1h3.1l1.4 1.4h5.95a1 1 0 0 1 1 1v6.85a1 1 0 0 1-1 1H2.75a1 1 0 0 1-1-1z" fill="${color}2e" stroke="${color}"/>`;
  return svg(shape + inner);
}
