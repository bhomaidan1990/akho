import { z } from "zod";
import { baseDevDataAllSchema } from "../base.js";

export const chatInteractionEventAllSchema = baseDevDataAllSchema.extend({
  modelProvider: z.string(),
  modelName: z.string(),
  modelTitle: z.string(),
  prompt: z.string(),
  completion: z.string(),
  sessionId: z.string(),
  tools: z.array(z.string()).optional(),
  toolCount: z.number().int().nonnegative().optional(),
  contextItemCount: z.number().int().nonnegative().optional(),
  modelId: z.string().optional(),
  modelContextLength: z.number().nonnegative().optional(),
  modelCapabilities: z
    .object({
      uploadImage: z.boolean().optional(),
      tools: z.boolean().optional(),
      nextEdit: z.boolean().optional(),
      reasoning: z.boolean().optional(),
    })
    .optional(),
  workspaceRoots: z.array(z.string()).optional(),
  taskToolProfile: z.string().optional(),
  taskGuidance: z.enum(["injected-equivalent", "not-applicable"]).optional(),
  preRequestContextTokens: z.number().int().nonnegative().optional(),
  contextTokenCategories: z
    .record(z.string(), z.number().int().nonnegative())
    .optional(),
  rules: z
    .array(
      z.object({
        id: z.string(),
        slug: z.string().optional(),
      }),
    )
    .optional(),
});
