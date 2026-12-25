import {
  McpUiResourceCsp,
  McpUiResourceMetaSchema,
  McpUiResourcePermissions,
  PostMessageTransport,
} from "@modelcontextprotocol/ext-apps";

import {
  AppBridge,
  buildAllowAttribute,
} from "@modelcontextprotocol/ext-apps/app-bridge";
import { ToolCallState } from "@continuedev/shared";
import { getToolNameFromMCPServer } from "@continuedev/shared/tools/mcpToolName";
import { generateOpenAIToolCallId } from "@continuedev/shared/tools/systemMessageTools/systemToolUtils";
import { renderContextItems } from "@continuedev/shared/util/messageContent";
import {
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { IdeMessengerContext } from "../../../context/IdeMessenger";
import { useAppDispatch } from "../../../redux/hooks";
import { streamResponseThunk } from "../../../redux/thunks/streamResponse";

const CSP_SOURCE =
  /^(?:(?:https?|wss?):\/\/)?(?:\*\.)?[a-z0-9-]+(?:\.[a-z0-9-]+)*(?::(?:\d+|\*))?(?:\/[a-z0-9._~%/-]*)?$/i;

/**
 * Build a CSP meta tag content string from McpUiResourceCsp configuration.
 * This allows the iframe to make network requests to the specified domains.
 */
export function buildCspMetaContent(csp: McpUiResourceCsp | undefined): string {
  const sources = (domains: string[] | undefined) =>
    (domains ?? []).filter((domain) => CSP_SOURCE.test(domain));
  const resources = sources(csp?.resourceDomains);
  const frames = sources(csp?.frameDomains);

  return [
    ["default-src", "'none'"],
    ["script-src", "'self'", "'unsafe-inline'", "blob:", ...resources],
    ["style-src", "'self'", "'unsafe-inline'", ...resources],
    ["img-src", "'self'", "blob:", "data:", ...resources],
    ["font-src", "'self'", "data:", ...resources],
    ["media-src", "'self'", "blob:", "data:", ...resources],
    ["worker-src", "'self'", "blob:", ...resources],
    [
      "connect-src",
      "'self'",
      "blob:",
      "data:",
      ...sources(csp?.connectDomains),
    ],
    ["frame-src", "blob:", "data:", ...frames],
    ["base-uri", "'self'", ...sources(csp?.baseUriDomains)],
  ]
    .map((directive) => directive.join(" "))
    .join("; ");
}

/**
 * MCP App renderer using AppBridge with a sandboxed iframe.
 * The frame loads mcp-app.html and receives the app HTML by message, so it does
 * not inherit the chat page's content security policy.
 *
 * Handles MCP UI resource metadata:
 * - `permissions`: Sets iframe `allow` attribute (camera, microphone, geolocation, clipboard-write)
 * - `csp`: Passes CSP config to the app via sendSandboxResourceReady
 * - `prefersBorder`: Controls iframe border styling
 *
 * Note on permissions: We properly set the iframe's `allow` attribute based on
 * the MCP resource metadata. However, VS Code's webview runs in a sandboxed
 * Electron context with its own Permissions-Policy that doesn't allow delegating
 * sensitive permissions (microphone, camera, etc.) to nested iframes. This is a
 * VS Code/Electron security limitation that cannot be overridden from extensions.
 */
export function McpAppRenderer({
  toolCallState,
}: {
  toolCallState: ToolCallState;
}) {
  const ideMessenger = useContext(IdeMessengerContext);
  const dispatch = useAppDispatch();
  const iframeRef = useRef<HTMLIFrameElement>(null);
  const writtenFrameRef = useRef<Window | null>(null);
  const documentRef = useRef("");
  const appBridgeRef = useRef<AppBridge | null>(null);
  const [iframeHeight, setIframeHeight] = useState(300);
  const [isInitialized, setIsInitialized] = useState(false);
  const [error, setError] = useState<Error | null>(null);
  const [consent, setConsent] = useState<{
    title: string;
    detail: string;
    answer: (allowed: boolean) => void;
  } | null>(null);
  const consentRef = useRef<((allowed: boolean) => void) | null>(null);
  const toolGroupRef = useRef("");
  toolGroupRef.current = toolCallState.tool?.group ?? "";

  const html = toolCallState.mcpUiState?.content.text;
  const metadata = toolCallState.mcpUiState?.content._meta?.ui;
  const uiMeta = useMemo(
    () => McpUiResourceMetaSchema.safeParse(metadata ?? {}).data,
    [metadata],
  );
  const toolInput = toolCallState.parsedArgs;
  const toolResult = toolCallState.output;

  // Extract metadata from the MCP UI resource
  const csp: McpUiResourceCsp | undefined = uiMeta?.csp;
  const permissions: McpUiResourcePermissions | undefined = uiMeta?.permissions;
  const prefersBorder = uiMeta?.prefersBorder ?? true;

  const [permissionWarningDismissed, setPermissionWarningDismissed] =
    useState(false);

  const restrictedPermissions = useMemo(() => {
    const restricted: string[] = [];
    if (permissions?.microphone) restricted.push("microphone");
    if (permissions?.camera) restricted.push("camera");
    if (permissions?.geolocation) restricted.push("geolocation");
    return restricted;
  }, [permissions]);

  const hasRestrictedPermissions = restrictedPermissions.length > 0;

  const sandboxAttribute = useMemo(() => {
    // SECURITY: Do NOT add 'allow-same-origin' together with 'allow-scripts'.
    // This combination allows untrusted MCP HTML to access the parent webview
    // via window.parent, defeating iframe sandboxing. Communication via
    // PostMessageTransport works without same-origin access.
    const sandboxPermissions = [
      "allow-scripts", // Required for MCP app JavaScript execution
      "allow-forms", // Allow form submissions within the iframe
    ];
    return sandboxPermissions.join(" ");
  }, []);

  const allowAttribute = useMemo(() => {
    const attr = buildAllowAttribute(permissions);
    return attr || undefined;
  }, [permissions]);

  useEffect(() => {
    const requireConsent = async (title: string, detail: string) => {
      const allowed =
        !consentRef.current &&
        (await new Promise<boolean>((resolve) => {
          const answer = (value: boolean) => {
            consentRef.current = null;
            setConsent(null);
            resolve(value);
          };
          consentRef.current = answer;
          setConsent({ title, detail, answer });
        }));
      if (!allowed) throw new Error("The user did not allow this action");
    };

    const bridge = new AppBridge(
      null,
      { name: "Continue", version: "1.0.0" },
      {
        openLinks: {},
        logging: {},
        message: { text: {} },
        updateModelContext: { text: {}, structuredContent: {} },
        serverTools: {},
      },
    );

    bridge.onsizechange = (params: { width?: number; height?: number }) => {
      if (params.height !== undefined) {
        setIframeHeight(Math.min(Math.max(params.height + 20, 100), 800));
      }
    };

    bridge.oninitialized = () => {
      setIsInitialized(true);
    };

    bridge.onopenlink = async (params: { url: string }) => {
      if (params.url) {
        ideMessenger.post("openUrl", params.url);
      }
      return {};
    };

    bridge.onmessage = async (params: { role: string; content: unknown[] }) => {
      const text = params.content
        .filter((item: any) => item.type === "text" && item.text)
        .map((item: any) => item.text)
        .join("\n");

      if (!text) {
        console.warn(
          "[McpAppRenderer] onMessage received with no text content",
        );
        return {};
      }

      await requireConsent("This app wants to send a message", text);

      const editorState = {
        type: "doc",
        content: [
          {
            type: "paragraph",
            content: [{ type: "text", text }],
          },
        ],
      };

      void dispatch(
        streamResponseThunk({
          editorState,
          modifiers: { noContext: true, useCodebase: false },
        }),
      );

      return {};
    };

    bridge.oncalltool = async (params: any) => {
      const args = JSON.stringify(params.arguments ?? {}, null, 2);
      await requireConsent(`This app wants to use ${params.name}`, args);
      const output = await ideMessenger.request("tools/call", {
        toolCall: {
          function: {
            name: getToolNameFromMCPServer(toolGroupRef.current, params.name),
            arguments: args,
          },
          id: generateOpenAIToolCallId(),
          type: "function",
        },
      });
      if (output.status === "error") {
        throw new Error(`Failed to call tool from MCP UI: ${output.error}`);
      }
      return {
        content: output.content.contextItems.map((ci) => ({
          type: "text",
          text: renderContextItems([ci]),
        })),
        isError: false,
      };
    };

    bridge.onlistresources = async () => {
      return { resources: [] };
    };

    bridge.onreadresource = async () => {
      throw new Error("Resource reads not supported in this context");
    };

    bridge.onloggingmessage = (params: {
      level: string;
      logger?: string;
      data: unknown;
    }) => {
      const logFn =
        params.level === "error" || params.level === "critical"
          ? console.error
          : params.level === "warning"
            ? console.warn
            : console.log;
      logFn(
        `[MCP App${params.logger ? ` - ${params.logger}` : ""}]`,
        params.data,
      );

      // If the MCP app reports an error, hide the UI rather than
      // showing broken/confusing content
      if (params.level === "error" || params.level === "critical") {
        setError(new Error(String(params.data)));
      }
    };

    bridge.onupdatemodelcontext = async () => {
      return {};
    };

    appBridgeRef.current = bridge;

    return () => {
      consentRef.current?.(false);
      appBridgeRef.current = null;
      void bridge.close();
    };
  }, [ideMessenger, dispatch]);

  // Connect bridge to iframe when it loads
  const handleIframeLoad = useCallback(async () => {
    const iframe = iframeRef.current;
    const bridge = appBridgeRef.current;
    if (
      !iframe?.contentWindow ||
      !bridge ||
      writtenFrameRef.current === iframe.contentWindow
    ) {
      return;
    }
    writtenFrameRef.current = iframe.contentWindow;

    try {
      const transport = new PostMessageTransport(
        iframe.contentWindow,
        iframe.contentWindow,
      );

      await bridge.connect(transport);
      iframe.contentWindow.postMessage(
        { mcpAppDocument: documentRef.current },
        "*",
      );

      if (html) {
        await bridge.sendSandboxResourceReady({
          html,
          csp,
          permissions,
        });
      }
    } catch (err) {
      console.error("[Continue] Failed to connect bridge to MCP App UI:", err);
      setError(err instanceof Error ? err : new Error(String(err)));
    }
  }, [html, csp, permissions]);

  useEffect(() => {
    const bridge = appBridgeRef.current;
    if (!bridge || !isInitialized || !toolInput) return;
    try {
      bridge.sendToolInput({ arguments: toolInput });
    } catch (err) {
      console.warn("[McpAppRenderer] Failed to send tool input:", err);
      setError(err instanceof Error ? err : new Error(String(err)));
    }
  }, [isInitialized, toolInput]);

  useEffect(() => {
    const bridge = appBridgeRef.current;
    if (!bridge || !isInitialized || !toolResult) return;
    try {
      bridge.sendToolResult({
        content: toolResult.map((o) => ({
          type: "text" as const,
          text: o.content,
        })),
      });
    } catch (err) {
      console.warn("[McpAppRenderer] Failed to send tool result:", err);
      setError(err instanceof Error ? err : new Error(String(err)));
    }
  }, [isInitialized, toolResult]);

  if (!toolCallState.mcpUiState || !html || !uiMeta) {
    return null;
  }

  if (error) {
    return null;
  }

  const cspMetaContent = buildCspMetaContent(csp);

  documentRef.current = `<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8">
  <meta http-equiv="Content-Security-Policy" content="${cspMetaContent}">
  <style>
    html, body {
      margin: 0;
      padding: 0;
    }
    /* Minimal scrollbar styling */
    ::-webkit-scrollbar {
      width: 8px;
      height: 8px;
    }
    ::-webkit-scrollbar-track {
      background: transparent;
    }
    ::-webkit-scrollbar-thumb {
      background: rgba(128, 128, 128, 0.4);
      border-radius: 4px;
    }
    ::-webkit-scrollbar-thumb:hover {
      background: rgba(128, 128, 128, 0.6);
    }
    ::-webkit-scrollbar-corner {
      background: transparent;
    }
    /* Firefox */
    html {
      scrollbar-width: thin;
      scrollbar-color: rgba(128, 128, 128, 0.4) transparent;
    }
  </style>
</head>
<body>
${html}
</body>
</html>`;

  return (
    <div style={{ position: "relative", width: "100%" }}>
      <iframe
        ref={iframeRef}
        src="./mcp-app.html"
        sandbox={sandboxAttribute}
        allow={allowAttribute}
        onLoad={handleIframeLoad}
        className={`w-full bg-input ${
          prefersBorder ? "rounded border border-input" : "border-none"
        }`}
        style={{ height: iframeHeight }}
        title={`MCP App - ${toolCallState.toolCall.function.name}`}
      />

      {consent && (
        <div
          role="alertdialog"
          aria-label={consent.title}
          className="mt-2 rounded border border-input bg-input p-3 text-sm"
        >
          <p className="mb-2 font-medium text-foreground">{consent.title}</p>
          <pre className="mb-3 max-h-40 overflow-auto whitespace-pre-wrap break-words text-xs text-description">
            {consent.detail}
          </pre>
          <div className="flex justify-end gap-2">
            <button
              type="button"
              className="review-button"
              data-outcome="reject"
              data-bordered="true"
              onClick={() => consent.answer(false)}
            >
              Deny
            </button>
            <button
              type="button"
              className="review-button"
              data-outcome="accept"
              data-bordered="true"
              onClick={() => consent.answer(true)}
            >
              Allow once
            </button>
          </div>
        </div>
      )}

      {hasRestrictedPermissions && !permissionWarningDismissed && (
        <div
          className={`absolute inset-0 z-10 flex flex-col items-center justify-center bg-black/85 p-5 ${
            prefersBorder ? "rounded" : ""
          }`}
        >
          <div className="max-w-[25rem] text-center">
            <div className="mb-3 text-2xl">⚠️</div>
            <p className="mb-2 text-sm font-medium text-foreground">
              Limited Functionality
            </p>
            <p className="mb-4 text-xs leading-relaxed text-description">
              This app requires{" "}
              <strong className="text-foreground">
                {restrictedPermissions.join(", ")}
              </strong>{" "}
              access, which is not currently supported. Some features may not
              work.
            </p>
            <button
              onClick={() => setPermissionWarningDismissed(true)}
              className="cursor-pointer rounded border-none bg-primary px-4 py-2 text-xs font-medium text-primary-foreground hover:bg-primary-hover"
            >
              Continue Anyway
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
