import * as z from "zod";
import { blockItemWrapperSchema } from "@continuedev/shared/config/yaml-schema/schemas/index";

export const isBlockItemWrapper = (
  block: unknown,
): block is z.infer<ReturnType<typeof blockItemWrapperSchema<z.ZodObject>>> => {
  const baseSchema = z.object({});
  const schema = blockItemWrapperSchema(baseSchema);

  return schema.safeParse(block).success;
};
