import { expect, it } from "vitest";
// @ts-ignore raw text import of the Vite config
import configText from "../vite.config.ts?raw";

it("does not size-split Mermaid into circular chunks", () => {
  // Bounded splitting cut Mermaid internal modules into circular chunks.
  // A chunk then called the shared name helper before its defining chunk
  // had run, so every diagram in the built app failed with
  // "n is not a function". Mermaid must stay in a single chunk.
  const start = configText.indexOf('name: "mermaid"');
  expect(start).toBeGreaterThan(-1);
  const group = configText.slice(start, configText.indexOf("},", start));
  expect(group).not.toContain("maxSize");
});
