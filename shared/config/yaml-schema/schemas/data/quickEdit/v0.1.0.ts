import { z } from "zod";
import { quickEditEventAllSchema } from "./index.js";

export const quickEditEventSchema_0_1_0: z.ZodObject<
  Record<string, z.ZodType>
> = quickEditEventAllSchema.pick({
  prompt: true,
  path: true,
  label: true,
  diffs: true,
  model: true,
});

export const quickEditEventSchema_0_1_0_noCode: z.ZodObject<
  Record<string, z.ZodType>
> = quickEditEventSchema_0_1_0.omit({
  prompt: true,
  path: true,
  diffs: true,
});
