const WRAPPERS = [
  /^(sudo|time|nice|nohup|command|exec|env)\s+/,
  /^timeout\s+(-\S+\s+)*\S+\s+/,
  /^(npx|bunx|pnpx)\s+(-\S+\s+)*/,
  /^(npm|pnpm|yarn|bun)\s+(exec|dlx|x)\s+(--\s+)?/,
  /^(uv|poetry|pipenv|pdm|hatch|rye)\s+run\s+/,
  /^python3?\s+-m\s+/,
  /^[A-Za-z_][A-Za-z0-9_]*=\S*\s+/,
];

function stripWrappers(segment: string): string {
  let current = segment.trim();
  let changed = true;
  while (changed) {
    changed = false;
    for (const wrapper of WRAPPERS) {
      const next = current.replace(wrapper, "");
      if (next !== current) {
        current = next.trim();
        changed = true;
      }
    }
  }
  return current;
}

function splitOutsideQuotes(command: string): string[] {
  const segments: string[] = [];
  let current = "";
  let quote: string | undefined;
  for (let i = 0; i < command.length; i++) {
    const char = command[i];
    if (quote) {
      if (char === quote) quote = undefined;
      current += char;
      continue;
    }
    if (char === "'" || char === '"') {
      quote = char;
      current += char;
      continue;
    }
    const two = command.slice(i, i + 2);
    if (two === "&&" || two === "||") {
      segments.push(current);
      current = "";
      i++;
      continue;
    }
    if (
      (char === ";" || char === "\n" || char === "|") &&
      command[i + 1] !== "&"
    ) {
      segments.push(current);
      current = "";
      continue;
    }
    current += char;
  }
  segments.push(current);
  return segments;
}

export function commandSegments(command: string): string[] {
  return splitOutsideQuotes(command)
    .map((segment) => segment.replace(/\s+\d?>&?\d?\s*\S*$/, "").trim())
    .map(stripWrappers)
    .filter(
      (segment) =>
        segment.length > 0 &&
        !/^(cd|pushd|popd|export|set|source|\.)(\s|$)/.test(segment),
    );
}
