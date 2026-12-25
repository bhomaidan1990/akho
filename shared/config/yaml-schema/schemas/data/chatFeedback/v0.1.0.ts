import { z } from "zod";
import { chatFeedbackEventAllSchema } from "./index.js";

export const chatFeedbackEventSchema_0_1_0: z.ZodObject<
  Record<string, z.ZodType>
> = chatFeedbackEventAllSchema.pick({
  modelName: true,
  completionOptions: true,
  prompt: true,
  completion: true,
  feedback: true,
  sessionId: true,
});

export const chatFeedbackEventSchema_0_1_0_noCode: z.ZodObject<
  Record<string, z.ZodType>
> = chatFeedbackEventSchema_0_1_0.omit({
  prompt: true,
  completion: true,
});
