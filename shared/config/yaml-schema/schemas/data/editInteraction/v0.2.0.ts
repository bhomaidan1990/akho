import { z } from "zod";
import { editInteractionEventAllSchema } from "./index.js";

export const editInteractionEventSchema_0_2_0: z.ZodObject<
  Record<string, z.ZodType>
> = editInteractionEventAllSchema.pick({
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
  filepath: true,
});

export const editInteractionEventSchema_0_2_0_noCode: z.ZodObject<
  Record<string, z.ZodType>
> = editInteractionEventSchema_0_2_0.omit({
  prompt: true,
  completion: true,
});
