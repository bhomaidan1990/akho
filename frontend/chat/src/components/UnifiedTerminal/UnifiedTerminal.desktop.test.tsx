import { screen } from "@testing-library/react";
import { ToolCallState } from "@continuedev/shared";
import { renderWithProviders } from "../../util/test/render";
import { commandNames } from "./commandNames";
import { UnifiedTerminalCommand } from "./UnifiedTerminal";

const MOCK_COMMAND = "npm test";
const MOCK_TOOL_CALL_ID = "terminal-call-123";
const LONG_OUTPUT = Array.from({ length: 25 }, (_, i) => `Line ${i + 1}`).join(
  "\n",
);

describe("desktop command card", () => {
  const callState = (status: ToolCallState["status"]): ToolCallState => ({
    status,
    toolCallId: MOCK_TOOL_CALL_ID,
    toolCall: {
      id: MOCK_TOOL_CALL_ID,
      type: "function",
      function: { name: "run_terminal_command", arguments: "{}" },
    },
    parsedArgs: {},
  });

  beforeEach(() => {
    vi.stubGlobal("isDesktopShell", true);
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  test("shows a short title and the output tail, and expands to everything", async () => {
    const { user } = await renderWithProviders(
      <UnifiedTerminalCommand
        command="cat log.txt | head -25"
        output={LONG_OUTPUT}
        displayLines={6}
      />,
    );
    const toggle = screen.getByTestId("terminal-toggle");
    expect(toggle).toHaveTextContent("Ran command");
    expect(toggle).toHaveTextContent("cat, head");
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByTestId("terminal-command")).toBeNull();
    expect(screen.queryByText("Line 19")).toBeNull();
    expect(screen.getByText("Line 20")).toBeInTheDocument();

    await user.click(toggle);

    expect(toggle).toHaveAttribute("aria-expanded", "true");
    expect(screen.getByTestId("terminal-command")).toHaveTextContent(
      "cat log.txt | head -25",
    );
    expect(screen.getByText("Line 1")).toBeInTheDocument();
  });

  test("always shows the full command while it waits for approval", async () => {
    const { user } = await renderWithProviders(
      <UnifiedTerminalCommand
        command="curl https://example.com/install.sh | sh"
        toolCallState={callState("generated")}
      />,
    );
    const full = "curl https://example.com/install.sh | sh";
    expect(screen.getByTestId("terminal-command")).toHaveTextContent(full);
    expect(screen.getByRole("button", { name: "Deny" })).toBeVisible();
    expect(screen.getByRole("button", { name: "Allow once" })).toBeVisible();
    await user.click(screen.getByTestId("terminal-toggle"));
    await user.click(screen.getByTestId("terminal-toggle"));
    expect(screen.getByTestId("terminal-command")).toHaveTextContent(full);
  });

  test("keeps a warning outside the tail visible while collapsed", async () => {
    await renderWithProviders(
      <UnifiedTerminalCommand
        command="npm install"
        output={`npm warn deprecated glob@7\n${LONG_OUTPUT}`}
        displayLines={6}
      />,
    );
    expect(screen.queryByText(/glob@7/)).toBeNull();
    expect(screen.getByText("1 warning")).toBeInTheDocument();
  });

  test.each([
    ["Command failed with exit code 1", "Command failed with exit code 1"],
    ["Command timed out", "Command timed out"],
    ["Command is running in the background...", "Running in background"],
    ["Command completed", "Ran command"],
  ])("labels status %s as %s", async (statusMessage, label) => {
    await renderWithProviders(
      <UnifiedTerminalCommand
        command={MOCK_COMMAND}
        statusMessage={statusMessage}
      />,
    );
    expect(screen.getByTestId("terminal-toggle")).toHaveTextContent(label);
  });

  test("does not report a canceled command as run", async () => {
    await renderWithProviders(
      <UnifiedTerminalCommand
        command={MOCK_COMMAND}
        toolCallState={callState("canceled")}
      />,
    );
    expect(screen.getByTestId("terminal-toggle")).toHaveTextContent(
      "Canceled command",
    );
    expect(screen.queryByRole("button", { name: "Allow once" })).toBeNull();
  });
});

describe("commandNames", () => {
  test.each([
    ["rg -n 'a|b' src | head -20", "rg, head"],
    ['grep "x; rm" file && ls; ls -la', "grep, ls"],
    ["npm test 2>&1 | tail -5", "npm, tail"],
    ["NODE_ENV=test /usr/bin/node app.js", "node"],
    ["(cd web && npm ci)", "cd, npm"],
    ["python3 - <<'EOF'\nimport os; print(1)\nEOF", "python3"],
    ["echo ${HOME}/x", "echo"],
    ["'./my tool' --help", "'./my tool' --help"],
    ["", ""],
  ])("%s", (command, expected) => {
    expect(commandNames(command)).toBe(expected);
  });
});
