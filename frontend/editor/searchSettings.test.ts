import assert from "node:assert/strict";
import { test } from "node:test";
import { filterSettings } from "./searchSettings.ts";

const item = (text: string) => {
  const hidden = new Set<string>();
  return {
    textContent: text,
    hidden,
    classList: {
      toggle: (name: string, on: boolean) =>
        on ? hidden.add(name) : hidden.delete(name),
    },
  };
};

const block = (heading: string, ...rows: ReturnType<typeof item>[]) => ({
  ...item([heading, ...rows.map((row) => row.textContent)].join(" ")),
  querySelector: () => item(heading),
  querySelectorAll: () => rows,
});

test("counts matching settings and hides blocks without a match", () => {
  const logs = item("Logs");
  const config = item("Config file");
  const general = block("General", logs);
  const advanced = block("Advanced", config);

  assert.equal(filterSettings([general, advanced], "log"), "1 result");
  assert.equal(general.hidden.size, 0);
  assert.equal(advanced.hidden.size, 1);
});

test("a heading match keeps its rows visible", () => {
  const logs = item("Logs");
  const theme = item("Theme");

  assert.equal(
    filterSettings([block("General", logs, theme)], "gener"),
    "2 results",
  );
  assert.equal(logs.hidden.size + theme.hidden.size, 0);
});

test("says when nothing matches and clears with the query", () => {
  const general = block("General", item("Logs"));

  assert.equal(filterSettings([general], "zzz"), "No settings match");
  assert.equal(general.hidden.size, 1);
  assert.equal(filterSettings([general], ""), "");
  assert.equal(general.hidden.size, 0);
});

test("keeps a block whose match is outside its rows", () => {
  const row = item("Timeout");
  const servers = {
    ...block("Model servers", row),
    textContent: "Model servers Ollama Timeout",
  };

  assert.equal(filterSettings([servers], "ollama"), "1 result");
  assert.equal(servers.hidden.size, 0);
  assert.equal(row.hidden.size, 1);
});
