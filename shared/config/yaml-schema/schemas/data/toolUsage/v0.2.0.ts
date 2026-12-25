import { z } from "zod";
import { toolUsageEventAllSchema } from "./index.js";

export const toolUsageEventSchema_0_2_0: z.ZodObject<
  Record<string, z.ZodType>
> = toolUsageEventAllSchema.pick({
  // base
  timestamp: true,
  userId: true,
  userAgent: true,
  selectedProfileId: true,
  eventName: true,
  schema: true,

  // tool-usage-specific
  toolCallId: true,
  functionName: true,
  functionParams: true,
  toolCallArgs: true,
  accepted: true,
  succeeded: true,
  output: true,
});

export const toolUsageEventSchema_0_2_0_noCode: z.ZodObject<
  Record<string, z.ZodType>
> = toolUsageEventSchema_0_2_0.omit({
  functionParams: true,
  toolCallArgs: true,
  output: true,
});
