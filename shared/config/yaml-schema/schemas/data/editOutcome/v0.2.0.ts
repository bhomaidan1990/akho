import { z } from "zod";
import { editOutcomeEventAllSchema } from "./index.js";

export const editOutcomeEventSchema_0_2_0: z.ZodObject<
  Record<string, z.ZodType>
> = editOutcomeEventAllSchema.pick({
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
  accepted: true,
  previousCode: true,
  newCode: true,
  previousCodeLines: true,
  newCodeLines: true,
  lineChange: true,
  filepath: true,
});

export const editOutcomeEventSchema_0_2_0_noCode: z.ZodObject<
  Record<string, z.ZodType>
> = editOutcomeEventSchema_0_2_0.omit({
  prompt: true,
  completion: true,
  previousCode: true,
  newCode: true,
});
