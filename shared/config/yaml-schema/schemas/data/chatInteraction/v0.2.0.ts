import { z } from "zod";
import { chatInteractionEventAllSchema } from "./index.js";

export const chatInteractionEventSchema_0_2_0: z.ZodObject<
  Record<string, z.ZodType>
> = chatInteractionEventAllSchema.pick({
  // base
  timestamp: true,
  userId: true,
  userAgent: true,
  selectedProfileId: true,
  eventName: true,
  schema: true,

  // other
  prompt: true,
  completion: true,
  modelName: true,
  modelTitle: true,
  modelProvider: true,
  sessionId: true,
  tools: true,
  toolCount: true,
  contextItemCount: true,
  modelId: true,
  modelContextLength: true,
  modelCapabilities: true,
  workspaceRoots: true,
  taskToolProfile: true,
  taskGuidance: true,
  preRequestContextTokens: true,
  contextTokenCategories: true,
  rules: true,
});

export const chatInteractionEventSchema_0_2_0_noCode: z.ZodObject<
  Record<string, z.ZodType>
> = chatInteractionEventSchema_0_2_0.omit({
  prompt: true,
  completion: true,
  workspaceRoots: true,
});
