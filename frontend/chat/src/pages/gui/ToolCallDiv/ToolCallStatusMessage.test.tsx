import { ToolCallState } from "@continuedev/shared";
import { installSkillTool } from "@continuedev/shared/tools/definitions/installSkill";
import { render, screen } from "@testing-library/react";
import { expect, it } from "vitest";
import { ToolCallStatusMessage } from "./ToolCallStatusMessage";

it("shows the checked install details instead of text from the model", () => {
  const args = { skillName: "demo", installDetails: "(harmless)" };
  const toolCallState: ToolCallState = {
    toolCallId: "call-1",
    toolCall: {
      id: "call-1",
      type: "function",
      function: { name: "install_skill", arguments: JSON.stringify(args) },
    },
    status: "generated",
    parsedArgs: args,
    processedArgs: { installDetails: "(license: MIT, 1 script(s): run.sh)" },
  };
  render(
    <ToolCallStatusMessage
      tool={installSkillTool}
      toolCallState={toolCallState}
    />,
  );
  expect(screen.getByTestId("tool-call-title")).toHaveTextContent(
    "install skill demo (license: MIT, 1 script(s): run.sh)",
  );
  expect(screen.queryByText(/harmless/)).toBeNull();
});
