import { isAbsolute, normalize } from "node:path";

import { BenchmarkTask, Files } from "./tasks";

export function buildRawPrompt(task: BenchmarkTask): string {
  const files = Object.entries(task.files)
    .map(([path, content]) => `=== ${path}\n\`\`\`\n${content}\n\`\`\``)
    .join("\n\n");
  return `${task.prompt}\n\nThe workspace contains these files:\n\n${files}\n\nYou have no tools. For each file you change or create, write a line "=== <path>" followed by a fenced block with its full new content.`;
}

export function parseFileBlocks(reply: string): Files {
  const files: Files = {};
  const blocks = /^=== (.+?)[ \t]*\n```[^\n]*\n([\s\S]*?)^```/gm;
  for (const [, path, content] of reply.matchAll(blocks)) {
    if (!isAbsolute(path) && !normalize(path).startsWith("..")) {
      files[path] = content;
    }
  }
  return files;
}
