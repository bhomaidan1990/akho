import Mustache from "mustache";
import { describe, expect, test } from "vitest";

import { lsTool } from "@continuedev/shared/tools/definitions/ls";

describe("ls display titles", () => {
  test("omitted dirPath renders the workspace root default, not blank", () => {
    expect(Mustache.render(lsTool.wouldLikeTo ?? "", {})).toBe(
      "list files in . (workspace root)",
    );
    expect(Mustache.render(lsTool.isCurrently ?? "", {})).toBe(
      "listing files in . (workspace root)",
    );
    expect(Mustache.render(lsTool.hasAlready ?? "", {})).toBe(
      "listed files in . (workspace root)",
    );
  });

  test("explicit dirPath renders as given", () => {
    expect(
      Mustache.render(lsTool.hasAlready ?? "", { dirPath: "backend" }),
    ).toBe("listed files in backend");
    expect(Mustache.render(lsTool.hasAlready ?? "", { dirPath: "." })).toBe(
      "listed files in .",
    );
  });
});
