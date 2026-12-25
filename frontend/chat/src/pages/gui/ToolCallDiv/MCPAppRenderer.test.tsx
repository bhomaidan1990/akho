import { act, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { MockIdeMessenger } from "../../../context/MockIdeMessenger";
import { createMockStore } from "../../../util/test/mockStore";
import { renderWithProviders } from "../../../util/test/render";
import { buildCspMetaContent, McpAppRenderer } from "./MCPAppRenderer";

const { bridges } = vi.hoisted(() => ({ bridges: [] as any[] }));

vi.mock("@modelcontextprotocol/ext-apps/app-bridge", () => ({
  buildAllowAttribute: () => "",
  AppBridge: class {
    close = vi.fn(async () => {});
    connect = vi.fn(async () => {});
    sendSandboxResourceReady = vi.fn(async () => {});
    constructor() {
      bridges.push(this);
    }
  },
}));
const state = (group: string) =>
  ({
    toolCall: { id: "1", function: { name: "app", arguments: "{}" } },
    tool: { group },
    mcpUiState: { content: { text: "<p>app</p>" } },
  }) as any;

async function setup() {
  const messenger = new MockIdeMessenger();
  messenger.responses["tools/call"] = { contextItems: [] } as any;
  const store = createMockStore();
  const request = vi.spyOn(messenger, "request");
  const view = await renderWithProviders(
    <McpAppRenderer toolCallState={state("first")} />,
    { mockIdeMessenger: messenger, store: store as any },
  );
  request.mockClear();
  const toolCalls = () =>
    request.mock.calls.filter(([type]) => type === "tools/call");
  const sentMessages = () =>
    store
      .getActions()
      .filter(({ type }) => type === "chat/streamResponse/pending").length;
  return { ...view, sentMessages, toolCalls, bridge: bridges.at(-1) };
}

const message = { role: "user", content: [{ type: "text", text: "Do it" }] };

beforeEach(() => {
  bridges.length = 0;
});

describe("McpAppRenderer consent", () => {
  it("sends an app message only after the user allows it", async () => {
    const { bridge, user, sentMessages } = await setup();
    let sent!: Promise<unknown>;
    act(() => {
      sent = bridge.onmessage(message);
    });
    expect(await screen.findByText("Do it")).toBeInTheDocument();
    expect(sentMessages()).toBe(0);
    await user.click(screen.getByText("Allow once"));
    await sent;
    expect(sentMessages()).toBe(1);
    expect(screen.queryByRole("alertdialog")).toBeNull();
  });

  it("neither sends a message nor calls a tool when denied", async () => {
    const { bridge, user, toolCalls, sentMessages } = await setup();
    for (const ask of [
      () => bridge.onmessage(message),
      () => bridge.oncalltool({ name: "wipe", arguments: { all: true } }),
    ]) {
      let result!: Promise<unknown>;
      act(() => {
        result = expect(ask()).rejects.toThrow(/did not allow/);
      });
      await user.click(await screen.findByText("Deny"));
      await result;
    }
    expect(sentMessages()).toBe(0);
    expect(toolCalls()).toEqual([]);
  });

  it("calls the tool of the current group and refuses a second request meanwhile", async () => {
    const { bridge, user, toolCalls, rerender } = await setup();
    rerender(<McpAppRenderer toolCallState={state("second")} />);
    let called!: Promise<unknown>;
    act(() => {
      called = bridge.oncalltool({ name: "look", arguments: {} });
    });
    await expect(bridge.onmessage(message)).rejects.toThrow(/did not allow/);
    await user.click(await screen.findByText("Allow once"));
    await called;
    const [[, data]] = toolCalls() as any;
    expect(data.toolCall.function.name).toContain("second");
  });

  it("denies a waiting request and closes the bridge on unmount", async () => {
    const { bridge, unmount } = await setup();
    let result!: Promise<unknown>;
    act(() => {
      result = expect(bridge.onmessage(message)).rejects.toThrow();
    });
    unmount();
    await result;
    expect(bridge.close).toHaveBeenCalledTimes(1);
  });
});

describe("McpAppRenderer frame", () => {
  it("connects once and then sends the app document to the frame", async () => {
    const { bridge } = await setup();
    const frame = screen.getByTitle("MCP App - app") as HTMLIFrameElement;
    const post = vi.spyOn(frame.contentWindow!, "postMessage");

    await act(async () => {
      frame.dispatchEvent(new Event("load"));
      frame.dispatchEvent(new Event("load"));
    });

    expect(frame.getAttribute("src")).toBe("./mcp-app.html");
    expect(frame.getAttribute("sandbox")).not.toContain("allow-same-origin");
    expect(post).toHaveBeenCalledTimes(1);
    expect(post.mock.calls[0][0]).toEqual({
      mcpAppDocument: expect.stringContaining("<p>app</p>"),
    });
    expect(bridge.connect).toHaveBeenCalledTimes(1);
  });
});

describe("buildCspMetaContent", () => {
  const directives = (csp: any) =>
    Object.fromEntries(
      buildCspMetaContent(csp)
        .split("; ")
        .map((part) => {
          const [name, ...sources] = part.split(" ");
          return [name, sources];
        }),
    );

  it("keeps resource and connect domains apart and never allows eval", () => {
    const csp = directives({
      resourceDomains: ["https://*.cdn.com"],
      connectDomains: ["wss://api.example.com:8443"],
    });
    expect(csp["script-src"]).toContain("https://*.cdn.com");
    expect(csp["script-src"]).not.toContain("wss://api.example.com:8443");
    expect(csp["connect-src"]).toContain("wss://api.example.com:8443");
    expect(csp["connect-src"]).not.toContain("https://*.cdn.com");
    expect(buildCspMetaContent(undefined)).not.toContain("unsafe-eval");
  });

  it.each([
    "*",
    "https:",
    "'unsafe-eval'",
    "a.com; script-src *",
    'a.com"><script>',
    "javascript:alert(1)",
  ])("drops the source %s", (domain) => {
    expect(
      buildCspMetaContent({
        resourceDomains: [domain],
        connectDomains: [domain],
        frameDomains: [domain],
        baseUriDomains: [domain],
      }),
    ).toBe(buildCspMetaContent(undefined));
  });
});
