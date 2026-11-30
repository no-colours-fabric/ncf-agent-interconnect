import { z } from 'zod';
import { nicknameSchema } from './contracts.js';

export const sendInputSchema = z
  .object({
    recipientNode: z
      .uuid()
      .describe('Explicit local or configured remote node UUID; required without replyRef.')
      .optional(),
    recipientNickname: nicknameSchema
      .describe('User-chosen nickname of the recipient agent.')
      .optional(),
    replyRef: z
      .string()
      .describe(
        'Short Reply-To reference from an incoming message. Use instead of all address fields.',
      )
      .optional(),
    text: z.string().min(1).max(65536),
    id: z.uuid().optional(),
    replyTo: z.uuid().nullable().optional(),
    files: z.array(z.string()).max(16).default([]),
  })
  .strict();

export const cursorSendPending =
  'The sending result is unavailable. Check outgoing history before retrying. If Cursor setup needs an update, apply it in NCF Agent Interconnect.';
