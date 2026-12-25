// Design adapted from aaif-goose/goose (Apache-2.0), memory extension and
// chatrecall. Reimplemented in TypeScript for Continue; no goose branding.
import { ToolImpl } from ".";
import { MAX_INJECTED_MEMORY_CHARS } from "../../memory/contextAssembly";
import { detectSecret, getMemoryStore } from "../../memory/memoryStore";
import historyManager from "../../util/history";
import { getOptionalStringArg, getStringArg } from "../parseArgs";

export const rememberFactImpl: ToolImpl = async (args, { ide }) => {
  const fact = getStringArg(args, "fact");
  // Throws MemorySecretError for secret-looking facts: nothing is stored.
  const stored = (await getMemoryStore(ide)).add(fact, "tool");
  return [
    {
      name: "Memory",
      description: "Stored memory fact",
      content: `Remembered (id: ${stored.id}): ${stored.text}`,
    },
  ];
};

export const recallMemoryImpl: ToolImpl = async (args, { ide }) => {
  const query = getOptionalStringArg(args, "query");
  const facts = (await getMemoryStore(ide)).recall(query);
  return [
    {
      name: "Memory",
      description: "Stored memory facts",
      content:
        facts.length === 0
          ? "No matching facts in memory."
          : facts
              .map((fact) => `- [${fact.id}] ${fact.text}`)
              .join("\n")
              .slice(0, MAX_INJECTED_MEMORY_CHARS),
    },
  ];
};

export const forgetFactImpl: ToolImpl = async (args, { ide }) => {
  const id = getStringArg(args, "id");
  const store = await getMemoryStore(ide);
  store.requireEnabled();
  const deleted = store.delete(id);
  return [
    {
      name: "Memory",
      description: "Deleted memory fact",
      content: deleted
        ? `Forgot memory fact ${id}.`
        : `No memory fact with id ${id} exists.`,
    },
  ];
};

export const searchSessionsImpl: ToolImpl = async (args, { ide }) => {
  const query = getStringArg(args, "query");
  const store = await getMemoryStore(ide);
  store.requireEnabled();
  const results = historyManager
    .search(query, 20, store.workspaceKey)
    .filter((result) => !detectSecret(`${result.title} ${result.snippet}`))
    .map((result) => ({
      ...result,
      summary: store.sessionSummary(result.sessionId),
    }));
  return [
    {
      name: "Past sessions",
      description: "Session search results",
      content:
        results.length === 0
          ? `No past sessions match "${query}".`
          : results
              .map(
                (result) =>
                  `- "${result.title}" (${result.matchCount} match${
                    result.matchCount === 1 ? "" : "es"
                  }): ${result.summary ? `${result.summary} ` : ""}${result.snippet}`,
              )
              .join("\n"),
    },
  ];
};
