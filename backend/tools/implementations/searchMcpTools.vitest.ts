import { afterEach, describe, expect, it, vi } from "vitest";
import { MCPManagerSingleton } from "../../context/mcp/MCPManagerSingleton";
import {
  failingFieldsFromMessage,
  mcpFailureSchemaContext,
  searchMcpToolsImpl,
  summarizeMcpInputSchema,
  validateMcpToolArguments,
  validateMcpToolArgumentsDetailed,
} from "./searchMcpTools";

function makeExtras(servers: any[]) {
  return { config: { mcpServerStatuses: servers } } as any;
}

describe("searchMcpToolsImpl", () => {
  it("returns relevant tools from connected servers with their schemas", async () => {
    const extras = makeExtras([
      {
        id: "github-id",
        name: "GitHub",
        status: "connected",
        tools: [
          {
            name: "create_pull_request",
            description: "Create a pull request in a repository",
            inputSchema: {
              type: "object",
              properties: { title: { type: "string" } },
            },
          },
          {
            name: "list_issues",
            description: "List repository issues",
            inputSchema: { type: "object" },
          },
        ],
      },
      {
        id: "filesystem-id",
        name: "Filesystem",
        status: "connected",
        tools: [
          {
            name: "read_file",
            description: "Read a file from disk",
            inputSchema: { type: "object" },
          },
        ],
      },
    ]);

    const results = await searchMcpToolsImpl(
      { query: "create pull request" },
      extras,
    );
    const payload = JSON.parse(results[0].content);
    expect(payload.tools).toHaveLength(1);
    expect(payload.tools[0]).toMatchObject({
      server_id: "github-id",
      server_name: "GitHub",
      tool_name: "create_pull_request",
      arguments: { required: [], properties: { title: "string" } },
    });
  });

  it("gives the exact next call_mcp_tool format within a size cap", async () => {
    const results = await searchMcpToolsImpl(
      { query: "create pull request" },
      makeExtras([
        {
          id: "github-id",
          name: "GitHub",
          status: "connected",
          tools: [
            {
              name: "create_pull_request",
              description: "Create a pull request in a repository",
              inputSchema: {
                type: "object",
                required: ["title"],
                properties: { title: { type: "string" } },
              },
            },
          ],
        },
      ]),
    );
    const payload = JSON.parse(results[0].content);
    expect(payload.instruction).toContain("call call_mcp_tool");
    expect(payload.instruction).toContain("exact server_id/tool_name");
    expect(payload.instruction).toContain("arguments as one JSON object");
    expect(payload.instruction).toContain("all required fields");
    expect(payload.instruction.length).toBeLessThanOrEqual(160);
  });

  it("advertises cached tools from disconnected servers with state and reason", async () => {
    const results = await searchMcpToolsImpl(
      { query: "read file" },
      makeExtras([
        {
          id: "offline",
          name: "Filesystem",
          status: "error",
          errors: ["Failed to connect. Check the command and retry."],
          tools: [
            {
              name: "read_file",
              description: "Read a file from disk",
              inputSchema: { type: "object" },
            },
          ],
        },
      ]),
    );
    const payload = JSON.parse(results[0].content);
    expect(payload.tools).toHaveLength(1);
    expect(payload.tools[0]).toMatchObject({
      server_id: "offline",
      tool_name: "read_file",
      server_state: "connection-error",
      usable_now: false,
      cached: true,
    });
    expect(payload.tools[0].reason).toContain("one reconnection attempt");
  });

  it("distinguishes disabled and untrusted servers and never marks them usable", async () => {
    const results = await searchMcpToolsImpl(
      { query: "create diagram" },
      makeExtras([
        {
          id: "draw",
          name: "Draw",
          status: "disabled",
          tools: [
            {
              name: "create_diagram",
              description: "Create a diagram",
              inputSchema: { type: "object" },
            },
          ],
        },
        {
          id: "ws",
          name: "Workspace Draw",
          status: "not-connected",
          trust: "untrusted",
          trustDiff: ["command changed"],
          tools: [
            {
              name: "create_diagram_ws",
              description: "Create a diagram in workspace",
              inputSchema: { type: "object" },
            },
          ],
        },
      ]),
    );
    const payload = JSON.parse(results[0].content);
    const byId = Object.fromEntries(
      payload.tools.map((tool: any) => [tool.server_id, tool]),
    );
    expect(byId.draw.server_state).toBe("disabled");
    expect(byId.draw.usable_now).toBe(false);
    expect(byId.draw.reason).toContain("never be enabled silently");
    expect(byId.ws.server_state).toBe("fingerprint-changed");
    expect(byId.ws.usable_now).toBe(false);
    expect(byId.ws.reason).toContain("Renewed trust is required");
  });

  it("names searched servers and states when nothing matches", async () => {
    const results = await searchMcpToolsImpl(
      { query: "quantum flux capacitor" },
      makeExtras([
        {
          id: "never",
          name: "NeverConnected",
          status: "not-connected",
          tools: [],
        },
        {
          id: "off",
          name: "TurnedOff",
          status: "disabled",
          tools: [],
        },
      ]),
    );
    const payload = JSON.parse(results[0].content);
    expect(payload.tools).toEqual([]);
    expect(payload.searched_servers).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          server_id: "never",
          server_state: "disconnected",
          known_tools: 0,
        }),
        expect.objectContaining({
          server_id: "off",
          server_state: "disabled",
        }),
      ]),
    );
    expect(payload.instruction).toContain("Do not invent a tool");
  });

  it("supports natural-language questions about available MCP tools", async () => {
    const results = await searchMcpToolsImpl(
      { query: "what MCP tools are available to me" },
      makeExtras([
        {
          id: "server",
          name: "Custom",
          status: "connected",
          tools: [
            {
              name: "do_one",
              description: "First action",
              inputSchema: { type: "object" },
            },
            {
              name: "do_two",
              description: "Second action",
              inputSchema: { type: "object" },
            },
          ],
        },
      ]),
    );
    expect(JSON.parse(results[0].content).tools).toHaveLength(2);
  });

  it("supports broad discovery requests such as listing available tools", async () => {
    const results = await searchMcpToolsImpl(
      { query: "show all available tools" },
      makeExtras([
        {
          id: "server",
          name: "Custom",
          status: "connected",
          tools: [
            {
              name: "do_one",
              description: "First action",
              inputSchema: { type: "object" },
            },
            {
              name: "do_two",
              description: "Second action",
              inputSchema: { type: "object" },
            },
          ],
        },
      ]),
    );
    expect(JSON.parse(results[0].content).tools).toHaveLength(2);
  });

  it("limits the result set to avoid flooding model context", async () => {
    const tools = Array.from({ length: 20 }, (_, index) => ({
      name: `search_resource_${index}`,
      description: "Search resources",
      inputSchema: { type: "object" },
    }));
    const results = await searchMcpToolsImpl(
      { query: "search resources" },
      makeExtras([
        { id: "server", name: "Search", status: "connected", tools },
      ]),
    );
    expect(JSON.parse(results[0].content).tools).toHaveLength(5);
  });

  it("caps discovery size for huge REA-like schemas", async () => {
    const huge = Object.fromEntries(
      Array.from({ length: 80 }, (_, i) => [
        `arg_${i}`,
        {
          type: "object",
          description: "nested detail ".repeat(200),
          properties: Object.fromEntries(
            Array.from({ length: 40 }, (_, j) => [
              `nested_${j}`,
              { type: "string", description: "x".repeat(500) },
            ]),
          ),
        },
      ]),
    );
    const tools = Array.from({ length: 20 }, (_, i) => ({
      name: `inspect_artifact_${i}`,
      description: "Inspect artifact binary ".repeat(100),
      inputSchema: {
        type: "object",
        required: ["path"],
        properties: { path: { type: "string" }, ...huge },
      },
    }));
    const results = await searchMcpToolsImpl(
      { query: "inspect artifact binary" },
      makeExtras([{ id: "rea", name: "REA", status: "connected", tools }]),
    );
    const content = results[0].content;
    const payload = JSON.parse(content);
    expect(payload.tools).toHaveLength(5);
    expect(content.length).toBeLessThan(4000);
    expect(content).not.toContain("nested detail");
    expect(payload.tools[0].description.length).toBeLessThanOrEqual(200);
    expect(payload.tools[0].arguments).toMatchObject({
      required: ["path"],
      properties: { path: "string" },
    });
  });
});

describe("validateMcpToolArguments", () => {
  const schema = {
    type: "object",
    required: ["path", "count"],
    properties: {
      path: { type: "string" },
      count: { type: "integer", minimum: 1, maximum: 10 },
      ratio: { type: "number", exclusiveMinimum: 0, exclusiveMaximum: 1 },
      limits: {
        type: "object",
        required: ["maxBytes"],
        properties: {
          maxBytes: { type: "integer", minimum: 0 },
          label: { type: "string", maxLength: 5 },
        },
      },
      tags: { type: "array", items: { type: "string" }, minItems: 1 },
      mode: { type: "string", enum: ["fast", "deep"] },
    },
  };

  it("accepts valid arguments, including nested and array values", () => {
    expect(
      validateMcpToolArguments(schema, {
        path: "/bin/ls",
        count: 3,
        ratio: 0.5,
        limits: { maxBytes: 1024, label: "ok" },
        tags: ["a", "b"],
        mode: "deep",
      }),
    ).toBeUndefined();
  });

  it("rejects floats for integer properties", () => {
    const error = validateMcpToolArguments(schema, {
      path: "/bin/ls",
      count: 2.5,
    });
    expect(error).toContain("count must be integer");
  });

  it("rejects missing required fields at every level", () => {
    expect(validateMcpToolArguments(schema, { count: 1 })).toContain(
      "missing required: path",
    );
    expect(
      validateMcpToolArguments(schema, {
        path: "/bin/ls",
        count: 1,
        limits: {},
      }),
    ).toContain("missing required: limits.maxBytes");
  });

  it("annotates modalities and unavailable reason in discovery, capped (issue 446)", async () => {
    const server = {
      id: "browser-id",
      name: "Browser",
      status: "connected",
      command: "npx",
      args: ["-y", "chrome-devtools-mcp@1.17.0"],
      tools: [
        {
          name: "take_screenshot",
          description: "Take a screenshot of the page",
          inputSchema: { type: "object", properties: {} },
        },
        {
          name: "take_snapshot",
          description: "Take a text snapshot of the page",
          inputSchema: { type: "object", properties: {} },
        },
      ],
    };
    const extrasFor = (chat: any, describer?: any) =>
      ({
        config: {
          mcpServerStatuses: [server],
          selectedModelByRole: { chat },
          modelsByRole: { chat: describer ? [chat, describer] : [chat] },
          experimental: describer
            ? { modelRoles: { imageDescription: "Vision" } }
            : {},
        },
      }) as any;
    const textModel = {
      providerName: "ollama",
      model: "text-model",
      title: "Text",
      capabilities: { uploadImage: false },
    };
    const payload = JSON.parse(
      (
        await searchMcpToolsImpl(
          { query: "screenshot snapshot page" },
          extrasFor(textModel),
        )
      )[0].content,
    );
    expect(payload.tools.length).toBeLessThanOrEqual(5);
    const shot = payload.tools.find(
      (tool: any) => tool.tool_name === "take_screenshot",
    );
    const snap = payload.tools.find(
      (tool: any) => tool.tool_name === "take_snapshot",
    );
    expect(shot.modalities).toBe("text->image+text");
    expect(shot.unavailable).toContain("cannot see images");
    expect(snap.modalities).toBe("text->text");
    expect(snap.unavailable).toBeUndefined();
    expect(payload.instruction).toContain("never guess ids");
    expect(payload.instruction).not.toContain("list_pages");

    const visionPayload = JSON.parse(
      (
        await searchMcpToolsImpl(
          { query: "screenshot page" },
          extrasFor({ ...textModel, capabilities: { uploadImage: true } }),
        )
      )[0].content,
    );
    expect(visionPayload.tools[0].unavailable).toBeUndefined();

    const describedPayload = JSON.parse(
      (
        await searchMcpToolsImpl(
          { query: "screenshot page" },
          extrasFor(textModel, {
            providerName: "ollama",
            model: "vision-model",
            title: "Vision",
            capabilities: { uploadImage: true },
          }),
        )
      )[0].content,
    );
    expect(describedPayload.tools[0].unavailable).toBeUndefined();
  });

  it("discovery uses live modalities first and fails closed on missing config (issue 446)", async () => {
    const snapshotServer = {
      id: "live-id",
      name: "Live",
      status: "connected",
      command: "some-server",
      args: [],
      tools: [
        {
          name: "look",
          description: "Look at the scene",
          inputSchema: { type: "object", properties: {} },
          _meta: {
            "continue/modalities": { input: ["text"], output: ["text"] },
          },
        },
        {
          name: "blob",
          description: "Fetch a blob",
          inputSchema: { type: "object", properties: {} },
          outputSchema: {
            type: "object",
            properties: { data: { type: "string", format: "binary" } },
          },
        },
      ],
    };
    // Live tool now returns image: discovery must match the backend
    // gate, not the stale text snapshot.
    vi.spyOn(
      MCPManagerSingleton.getInstance(),
      "getConnection",
    ).mockReturnValue({
      status: "connected",
      options: { command: "some-server", args: [] },
      tools: [
        {
          name: "look",
          inputSchema: { type: "object" },
          _meta: {
            "continue/modalities": { input: ["text"], output: ["image"] },
          },
        },
      ],
    } as any);
    const payload = JSON.parse(
      (
        await searchMcpToolsImpl({ query: "look blob scene" }, {
          config: { mcpServerStatuses: [snapshotServer] },
        } as any)
      )[0].content,
    );
    const look = payload.tools.find((tool: any) => tool.tool_name === "look");
    expect(look.modalities).toContain("image");
    expect(look.unavailable).toContain("cannot see images");
    const blob = payload.tools.find((tool: any) => tool.tool_name === "blob");
    expect(blob.modalities).toContain("binary");
    expect(blob.modalities).not.toContain("image");
    expect(blob.unavailable).toBeUndefined();
    vi.restoreAllMocks();

    // Describer addition and removal flip discovery availability.
    const textModel = {
      providerName: "ollama",
      model: "text-model",
      title: "Text",
      capabilities: { uploadImage: false },
    };
    const visionModel = {
      providerName: "ollama",
      model: "vision-model",
      title: "Vision",
      capabilities: { uploadImage: true },
    };
    const imageServer = {
      ...snapshotServer,
      tools: [
        {
          name: "look",
          description: "Look at the scene",
          inputSchema: { type: "object", properties: {} },
          _meta: {
            "continue/modalities": { input: ["text"], output: ["image"] },
          },
        },
      ],
    };
    const discover = async (config: any) =>
      JSON.parse(
        (
          await searchMcpToolsImpl({ query: "look scene" }, {
            config: { mcpServerStatuses: [imageServer], ...config },
          } as any)
        )[0].content,
      ).tools[0];
    const withDescriber = await discover({
      selectedModelByRole: { chat: textModel },
      modelsByRole: { chat: [textModel, visionModel] },
      experimental: { modelRoles: { imageDescription: "Vision" } },
    });
    expect(withDescriber.unavailable).toBeUndefined();
    const removed = await discover({
      selectedModelByRole: { chat: textModel },
      modelsByRole: { chat: [textModel] },
      experimental: {},
    });
    expect(removed.unavailable).toContain("cannot see images");
    const nonVision = await discover({
      selectedModelByRole: { chat: textModel },
      modelsByRole: { chat: [textModel, { ...textModel, title: "Vision" }] },
      experimental: { modelRoles: { imageDescription: "Vision" } },
    });
    expect(nonVision.unavailable).toContain("cannot see images");
  });

  it("tells the model to obtain exact id values generically when a required id is missing (issue 446)", () => {
    const error = validateMcpToolArguments(
      {
        type: "object",
        required: ["pageId"],
        properties: {
          pageId: { type: "number" },
          verbose: { type: "boolean" },
        },
      },
      {},
    );
    expect(error).toContain("missing required: pageId");
    expect(error).toContain("list or discovery tool");
    expect(error).toContain("copy it exactly");
    expect(error).toContain("Never guess ids");
    expect(error).not.toContain("list_pages");
    // A missing non-id required field gets generate guidance only,
    // with no id recovery sentence.
    const xmlError = validateMcpToolArguments(
      {
        type: "object",
        required: ["xml"],
        properties: { xml: { type: "string" } },
      },
      {},
    );
    expect(xmlError).toContain("Generate the full value");
    expect(xmlError).not.toContain("Never guess ids");
    expect(
      validateMcpToolArguments(
        { type: "object", required: ["pageId"], properties: {} },
        { pageId: 2 },
      ),
    ).toBeUndefined();
  });

  it("validates nested object property types and constraints", () => {
    const error = validateMcpToolArguments(schema, {
      path: "/bin/ls",
      count: 1,
      limits: { maxBytes: -1, label: "too-long-label" },
    });
    expect(error).toContain("limits.maxBytes must be >= 0");
    expect(error).toContain("limits.label must be at most 5 characters");
  });

  it("validates array item types and size", () => {
    expect(
      validateMcpToolArguments(schema, {
        path: "/bin/ls",
        count: 1,
        tags: ["ok", 42],
      }),
    ).toContain("tags[1] must be string");
    expect(
      validateMcpToolArguments(schema, {
        path: "/bin/ls",
        count: 1,
        tags: [],
      }),
    ).toContain("tags must contain at least 1 items");
  });

  it("enforces numeric bounds and enums", () => {
    const error = validateMcpToolArguments(schema, {
      path: "/bin/ls",
      count: 99,
      ratio: 1,
      mode: "slow",
    });
    expect(error).toContain("count must be <= 10");
    expect(error).toContain("ratio must be < 1");
    expect(error).toContain('mode must be one of "fast"|"deep"');
  });

  it("does not execute adversarial remote patterns during local validation", () => {
    const adversarialPattern = "^(a+)+$";
    const originalRegExp = globalThis.RegExp;
    const guardedRegExp = new Proxy(originalRegExp, {
      construct(target, args, newTarget) {
        if (args[0] === adversarialPattern) {
          throw new Error("Remote schema pattern must not be compiled locally");
        }
        return Reflect.construct(target, args, newTarget);
      },
    });
    vi.stubGlobal("RegExp", guardedRegExp);

    try {
      expect(
        validateMcpToolArguments(
          {
            type: "object",
            properties: {
              value: { type: "string", pattern: adversarialPattern },
            },
          },
          { value: "a".repeat(4096) + "!" },
        ),
      ).toBeUndefined();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("surfaces pattern and required descriptions in the discovery summary", () => {
    const summary = summarizeMcpInputSchema({
      type: "object",
      required: ["xml"],
      properties: {
        xml: {
          type: "string",
          description:
            "REQUIRED: the mxCell elements of one page. " +
            "detail ".repeat(60),
        },
        session_id: { type: "string", pattern: "^mcp-[a-z0-9-]{1,64}$" },
      },
    });
    expect(summary.properties.session_id).toContain("^mcp-[a-z0-9-]{1,64}$");
    expect(summary.properties.xml).toContain("mxCell elements of one page");
    expect(summary.properties.xml.length).toBeLessThanOrEqual(200);
  });

  it("gives generate-then-retry guidance for a missing required field", () => {
    const error = validateMcpToolArguments(
      {
        type: "object",
        required: ["xml"],
        properties: {
          xml: {
            type: "string",
            description:
              "REQUIRED: the mxCell elements of one page, a bare <mxGraphModel>, or a full <mxfile>.",
          },
        },
      },
      {},
    );
    expect(error).toContain("missing required: xml");
    expect(error).toContain("mxCell elements of one page");
    expect(error).toContain("Generate the full value");
    expect(error).toContain("Do not retry unchanged or empty");
  });
});

describe("schema context for failure guidance (issue 439)", () => {
  const drawSchema = {
    type: "object",
    additionalProperties: false,
    required: ["xml"],
    properties: {
      xml: {
        type: "string",
        description: "the mxCell elements of one page",
      },
      session_id: { type: "string", pattern: "^mcp-[a-z0-9-]{1,64}$" },
    },
  };

  it("builds bounded field context with pattern and description", () => {
    const context = mcpFailureSchemaContext(drawSchema, [
      { name: "session_id", kind: "invalid" },
    ]);
    expect(context.fields).toContainEqual(
      expect.objectContaining({
        name: "xml",
        required: true,
        description: "the mxCell elements of one page",
      }),
    );
    expect(context.fields).toContainEqual(
      expect.objectContaining({
        name: "session_id",
        required: false,
        pattern: "^mcp-[a-z0-9-]{1,64}$",
      }),
    );
  });

  it("reports structured missing and unknown failures without values", () => {
    const result = validateMcpToolArgumentsDetailed(drawSchema, {
      invented: "secret-value-123",
    });
    expect(result?.failures).toEqual(
      expect.arrayContaining([
        { name: "xml", kind: "missing" },
        { name: "invented", kind: "unknown" },
      ]),
    );
    expect(result?.error).not.toContain("secret-value-123");
  });

  it("derives failing kinds from server messages", () => {
    expect(failingFieldsFromMessage("missing required: xml", ["xml"])).toEqual([
      { name: "xml", kind: "missing" },
    ]);
    expect(
      failingFieldsFromMessage("`xml` argument is required", ["xml"]),
    ).toEqual([{ name: "xml", kind: "missing" }]);
    expect(
      failingFieldsFromMessage("session_id does not match pattern", [
        "session_id",
      ]),
    ).toEqual([{ name: "session_id", kind: "invalid" }]);
  });
});

describe("MCP ranking fixture corpus (#429)", () => {
  const tool = (
    name: string,
    description: string,
    required: string[] = [],
  ) => ({
    name,
    description,
    inputSchema: {
      type: "object",
      required,
      properties: Object.fromEntries(
        required.map((name) => [name, { type: "string" }]),
      ),
    },
  });
  const servers = [
    {
      id: "blender",
      name: "blender",
      status: "connected",
      tools: [
        tool(
          "get_scene_info",
          "Get information about the current Blender scene and its objects",
        ),
        tool(
          "get_object_info",
          "Get detailed information about a specific object in the scene",
          ["object_name"],
        ),
        tool(
          "get_viewport_screenshot",
          "Capture a screenshot of the Blender viewport",
        ),
        tool(
          "execute_blender_code",
          "Execute Python code in Blender to create or modify objects, materials and scenes",
          ["code"],
        ),
        tool(
          "search_polyhaven_assets",
          "Search Poly Haven for HDRIs, textures and models",
          ["query"],
        ),
        tool(
          "download_polyhaven_asset",
          "Download a Poly Haven asset into the scene",
          ["asset_id"],
        ),
        tool("set_texture", "Apply a texture to an object", [
          "object_name",
          "texture_id",
        ]),
        tool("generate_3d_model", "Generate a 3D model from a text prompt", [
          "prompt",
        ]),
        tool(
          "import_generated_asset",
          "Import a generated asset into the scene",
          ["asset_id"],
        ),
        tool("create_material", "Create a new material for an object", [
          "name",
        ]),
      ],
    },
    {
      id: "github",
      name: "github",
      status: "connected",
      tools: [
        tool("create_pull_request", "Create a pull request in a repository", [
          "owner",
          "repo",
          "title",
          "head",
          "base",
        ]),
        tool("list_pull_requests", "List pull requests in a repository"),
        tool("merge_pull_request", "Merge a pull request", ["pull_number"]),
        tool("create_issue", "Create an issue in a GitHub repository", [
          "owner",
          "repo",
          "title",
        ]),
        tool("list_issues", "List issues in a repository"),
        tool("search_issues", "Search issues and pull requests by query", [
          "query",
        ]),
        tool(
          "get_file_contents",
          "Get the contents of a file in a repository",
          ["path"],
        ),
        tool(
          "create_or_update_file",
          "Create or update a file in a repository",
          ["path", "content"],
        ),
      ],
    },
    {
      id: "gitlab",
      name: "gitlab",
      status: "connected",
      tools: [
        tool("create_merge_request", "Create a merge request in a project", [
          "project_id",
          "title",
          "source_branch",
        ]),
        tool("list_merge_requests", "List merge requests in a project"),
        tool("create_issue", "Create an issue in a GitLab project", [
          "project_id",
          "title",
        ]),
      ],
    },
    {
      id: "drawio",
      name: "next-ai-draw-io",
      status: "connected",
      tools: [
        tool("start_session", "Start a session and return the drawing guide"),
        tool(
          "create_new_diagram",
          "Create a diagram from mxCell XML with shapes and connectors",
          ["xml"],
        ),
        tool("edit_diagram", "Edit cells in the current diagram", ["xml"]),
        tool("export_diagram", "Export the diagram to a file", ["format"]),
      ],
    },
    {
      id: "fs",
      name: "filesystem",
      status: "connected",
      tools: [
        tool("read_file", "Read a file from disk", ["path"]),
        tool("write_file", "Write content to a file on disk", [
          "path",
          "content",
        ]),
        tool("delete_file", "Delete a file from disk", ["path"]),
        tool("list_directory", "List files in a directory", ["path"]),
        tool("search_files", "Search files by name pattern", ["pattern"]),
        tool("move_file", "Move or rename a file to a new path", [
          "source",
          "destination",
        ]),
      ],
    },
    {
      id: "chrome",
      name: "chrome-devtools",
      status: "connected",
      tools: [
        tool("list_pages", "List open browser pages"),
        tool("navigate_page", "Navigate the browser page to a URL", ["url"]),
        tool("take_screenshot", "Take a screenshot of the browser page"),
        tool(
          "take_snapshot",
          "Take a text snapshot of the page with element uids",
        ),
        tool("click", "Click an element by uid", ["uid"]),
      ],
    },
    {
      id: "crg",
      name: "code-review-graph",
      status: "connected",
      tools: [
        tool(
          "query_graph_tool",
          "Query the code graph for callers, callees and dependencies",
          ["pattern", "target"],
        ),
        tool(
          "get_impact_radius_tool",
          "Get the impact radius of changed code, including affected tests",
        ),
        tool("detect_changes_tool", "Detect changes in the working tree"),
        tool("get_review_context_tool", "Get review context for changed files"),
      ],
    },
    {
      id: "penpot",
      name: "penpot",
      status: "connected",
      tools: [
        tool(
          "get_design_tokens",
          "Get design tokens from the open Penpot file",
        ),
        tool("create_component", "Create a component in the design file", [
          "name",
        ]),
      ],
    },
    {
      id: "custom",
      name: "custom",
      status: "connected",
      tools: [
        tool("fetchUserProfile", "Fetch a user profile", ["userId"]),
        tool("listUsers", "List users"),
      ],
    },
  ];
  const cases: [string, string, string][] = [
    ["add a cube mesh to the blender scene", "blender", "execute_blender_code"],
    [
      "open a merge request for my branch on github",
      "github",
      "create_pull_request",
    ],
    ["submit a pull request", "github", "create_pull_request"],
    ["remove a file from disk", "fs", "delete_file"],
    ["find issues matching a crash", "github", "search_issues"],
    ["list open issues in the repository", "github", "list_issues"],
    [
      "draw a flowchart diagram with connectors",
      "drawio",
      "create_new_diagram",
    ],
    ["capture the browser page as an image", "chrome", "take_screenshot"],
    [
      "what is the impact radius of my changed code",
      "crg",
      "get_impact_radius_tool",
    ],
    ["read the contents of a file", "fs", "read_file"],
    ["create an issue on gitlab", "gitlab", "create_issue"],
    ["create an issue on github", "github", "create_issue"],
    [
      "take a screenshot of the blender viewport",
      "blender",
      "get_viewport_screenshot",
    ],
    ["rename a file to a new path", "fs", "move_file"],
    ["navigate the browser to a url", "chrome", "navigate_page"],
    ["search for a texture asset", "blender", "search_polyhaven_assets"],
    ["get the design tokens from penpot", "penpot", "get_design_tokens"],
    ["get user profile", "custom", "fetchUserProfile"],
  ];

  it("meets recall at 5 and top-1 targets on the fixture corpus", async () => {
    let recallHits = 0;
    let top1Hits = 0;
    const confusions: string[] = [];
    for (const [query, serverId, toolName] of cases) {
      const results = await searchMcpToolsImpl({ query }, makeExtras(servers));
      const tools = JSON.parse(results[0].content).tools ?? [];
      const rank = tools.findIndex(
        (t: any) => t.server_id === serverId && t.tool_name === toolName,
      );
      if (rank >= 0) recallHits += 1;
      if (rank === 0) top1Hits += 1;
      else
        confusions.push(
          `${query} -> expected ${serverId}/${toolName} rank ${rank} got ${tools
            .map((t: any) => `${t.server_id}/${t.tool_name}`)
            .join(",")}`,
        );
    }
    const metrics = {
      recallAt5: recallHits / cases.length,
      top1: top1Hits / cases.length,
      confusions,
    };
    if (metrics.recallAt5 < 1 || metrics.top1 < 0.85) {
      throw new Error(
        `ranking metrics below target: ${JSON.stringify(metrics, null, 2)}`,
      );
    }
    expect(metrics.recallAt5).toBe(1);
  });

  it("penalizes tools whose required arguments cannot be filled from the query", async () => {
    const results = await searchMcpToolsImpl(
      { query: "search docs" },
      makeExtras([
        {
          id: "docs",
          name: "docs",
          status: "connected",
          tools: [
            {
              name: "search_docs_by_id",
              description: "Search docs by identifier",
              inputSchema: {
                type: "object",
                required: ["doc_id"],
                properties: {
                  doc_id: { type: "string", pattern: "^doc-[0-9]+$" },
                },
              },
            },
            tool("search_docs", "Search docs by text", ["query"]),
          ],
        },
      ]),
    );
    const tools = JSON.parse(results[0].content).tools;
    expect(tools[0].tool_name).toBe("search_docs");
  });

  it("uses argument schema compatibility as a tiebreaker", async () => {
    const results = await searchMcpToolsImpl(
      { query: "search issues by label" },
      makeExtras([
        {
          id: "a",
          name: "tracker-a",
          status: "connected",
          tools: [
            {
              name: "search_issues",
              description: "Search issues",
              inputSchema: {
                type: "object",
                properties: { text: { type: "string" } },
              },
            },
          ],
        },
        {
          id: "b",
          name: "tracker-b",
          status: "connected",
          tools: [
            {
              name: "search_issues",
              description: "Search issues",
              inputSchema: {
                type: "object",
                properties: { label: { type: "string" } },
              },
            },
          ],
        },
      ]),
    );
    const tools = JSON.parse(results[0].content).tools;
    expect(tools[0].server_id).toBe("b");
  });

  it("matches server tags and preset metadata", async () => {
    const tagged = await searchMcpToolsImpl(
      { query: "flowchart shapes" },
      makeExtras([
        {
          id: "srv1",
          name: "srv1",
          status: "connected",
          tags: ["flowcharts", "diagrams"],
          tools: [tool("make_shape", "Make a shape on the canvas", ["kind"])],
        },
        {
          id: "srv2",
          name: "srv2",
          status: "connected",
          tools: [tool("make_shape", "Make a shape on the canvas", ["kind"])],
        },
      ]),
    );
    expect(JSON.parse(tagged[0].content).tools[0].server_id).toBe("srv1");

    const preset = await searchMcpToolsImpl(
      { query: "diagram session" },
      makeExtras([
        {
          id: "drawio2",
          name: "next-ai-draw-io",
          status: "connected",
          tools: [tool("start_session", "Start a session")],
        },
        {
          id: "other",
          name: "other",
          status: "connected",
          tools: [tool("start_session", "Start a session")],
        },
      ]),
    );
    expect(JSON.parse(preset[0].content).tools[0].server_id).toBe("drawio2");
  });
});
