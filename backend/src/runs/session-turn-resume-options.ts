import { z } from 'zod';
import { SendMessageRequestSchema } from '../validation/schemas';

// An automatic continuation may repeat the chosen route and its restrictions.
// Never serialize the entire command, user input, attachments, or access tokens.
const options = SendMessageRequestSchema.pick({
  reasoningLevel: true,
  fastMode: true,
  speedTier: true,
  modelParameters: true,
  fusion: true,
  imageInputMode: true,
}).extend({
  accountId: z.string().min(1).optional(),
  contextWindow: z.number().optional(),
  interactionMode: z.enum(['plan', 'act']).optional(),
  collaborationToolPolicy: z
    .strictObject({
      commandAllowlist: z.array(z.string()),
      commandBlocklist: z.array(z.string()),
    })
    .optional(),
  // Only a reference to the device's in-memory authority. A new process
  // cannot turn this into authority over the desktop's provider accounts.
  linkedGrantId: z.string().uuid().optional(),
  resolvedModel: z.string().min(1).optional(),
});

export type SessionTurnResumeOptions = z.infer<typeof options>;

/** Project only the allowed fields, even if called with a full input object. */
export function encodeResumeOptions(input: SessionTurnResumeOptions): string {
  return JSON.stringify(options.parse(input));
}

export function decodeResumeOptions(value?: string | null): SessionTurnResumeOptions | null {
  if (!value) return null;
  try {
    const parsed = options.strict().safeParse(JSON.parse(value));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}
