import { z } from "zod";
import { nextEditOutcomeEventAllSchema } from "./index.js";

export const nextEditOutcomeEventSchema_0_2_0: z.ZodObject<
  Record<string, z.ZodType>
> = nextEditOutcomeEventAllSchema.pick({
  // base
  timestamp: true,
  userId: true,
  userAgent: true,
  selectedProfileId: true,
  eventName: true,
  schema: true,

  // nextEditOutcome-specific
  elapsed: true,
  completionOptions: true,
  completionId: true,
  requestId: true,
  gitRepo: true,
  uniqueId: true,
  // timestamp: z.number(),
  fileUri: true,
  workspaceDirUri: true,
  prompt: true,
  userEdits: true,
  userExcerpts: true,
  originalEditableRange: true,
  completion: true,
  cursorPosition: true,
  accepted: true,
  aborted: true,
  modelProvider: true,
  modelName: true,
});

export const nextEditOutcomeEventSchema_0_2_0_noCode: z.ZodObject<
  Record<string, z.ZodType>
> = nextEditOutcomeEventSchema_0_2_0.omit({
  fileUri: true,
  workspaceDirUri: true,
  prompt: true,
  userEdits: true,
  userExcerpts: true,
  originalEditableRange: true,
  completion: true,
});
