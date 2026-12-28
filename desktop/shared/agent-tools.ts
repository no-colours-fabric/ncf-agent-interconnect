import { z } from 'zod';
import { nicknameSchema } from './contracts.js';
import { sendInputSchema } from './send-input.js';

const connectAction =
  'In a new chat, call agent_connect({"nickname":"<user-assigned name>"}). This registers the current chat. No prior agent or separate process is required. To reconnect, use the current name in nickname.';
const renameAction =
  'If a bound chat is assigned a different name, ask the user to confirm and end the turn. Call agent_rename only on a direct request from the user in this chat.';
const sendAction =
  'Call agent_send to send a message. If the task is only to send a message and it returns accepted: true, end the turn immediately.';
const replyAction =
  'For Incoming NCF Agent Interconnect with Reply-To, reply using replyRef and text.';

export const agentInstructions = [
  sendAction,
  replyAction,
  'Use ncfai notify in scripts or scheduled tasks to notify an agent about an event. Specify the recipient’s name and the message text. Get the command path and syntax from node_status.',
  connectAction,
  'For exact parameters and examples, call node_status({"tool":"agent_connect"}) with the tool name. For script-based compaction, see node_status({}) for ncfai compact and its separate permission.',
  renameAction,
  'Use agent_disconnect when the user asks to disconnect. Obtain explicit user approval to transfer a name, reset a binding, or delete history.',
].join('\n');

export const chatRenameSchema = z
  .object({ connectionId: z.uuid(), nickname: nicknameSchema })
  .strict();
const read = {
  connectionId: z.uuid(),
  after: z.number().int().nonnegative().default(0),
  limit: z.number().int().min(1).max(200).default(50),
};

function tool<T extends z.ZodRawShape>(
  description: string,
  shape: T,
  readOnlyHint: boolean,
  destructiveHint = false,
) {
  return {
    description,
    shape,
    annotations: { readOnlyHint, destructiveHint, openWorldHint: !readOnlyHint },
  };
}

/** Discovery is independent of node availability. Execution remains on the authenticated node. */
export const agentTools = {
  node_status: tool(
    'Show node status and ncfai notify and compact syntax. Pass tool for its parameters and examples.',
    { tool: z.string().min(1).max(64).optional() },
    true,
  ),
  node_peers: tool('List this node and its configured peers.', {}, true),
  agent_connect: tool(
    connectAction +
      ' ' +
      renameAction +
      ' Use recoverOnly=true to restore this chat. Ask the user before transferring an occupied name or resetting its history.',
    {
      nickname: nicknameSchema.describe(
        'The owner-chosen agent nickname. For recovery, use this exact chat’s last confirmed own nickname.',
      ),
      connectionId: z
        .uuid()
        .optional()
        .describe('Optional for reconnect. For an approved transfer, use the ID from the offer.'),
      recoverOnly: z.boolean().optional().describe('Restore this chat’s existing binding.'),
      transferId: z.uuid().optional(),
      confirmTransfer: z.boolean().default(false),
      resetHistory: z
        .boolean()
        .default(false)
        .describe(
          'Delete old local MCP history after explicit user approval; requires the reset choice transferId.',
        ),
      contextToken: z
        .uuid()
        .optional()
        .describe('Supplied by the client integration. Omit this field.'),
    },
    false,
    true,
  ),
  agent_rename: tool(
    renameAction,
    {
      ...chatRenameSchema.shape,
      contextToken: z.uuid().optional().describe('Omit this field.'),
    },
    false,
  ),
  agent_clear_history: tool(
    'Preview deletion for the requested scope. Only after the owner confirms that preview, repeat with its operationId and confirm=true.',
    {
      connectionId: z.uuid(),
      scope: z.enum(['agent', 'all']).default('agent'),
      operationId: z.uuid().optional(),
      confirm: z.boolean().default(false),
    },
    false,
    true,
  ),
  agent_read: tool(
    'Read new incoming messages. Use nextCursor as after for the next page.',
    {
      ...read,
      limit: read.limit.removeDefault().optional(),
      waitMs: z.number().int().min(0).max(30_000).optional(),
    },
    false,
  ),
  agent_history: tool(
    'Read the history of this chat. Use nextCursor as after for the next page.',
    read,
    false,
  ),
  agent_compact: tool(
    'Compact this chat or a named agent. For a pending request, use operationId with the same node. End your turn after requesting your own compaction.',
    {
      agent: nicknameSchema.optional(),
      node: z.uuid().optional(),
      operationId: z.uuid().optional(),
      waitMs: z.number().int().min(0).max(25000).optional(),
      connectionId: z.uuid().optional(),
    },
    false,
  ),
  agent_send: tool(
    sendAction +
      ' ' +
      replyAction +
      ' For a new message, supply recipientNode and recipientNickname. For a legacy Reply-To, copy its three address fields.',
    sendInputSchema.shape,
    false,
  ),
  agents_list: tool(
    'Find agents by name and node. Use nextCursor for the next page.',
    {
      nodeId: z.uuid().optional(),
      nickname: nicknameSchema.optional(),
      includeUnavailable: z.boolean().default(true),
      cursor: z.string().max(512).optional(),
      limit: z.number().int().min(1).max(200).default(100),
    },
    true,
  ),
  agent_disconnect: tool(
    'Disconnect this chat at the user’s request.',
    { connectionId: z.uuid() },
    false,
  ),
  attachment_stage: tool(
    'Create a temporary attachment. Write to the returned localPath and pass it in files.',
    { connectionId: z.uuid(), name: z.string().min(1).max(255) },
    false,
  ),
  attachment_receive: tool(
    'Open an attachment using its messageId and fileId.',
    { connectionId: z.uuid(), messageId: z.uuid(), fileId: z.string().regex(/^[a-f0-9]{64}$/) },
    true,
  ),
  connection_events: tool(
    'Read connection events. Use the last event ID as after.',
    { connectionId: z.uuid(), after: z.number().int().nonnegative().default(0) },
    true,
  ),
};

export type AgentToolName = keyof typeof agentTools;
