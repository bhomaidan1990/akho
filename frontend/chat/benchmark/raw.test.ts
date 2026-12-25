import { buildRawPrompt, parseFileBlocks } from "./raw";
import { tasks } from "./tasks";

it("gives the model the task and every fixture file", () => {
  const task = tasks.find(({ id }) => id === "rename-symbol")!;
  const prompt = buildRawPrompt(task);
  expect(prompt).toContain(task.prompt);
  expect(parseFileBlocks(prompt)).toEqual(
    Object.fromEntries(
      Object.entries(task.files).map(([path, content]) => [
        path,
        `${content}\n`,
      ]),
    ),
  );
});

it("ignores paths that leave the workspace", () => {
  const block = (path: string) => `=== ${path}\n\`\`\`js\nx\n\`\`\`\n`;
  const reply = ["../a", "/etc/b", "src/../../c", "src/d.js"]
    .map(block)
    .join("");
  expect(parseFileBlocks(reply)).toEqual({ "src/d.js": "x\n" });
});
