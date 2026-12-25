import z from "zod";
import { requestOptionsSchema } from "../../schemas/models.js";

const mcpSessionRecoveryMetadataSchema = z
  .object({
    initTool: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/),
    initArguments: z.record(z.string(), z.unknown()).optional(),
    sessionIdResultField: z
      .string()
      .regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/)
      .optional(),
    sessionBoundTools: z
      .array(z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/))
      .min(1)
      .optional(),
  })
  .strict();
export const mcpSessionRecoverySchema = z.union([
  z.literal(false),
  mcpSessionRecoveryMetadataSchema,
]);

const baseMcpServerSchema = z.object({
  name: z.string(),
  serverName: z.string().optional(),
  faviconUrl: z.string().optional(),
  sourceFile: z.string().optional(), // Added during loading
  sourceSlug: z.string().optional(), // Added during loading
  connectionTimeout: z.number().gt(0).optional(),
  sessionRecovery: mcpSessionRecoverySchema.optional(),
});

const stdioMcpServerSchema = baseMcpServerSchema.extend({
  command: z.string(),
  type: z.literal("stdio").optional(),
  args: z.array(z.string()).optional(),
  env: z.record(z.string(), z.string()).optional(),
  cwd: z.string().optional(),
});
export type StdioMcpServer = z.infer<typeof stdioMcpServerSchema>;

const sseOrHttpMcpServerSchema = baseMcpServerSchema.extend({
  url: z.string(), // .url() fails with e.g. IP addresses
  type: z.union([z.literal("sse"), z.literal("streamable-http")]).optional(),
  apiKey: z.string().optional(),
  requestOptions: requestOptionsSchema.optional(),
});
export type SseMcpServer = z.infer<typeof sseOrHttpMcpServerSchema>;
export type HttpMcpServer = z.infer<typeof sseOrHttpMcpServerSchema>;

export const mcpServerSchema = z.union([
  stdioMcpServerSchema,
  sseOrHttpMcpServerSchema,
]);
export type MCPServer = z.infer<typeof mcpServerSchema>;

export const partialMcpServerSchema = z.union([
  stdioMcpServerSchema.partial(),
  sseOrHttpMcpServerSchema.partial(),
]);
