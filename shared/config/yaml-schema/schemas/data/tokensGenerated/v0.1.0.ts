import { z } from "zod";
import { tokensGeneratedEventAllSchema } from "./index.js";

export const tokensGeneratedEventSchema_0_1_0: z.ZodObject<
  Record<string, z.ZodType>
> = tokensGeneratedEventAllSchema.pick({
  model: true,
  provider: true,
  promptTokens: true,
  generatedTokens: true,
});

export const tokensGeneratedEventSchema_0_1_0_noCode: z.ZodObject<
  Record<string, z.ZodType>
> = tokensGeneratedEventSchema_0_1_0;
