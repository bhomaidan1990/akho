/**
 * Panel input parsing (Phase 3 slice 3E). Pure and DOM-free for tests.
 *
 * The argv mode input is split into `{ executable, args }` with a simple
 * quote-aware tokenizer. This is *not* a shell: there is no variable
 * expansion, globbing, piping, redirection or command substitution.
 * Characters like `;`, `|`, `&&`, `$(...)` and `*` are literal argument
 * text, and the main process spawns the result with `shell: false`
 * (processExecution, ADR-02). Users who need real shell syntax must use
 * the raw-shell mode, which requires explicit per-run confirmation in
 * the main process and is never auto-approved.
 */

export interface ParsedArgvInput {
  executable: string;
  args: string[];
}

export function parseArgvInput(input: string): ParsedArgvInput {
  const tokens: string[] = [];
  let current = "";
  let hasToken = false;
  let quote: "'" | '"' | null = null;

  for (let i = 0; i < input.length; i++) {
    const ch = input[i];
    if (quote === "'") {
      if (ch === "'") {
        quote = null;
      } else {
        current += ch;
      }
      continue;
    }
    if (quote === '"') {
      if (ch === '"') {
        quote = null;
      } else if (ch === "\\" && i + 1 < input.length) {
        current += input[++i];
      } else {
        current += ch;
      }
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      hasToken = true;
    } else if (ch === "\\" && i + 1 < input.length) {
      current += input[++i];
      hasToken = true;
    } else if (/\s/.test(ch)) {
      if (hasToken) {
        tokens.push(current);
        current = "";
        hasToken = false;
      }
    } else {
      current += ch;
      hasToken = true;
    }
  }
  if (quote !== null) {
    throw new Error(`Unterminated ${quote} quote in command input.`);
  }
  if (hasToken) {
    tokens.push(current);
  }
  if (tokens.length === 0) {
    throw new Error("Enter a command, e.g. git status --short");
  }
  return { executable: tokens[0], args: tokens.slice(1) };
}
