import { Tool, ToolCallState } from "@continuedev/shared";
import { BuiltInToolNames as Names } from "@continuedev/shared/tools/builtIn";
import type { RootState } from "../store";
import { findToolCallById } from "../util";

const rootReadme = /^readme(?:\.md|\.markdown|\.rst|\.txt)?$/i;
const manifest = /^(?:package\.json|pyproject\.toml|Cargo\.toml|go\.mod)$/;

function localPath(path: string) {
  return (
    /^(?:[\w@.-]+\/)*[\w@.-]+$/.test(path) &&
    !/(?:^|\/)(?:\.+|\.git|\.venv|\.cache|\.next|\.yarn|node_modules|vendors?|third[-_]?party|dist|build|out|target|coverage|generated|__generated__|fixtures?|__fixtures__|test[-_]?(?:examples|fixtures|data)|snapshots?|__snapshots__)(?:\/|$)/i.test(
      path,
    )
  );
}

function text(call?: ToolCallState) {
  return call?.status === "done" ? (call.output?.[0]?.content ?? "") : "";
}

function truncated(call: ToolCallState) {
  return call.output?.some((item) => item.name === "Truncation warning");
}

function globPaths(call?: ToolCallState) {
  return text(call)
    .split(/\r?\n/)
    .map((path) => path.replaceAll("\\", "/").replace(/^\.\//, ""))
    .filter(localPath);
}

function workspacePaths(content: string): string[] {
  if (!content) return [];
  try {
    const paths = JSON.parse(content)?.workspaces;
    const packages = paths?.packages ?? paths;
    return Array.isArray(packages)
      ? packages.filter((path) => typeof path === "string")
      : [];
  } catch {
    return [];
  }
}

export type ReadmeTarget = {
  filepath: string;
  source: string;
  call: ToolCallState;
  calls: ToolCallState[];
  required: ToolCallState[];
  changed: string[];
  disclosure: string;
};

export function discoverReadme(
  calls: ToolCallState[],
  tools: Tool[],
  explicitMarkdown: boolean,
  contextLength: number | undefined,
) {
  const enabled = (name: Names) =>
    tools.some((tool) => tool.function.name === name);
  const request = (name: Names, args: object) => ({
    call: { name, arguments: JSON.stringify(args) },
  });
  const list = (dirPath: string) =>
    request(Names.LSTool, { dirPath, recursive: false });
  const read = (filepath: string) =>
    calls.find((call) => call.parsedArgs?.filepath === filepath);
  const root = calls[0];
  if (!enabled(Names.LSTool))
    return { stop: "Enable ls to identify a unique root README." };
  if (!root) return list(".");
  const entries = text(root).split(/\r?\n/);
  const files = entries.filter((entry) =>
    (explicitMarkdown ? /^readme\.md$/i : rootReadme).test(entry),
  );
  if (files.length !== 1 || truncated(root))
    return {
      stop: "I couldn't verify a unique root README from the listing. Specify its exact path and check read permissions.",
    };
  const filepath = files[0];
  const full = read(filepath);
  if (!full) return request(Names.ReadFile, { filepath });
  let target = full;
  const tooLarge = full.output?.[0]?.content.match(
    /is too large \(\d+ tokens vs (\d+(?:\.\d+)?) token limit/i,
  );
  if (full.status === "errored" && tooLarge) {
    if (!enabled(Names.ReadFileRange))
      return {
        stop: `${filepath} exceeds the read limit. Enable read_file_range or request a smaller section. No change was made.`,
      };
    const range = calls.findLast(
      (call) => call.toolCall.function.name === Names.ReadFileRange,
    );
    if (!range)
      return request(Names.ReadFileRange, {
        filepath,
        startLine: 1,
        endLine: Math.max(1, Math.floor(Number(tooLarge[1]) / 64)),
      });
    target = range;
  }
  let source = text(target);
  if (target !== full) {
    const lines = source.split("\n");
    const lastHeading = lines.findLastIndex((line) => /^#{1,6}\s/.test(line));
    if (lines.length === target.parsedArgs.endLine && lastHeading > 0)
      source = lines.slice(0, lastHeading).join("\n");
  }
  if (!source.trim() || truncated(target))
    return {
      stop: `I couldn't verify the contents of ${filepath}. Check read permissions or request a smaller section. No edit was made.`,
    };

  const glob = (pattern: string) =>
    calls.find((call) => call.parsedArgs?.pattern === pattern);
  const docs = glob("**/README*");
  if (enabled(Names.FileGlobSearch) && !docs)
    return request(Names.FileGlobSearch, { pattern: "**/README*" });
  const diff = calls.find(
    (call) => call.toolCall.function.name === Names.ViewDiff,
  );
  if (enabled(Names.ViewDiff) && !diff) return request(Names.ViewDiff, {});
  for (const path of entries.filter((entry) => manifest.test(entry))) {
    if (!read(path)) return request(Names.ReadFile, { filepath: path });
  }

  const packages = workspacePaths(text(read("package.json")));
  const manifests = glob("**/package.json");
  if (
    packages.some((path) => path.includes("*")) &&
    enabled(Names.FileGlobSearch) &&
    !manifests
  )
    return request(Names.FileGlobSearch, { pattern: "**/package.json" });
  const paths = globPaths(docs).filter(
    (path) => path.includes("/") && rootReadme.test(path.split("/").at(-1)!),
  );
  const children = paths.map((path) => path.slice(0, path.lastIndexOf("/")));
  const dirs = new Set<string>();
  const links = new Set<string>();
  for (const [, path] of source.matchAll(
    /(?:\]\(|\bsrc=["']|^\s*cd\s+)(?:\.\/)?([\w@./-]+)(?=[)"'#\s]|$)/gim,
  )) {
    const filename = path.split("/").at(-1)!;
    const dir =
      rootReadme.test(filename) || filename.includes(".")
        ? path.slice(0, Math.max(0, path.lastIndexOf("/")))
        : path.replace(/\/$/, "");
    if (
      !localPath(dir) ||
      (!entries.includes(dir.split("/")[0] + "/") && !children.includes(dir))
    )
      continue;
    if (rootReadme.test(filename) || dir === path || path.endsWith("/"))
      dirs.add(dir);
    else links.add(dir);
  }
  const changed = [...text(diff).matchAll(/^\+\+\+ b\/(.+)$/gm)]
    .map((match) => match[1])
    .filter(localPath);
  const workspace = [
    ...children,
    ...globPaths(manifests)
      .filter((path) => path.endsWith("/package.json"))
      .map((path) => path.slice(0, path.lastIndexOf("/"))),
  ];
  for (const path of packages) {
    if (localPath(path)) dirs.add(path);
    else if (path.endsWith("/*"))
      for (const dir of workspace)
        if (
          dir.startsWith(path.slice(0, -1)) &&
          dir.split("/").length === path.split("/").length
        )
          dirs.add(dir);
  }
  for (const dir of children)
    if (changed.some((path) => path.startsWith(dir + "/"))) dirs.add(dir);
  for (const path of changed) {
    const name = path.split("/").at(-1)!;
    if (path.includes("/") && (manifest.test(name) || rootReadme.test(name)))
      dirs.add(path.slice(0, path.lastIndexOf("/")));
  }
  const limits: string[] = [];
  if (target !== full)
    limits.push(
      `Partial README coverage: only lines 1-${source.split("\n").length} were read.`,
    );
  for (const call of calls) {
    if (call === full) continue;
    const { filepath, dirPath, pattern } = call.parsedArgs;
    const label = filepath ?? dirPath ?? pattern ?? call.toolCall.function.name;
    if (call.status !== "done") limits.push(`Denied or unavailable: ${label}.`);
    if (truncated(call)) limits.push(`Truncated: ${label}.`);
  }
  const evidenceSize = calls.reduce(
    (size, call) =>
      size + (call !== target && call !== diff ? text(call).length : 0),
    0,
  );
  for (const dir of new Set([...dirs, ...links, ...children])) {
    if (!localPath(dir)) continue;
    const listing = calls.find((call) => call.parsedArgs?.dirPath === dir);
    if (listing && listing.status !== "done") continue;
    const names = text(listing).split(/\r?\n/);
    const candidate = [
      ...paths.filter((path) => path.slice(0, path.lastIndexOf("/")) === dir),
      ...names
        .filter((name) => rootReadme.test(name) || manifest.test(name))
        .map((name) => `${dir}/${name}`),
    ].find((path) => !read(path));
    if (listing && !candidate) continue;
    if (
      (evidenceSize >= (contextLength ?? Number.POSITIVE_INFINITY) &&
        calls.some((call) => call.parsedArgs?.filepath?.includes("/"))) ||
      calls.length >= 15
    ) {
      limits.push(
        "Additional workspace evidence was omitted to limit discovery.",
      );
      break;
    }
    if (!listing) return list(dir);
    return request(Names.ReadFile, { filepath: candidate });
  }
  const required = calls.filter((call) => {
    if (call === target) return true;
    if (
      call.toolCall.function.name !== Names.ReadFile ||
      !text(call) ||
      truncated(call)
    )
      return false;
    const path = call.parsedArgs.filepath;
    return (
      manifest.test(path) || dirs.has(path.slice(0, path.lastIndexOf("/")))
    );
  });
  return {
    target: {
      filepath,
      source,
      call: target,
      calls,
      required,
      changed,
      disclosure: limits.join(" "),
    },
  };
}

export const readmeSchema = {
  type: "object",
  required: ["section", "start_line", "end_line", "new_string"],
  properties: {
    section: { type: "string" },
    start_line: { type: "integer", minimum: 0 },
    end_line: { type: "integer", minimum: 0 },
    new_string: { type: "string" },
  },
  additionalProperties: false,
};

export function correctionFocus(target: ReadmeTarget, proposal: unknown) {
  const lines = target.source.split("\n");
  const { start_line, end_line, new_string } = (proposal ?? {}) as Record<
    string,
    unknown
  >;
  if (
    typeof start_line !== "number" ||
    typeof end_line !== "number" ||
    !Number.isInteger(start_line) ||
    !Number.isInteger(end_line) ||
    start_line < 1 ||
    end_line < start_line ||
    end_line > lines.length
  )
    return {
      instruction:
        "The previous proposal did not identify a valid line range. Recheck the numbered source.",
    };
  const selected = lines.slice(start_line - 1, end_line);
  const unchanged =
    typeof new_string === "string" &&
    new_string.trim() === selected.join("\n").trim();
  const reason = unchanged
    ? "copied the original lines unchanged"
    : "did not match a unique passage and heading";
  const heading = lines
    .slice(0, start_line)
    .findLast((line) => /^#{1,6}\s/.test(line));
  const directory = selected
    .join("\n")
    .match(/^\s*cd\s+(?:\.\/)?([\w@./-]+)\s*$/m)?.[1];
  const child =
    directory &&
    target.required.find(
      (call) =>
        call.parsedArgs.filepath.toLowerCase() ===
        `${directory}/readme.md`.toLowerCase(),
    );
  const commands = selected.flatMap((line, i) =>
    /^\s*(?!cd\s)[\w.-]+\s+\S/.test(line) ? [start_line + i] : [],
  );
  const alternatives =
    child && unchanged && commands.length === 1
      ? [
          ...text(child).matchAll(
            /^(?:(?:run|use|execute)|(?:from [\w ./-]+ )?the current [\w -]*command is) +`([\w.-]+ [^`\r\n]+)`/gim,
          ),
        ]
          .map((match) => match[1])
          .filter((value) => !selected.includes(value))
      : [];
  if (alternatives.length) {
    const line = commands[0];
    return {
      instruction: `The previous proposal ${reason}. For ${directory}, choose the correct replacement for line ${line} (${JSON.stringify(lines[line - 1])}) from the documented commands in the child README: ${JSON.stringify(alternatives)}. Return an empty new_string if none applies.`,
      schema: {
        ...readmeSchema,
        properties: {
          section: { type: "string", enum: [heading ?? ""] },
          start_line: { type: "integer", enum: [line] },
          end_line: { type: "integer", enum: [line] },
          new_string: { type: "string", enum: [...alternatives, ""] },
        },
      },
    };
  }
  return {
    instruction: `The previous proposal ${reason}. Recheck the exact heading and range in the numbered source. Return only the changed lines, without unchanged surrounding lines or code fences.`,
  };
}

export function readmeReplacement(source: string, proposal: unknown) {
  if (!proposal || typeof proposal !== "object") return;
  const { section, start_line, end_line, new_string } = proposal as Record<
    string,
    unknown
  >;
  if (section === "" && start_line === 0 && end_line === 0 && new_string === "")
    return null;
  const lines = source.split("\n");
  if (
    typeof start_line !== "number" ||
    !Number.isInteger(start_line) ||
    typeof end_line !== "number" ||
    !Number.isInteger(end_line) ||
    start_line < 1 ||
    end_line < start_line ||
    end_line > lines.length ||
    typeof section !== "string" ||
    typeof new_string !== "string" ||
    !new_string.trim()
  )
    return;
  const heading =
    lines.slice(0, start_line).findLast((line) => /^#{1,6}\s/.test(line)) ?? "";
  if (
    heading.replace(/^#+\s+/, "").trim() !==
      section.replace(/^#+\s+/, "").trim() ||
    lines.slice(start_line, end_line).some((line) => /^#{1,6}\s/.test(line))
  )
    return;
  const old_string = lines
    .slice(start_line - 1, end_line)
    .join("\n")
    .replace(/\r$/, "");
  const replacement = new_string.replace(
    /\r?\n/g,
    source.includes("\r\n") ? "\r\n" : "\n",
  );
  if (uniqueReplacement(source, old_string, replacement))
    return { old_string, new_string: replacement };
}

function uniqueReplacement(source: string, before: unknown, after: unknown) {
  return (
    typeof before === "string" &&
    !!before.trim() &&
    typeof after === "string" &&
    !!after.trim() &&
    before.trim() !== after.trim() &&
    source.includes(before) &&
    source.indexOf(before) === source.lastIndexOf(before) &&
    [
      ...before.matchAll(
        /(?:\]\(|\bsrc=["'])(?:\.\/)?([\w@./-]+)(?=[)"'#\s]|$)/gi,
      ),
    ].every(([, path]) => after.includes(path))
  );
}

export function verifiedReadmeEdit(target: ReadmeTarget, call: ToolCallState) {
  const args = call.parsedArgs;
  if (args?.filepath !== target.filepath) return false;
  const name = call.toolCall.function.name;
  if (name !== Names.SingleFindAndReplace && name !== Names.MultiEdit)
    return false;
  const edits = name === Names.MultiEdit ? args.edits : [args];
  return (
    Array.isArray(edits) &&
    edits.length === 1 &&
    !edits[0]?.replace_all &&
    uniqueReplacement(target.source, edits[0]?.old_string, edits[0]?.new_string)
  );
}

export function assertReadmeApproval(
  getState: () => RootState,
  toolCallId: string,
  filepath: string,
  fileUri: string,
  contents: string,
) {
  if (!rootReadme.test(filepath)) return;
  const approved = findToolCallById(
    getState().session.history,
    toolCallId,
  )?.processedArgs;
  if (
    !approved ||
    approved.fileUri !== fileUri ||
    approved.editingFileContents !== contents
  )
    throw new Error(
      "The README changed after the proposal. Retry the request.",
    );
}
