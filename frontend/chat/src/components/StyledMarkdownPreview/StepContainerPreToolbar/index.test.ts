import { describe, expect, it } from "vitest";
import { codeBlockApplyAction } from "./index";

describe("codeBlockApplyAction", () => {
  it("shows no Apply for a bare code block without a file target without a filepath", () => {
    expect(codeBlockApplyAction({ relativeFilepathUri: null })).toBe("none");
  });

  it("applies only when the named workspace file exists", () => {
    expect(
      codeBlockApplyAction({
        relativeFilepath: "src/app.ts",
        relativeFilepathUri: "file:///workspace/src/app.ts",
        fileExists: true,
      }),
    ).toBe("apply");
  });

  it("offers create file for a named path that does not exist yet", () => {
    expect(
      codeBlockApplyAction({
        relativeFilepath: "src/new.ts",
        relativeFilepathUri: "file:///workspace/src/new.ts",
        fileExists: false,
      }),
    ).toBe("create");
  });

  it("reports an unresolved path instead of a dead Apply button", () => {
    expect(
      codeBlockApplyAction({
        relativeFilepath: "missing/app.ts",
        relativeFilepathUri: null,
        resolutionAttempted: true,
      }),
    ).toBe("unresolved");
  });
});
