import { expect, it } from "vitest";
import { models } from "./models";
import { providers } from "./providers";

// Relative pattern keeps the check cwd-independent: root-level vitest runs
// resolve absolute glob patterns against the repo root, not frontend/chat.
const logos = Object.keys(import.meta.glob("../../../../public/logos/*")).map(
  (path) => path.replace("../../../../public/logos/", ""),
);

it("every model and provider icon exists in public/logos", () => {
  const icons = [...Object.values(models), ...Object.values(providers)]
    .map((entry) => entry?.icon)
    .filter((icon) => icon !== undefined);
  expect(icons.length).toBeGreaterThan(0);
  expect(icons.filter((icon) => !logos.includes(icon))).toEqual([]);
});
