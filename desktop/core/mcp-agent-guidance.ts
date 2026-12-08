import { AttachmentStageStorageUnavailable } from './attachment-provenance.js';
import { CodexConnectFailure } from './codex-queue.js';
import { localAttachmentLimitError } from '../shared/attachment-limit.js';

const recoverBeforeOrdinaryCall =
  'Recover this chat with agent_connect using its last confirmed nickname and recoverOnly=true. Use the returned binding.connectionId for the requested tool.';

const ordinaryBindingTools = new Set([
  'agent_read',
  'agent_history',
  'attachment_stage',
  'attachment_receive',
]);

const connectAction =
  'In a new chat, call agent_connect with the name assigned by the user. To reconnect, use the current name.';
const renameAction =
  'If a bound chat is assigned a different name, ask the user to confirm and end the turn. Call agent_rename only on a direct request from the user in this chat.';
const sendAction =
  'Call agent_send to send a message. If the task is only to send a message and it returns accepted: true, end the turn immediately.';
const replyAction =
  'To reply to Incoming NCF Agent Interconnect, use replyRef from Reply-To and text.';

export const agentInstructions = [
  sendAction,
  replyAction,
  connectAction,
  renameAction,
  'Use agent_disconnect when the user asks to disconnect. Obtain explicit user approval to transfer a name, reset a binding, or delete history.',
].join('\n');

export const toolGuidance = {
  node_status: 'Show the status of this node.',
  node_peers: 'List this node and its configured peers.',
  agents_list: 'Find agents by name and node. Use nextCursor for the next page.',
  agent_connect:
    connectAction +
    ' ' +
    renameAction +
    ' Use recoverOnly=true to restore this chat. Ask the user before transferring an occupied name or resetting its history.',
  agent_rename: renameAction,
  agent_disconnect: 'Disconnect this chat at the user’s request.',
  agent_read: 'Read new incoming messages. Use nextCursor as after for the next page.',
  agent_history: 'Read the history of this chat. Use nextCursor as after for the next page.',
  agent_send:
    sendAction +
    ' ' +
    replyAction +
    ' For a new message, supply recipientNode and recipientNickname. For a legacy Reply-To, copy its three address fields.',
  attachment_stage:
    'Create a temporary attachment. Write to the returned localPath and pass it in files.',
  attachment_receive: 'Open an attachment using its messageId and fileId.',
  connection_events: 'Read connection events. Use the last event ID as after.',
  agent_clear_history:
    'Preview deletion for the requested scope. Only after the owner confirms that preview, repeat with its operationId and confirm=true.',
};

export type AgentToolName = keyof typeof toolGuidance;

export class SendNotStored extends Error {
  constructor(readonly id: string) {
    super('The local send stopped before storage');
  }
}
export class UnverifiedSend extends Error {
  constructor(readonly id: string) {
    super('Send outcome unavailable');
  }
}
export class SendChatRequired extends Error {
  constructor(
    readonly status: 'send_chat_unverified' | 'send_chat_unbound' | 'send_chat_changed',
    message: string,
  ) {
    super(message);
  }
}

export class CodexConnectUnverified extends Error {}

export class CodexRenameReconnectRequired extends Error {}

export class OwnBindingRecoveryUnavailable extends Error {}

export class McpHistoryPageFailure extends Error {
  constructor(
    readonly reason: 'cleared' | 'replaced' | 'unavailable',
    cause?: unknown,
  ) {
    super(
      reason === 'cleared'
        ? 'The message was cleared'
        : reason === 'replaced'
          ? 'The original history row was replaced'
          : 'The history page could not be verified',
      { cause },
    );
  }
}

export class McpReadAttachmentFailure extends Error {
  constructor(cause: unknown) {
    super('The attachment is unavailable', { cause });
  }
}

// Return only audited static messages. A native error may contain profile paths or data.
const chatRouteFailures = new Map([
  [
    'Codex did not provide the current chat context. Automatic binding is not supported by this client version.',
    'This client did not supply the current chat context. Use a supported integration for this chat.',
  ],
  ['The selected Codex profile changed', 'The selected configuration changed.'],
  ['The connection belongs to another Codex chat', 'The connection belongs to another chat.'],
]);

const knownMessages = new Set([
  'OpenCode v2 did not provide the native session context',
  'The connection belongs to another OpenCode v2 chat',
  'The Claude Code call admission is unavailable.',
  'The NCF Claude Code plugin did not confirm this chat. Restart Claude Code after setup.',
  'The native Claude Code session is not verified.',
  'This Claude Code chat is not connected through the NCF plugin.',
  'Connect AionUi using its bundled MCP bridge from Applications.',
  'For automatic OpenCode binding, add the bundled plugin using the MCP setup instructions. No session configuration is required.',
  'For automatic Cursor binding, apply the Cursor setup in NCF Agent Interconnect and restart Cursor.',
  'The AionUi connection is unavailable.',
  'The AionUi realtime connection is unavailable.',
]);

const attachmentRefusals = new Set([
  'The file is outside the permitted export folders',
  'Only regular files are allowed',
  'The filename contains control characters',
  localAttachmentLimitError,
]);

function guidance(
  status: string,
  description: string,
  nextAction?: AgentToolName | 'apply_codex_setup',
) {
  return { status, description, ...(nextAction ? { nextAction } : {}) };
}

export function agentToolFailure(
  name: AgentToolName,
  error: unknown,
  args: Record<string, unknown>,
  invoked: boolean,
) {
  const message = error instanceof Error ? error.message : '';
  if (error instanceof CodexConnectUnverified)
    return guidance(
      'connect_chat_unverified',
      'Apply ChatGPT setup for this profile in NCF and enable its chat hook in ChatGPT.',
    );
  if (error instanceof SendNotStored)
    return {
      ...guidance('send_not_stored', 'Retry the same request with the returned id.', 'agent_send'),
      id: error.id,
    };
  if (error instanceof UnverifiedSend)
    return {
      ...guidance('send_outcome_unverified', 'Stop. Do not resend this message.'),
      id: error.id,
    };
  if (error instanceof SendChatRequired)
    return guidance(
      error.status,
      error.message,
      error.status === 'send_chat_unbound' || error.status === 'send_chat_changed'
        ? 'agent_connect'
        : undefined,
    );
  if (name === 'agent_connect' && error instanceof OwnBindingRecoveryUnavailable)
    return guidance(
      'own_binding_unverified',
      'Use this chat’s last confirmed name. If unknown, ask the owner.',
    );
  if (name === 'agent_connect' && error instanceof CodexConnectFailure) {
    const savedId = error.savedMailbox && typeof args.connectionId === 'string';
    const setup = error.stage === 'profile' && !error.savedMailbox;
    if (error.newDestination && !setup && !error.expiresAt) {
      return {
        ...guidance('codex_chat_unverified', error.message),
        stage: error.stage,
        ...(error.reason && { reason: error.reason }),
      };
    }
    if (args.recoverOnly === true && !savedId && !error.expiresAt)
      return {
        ...guidance(
          'codex_recovery_required',
          error.message +
            (setup
              ? ' Ask the owner to click Apply in NCF Agent Interconnect manual setup for the selected configuration.'
              : ' Check this chat’s setup in NCF. Then retry agent_connect with the same nickname and recoverOnly=true.'),
          setup ? 'apply_codex_setup' : 'agent_connect',
        ),
        stage: error.stage,
      };
    return {
      ...guidance(
        error.newDestination ? 'codex_chat_unverified' : 'codex_recovery_required',
        error.message +
          (error.savedMailbox
            ? ' To read pending messages, call agent_read with your saved connectionId.'
            : setup
              ? ' Ask the owner to click Apply in NCF Agent Interconnect manual setup for the selected configuration.'
              : ' Retry agent_connect in this chat when available, before expiresAt if provided.'),
        error.savedMailbox ? 'agent_read' : setup ? 'apply_codex_setup' : 'agent_connect',
      ),
      stage: error.stage,
      ...(error.expiresAt && { expiresAt: error.expiresAt }),
    };
  }
  if (name === 'agent_rename' && error instanceof CodexRenameReconnectRequired) {
    return guidance(
      'codex_rename_reconnect_required',
      'Call agent_connect with the last confirmed nickname, the same connectionId and recoverOnly=true. After status=connected, call agent_rename once with binding.connectionId and the requested name.',
      'agent_connect',
    );
  }
  if (message === 'agent_moved: the user moved or removed this agent; read connection_events')
    return guidance(
      'agent_moved',
      'agent_moved. Call connection_events with the previous binding.',
      'connection_events',
    );
  if (
    message === 'Connection not found. Call agent_connect with the agent name chosen by the user' &&
    !(invoked && (name === 'agent_send' || name === 'attachment_stage'))
  ) {
    if (ordinaryBindingTools.has(name) && !invoked)
      return guidance('connection_not_found', recoverBeforeOrdinaryCall, 'agent_connect');
    return name === 'agent_disconnect'
      ? guidance(
          'connection_not_found',
          'If this was the current binding, this chat is already disconnected. Stop.',
        )
      : guidance(
          'connection_not_found',
          'Connect this chat using its own user-chosen name.',
          'agent_connect',
        );
  }
  if (name === 'agents_list' && message === 'The node is not configured')
    return guidance(
      'node_not_configured',
      'Call node_peers. Select the intended node for agents_list and omit cursor.',
      'node_peers',
    );
  if (
    name === 'agents_list' &&
    (message === 'The directory changed; restart pagination without a cursor' ||
      message === 'The directory cursor is invalid')
  )
    return guidance(
      'directory_page_unavailable',
      (message === 'The directory cursor is invalid'
        ? 'This directory page was not returned because its cursor is invalid. '
        : 'This directory page was not returned because the snapshot changed. ') +
        'Restart agents_list with the same filters and no cursor.',
      'agents_list',
    );
  if (name === 'agent_read' && message === 'A read is already waiting on this connection')
    return guidance('read_pending', 'A read is already waiting.');
  if (name === 'agent_read' && error instanceof McpReadAttachmentFailure)
    return guidance(
      'read_attachment_unavailable',
      error.message +
        '. Ask the owner to check the attachment. When available, retry agent_read with the same arguments.',
      'agent_read',
    );
  if (name === 'agent_history' && error instanceof McpHistoryPageFailure) {
    return {
      ...guidance(
        error.reason === 'cleared'
          ? 'message_cleared'
          : error.reason === 'replaced'
            ? 'history_row_replaced'
            : 'history_page_unavailable',
        'To resume agent_history, use resumeAfter as after and keep the same limit.',
        'agent_history',
      ),
      resumeAfter: args.after,
    };
  }
  if (name === 'agent_read' && message === 'The message was cleared')
    return guidance(
      'message_cleared',
      'If another page is needed, retry agent_read with the cursor from the last successful page.',
      name,
    );
  if (
    name === 'agent_clear_history' &&
    (message.startsWith('clear_preview_expired:') ||
      message.startsWith('clear_preview_stale:') ||
      message === 'This clear operation does not belong to this requester, scope or target' ||
      message === 'An operationId can only be used to confirm its preview')
  )
    return guidance(
      'clear_preview_required',
      'Request a new preview for the same scope. Ask the owner to confirm it before deletion.',
      'agent_clear_history',
    );
  if (name === 'agent_send') {
    if (
      message === 'Use either replyRef or a full explicit reply address, not both' ||
      message === 'recipientNode and recipientNickname are required without replyRef'
    )
      return guidance(
        'send_address_required',
        'recipientNode and recipientNickname are required for a new message. For a reply, use its Reply-To.',
        'agent_send',
      );
    if (
      message === 'Invalid replyRef' ||
      message === 'replyRef does not identify an incoming message for this agent' ||
      message === 'The reply address must match the sender of an incoming message for this agent'
    )
      return guidance(
        'reply_route_unverified',
        'Use the Reply-To from the original incoming message.',
        'agent_send',
      );
    if (message === 'The remote node has not been configured by the user')
      return guidance(
        'recipient_node_not_configured',
        'Find the intended node with node_peers. If absent, ask the owner to pair it.',
        'node_peers',
      );
    if (message === 'Duplicate ID with different content')
      return guidance('send_id_conflict', 'This message ID is already in use. Stop.');
    if (attachmentRefusals.has(message))
      return guidance(
        'send_attachment_rejected',
        message +
          '. Use a supported file from an owner-approved export folder, or use attachment_stage for a file created solely for this send.',
      );
  }
  if (
    (name === 'agent_read' || name === 'agent_history' || name === 'attachment_receive') &&
    (message === 'Message delivery is in progress or uncertain; content is not repeated' ||
      message === 'Delivery of this message to Claude Code is in progress or uncertain')
  )
    return guidance('delivery_held', 'Read in progress or uncertain. Stop.');
  if (name === 'attachment_stage' && error instanceof AttachmentStageStorageUnavailable)
    return guidance(
      'attachment_stage_storage_unavailable',
      'After the owner restores attachment storage, call attachment_stage once with the same name.',
      'attachment_stage',
    );
  if (name === 'attachment_stage' && message === 'Choose a plain attachment filename')
    return guidance(
      'attachment_filename_required',
      'Retry attachment_stage with a filename only.',
      'attachment_stage',
    );
  if (
    name === 'attachment_receive' &&
    (message === 'Attachment not found' ||
      message === 'The attachment does not belong to this agent or is not ready' ||
      message === 'The verified attachment is unavailable')
  )
    return guidance(
      'attachment_unavailable',
      'Use the message and attachment IDs from agent_history. If the file is unavailable, ask its sender for a copy.',
      'agent_history',
    );
  if (
    name === 'agent_rename' &&
    message === 'The current chat could not be verified for renaming this agent'
  )
    return guidance(
      'rename_chat_unverified',
      'Rename from the bound chat or ask the owner to rename the agent in NCF.',
    );
  if (name === 'agent_rename' && message === 'The chat context expired. Reconnect from this chat.')
    return guidance(
      'rename_context_expired',
      'Retry agent_rename in the bound chat. The owner can also rename the agent in NCF.',
      'agent_rename',
    );
  if (name === 'agent_connect' && message === 'The Codex chat already has an active binding')
    return guidance(
      'chat_already_bound',
      'This chat is connected. Ask the owner before renaming it.',
    );
  if (name === 'agent_connect' && message === 'The chat context expired. Reconnect from this chat.')
    return guidance(
      'connect_context_expired',
      'Retry agent_connect in this chat with the requested nickname.',
      'agent_connect',
    );
  const routeFailure = chatRouteFailures.get(message);
  if (routeFailure) return guidance('condition_required', routeFailure);
  if (knownMessages.has(message)) return guidance('condition_required', message);
  if (name === 'agent_send' && invoked)
    return guidance('send_outcome_unverified', 'Stop. Do not resend this message.');
  if (name === 'agent_rename' && invoked)
    return guidance(
      'rename_outcome_unverified',
      'Stop. Ask the owner for the current agent name before another rename.',
    );
  if (name === 'agent_connect' && invoked)
    return guidance(
      'connect_outcome_unverified',
      'For a previously confirmed name, use agent_connect with recoverOnly=true. Otherwise stop.',
    );
  if (name === 'agent_clear_history' && invoked && args.confirm === true)
    return guidance(
      'clear_outcome_unverified',
      'Stop. Any further deletion requires a fresh preview and explicit user approval.',
    );
  if (name === 'attachment_stage' && invoked)
    return guidance(
      'attachment_stage_outcome_unverified',
      'Stop. Do not repeat attachment_stage or use an unreturned path.',
    );
  if (name === 'connection_events')
    return guidance(
      'connection_events_unavailable',
      'Use the same binding and last returned event ID as after when resuming connection_events.',
      'connection_events',
    );
  if (name === 'agents_list' || name === 'node_peers')
    return guidance(
      name === 'agents_list' ? 'directory_unavailable' : 'peer_list_unavailable',
      'Call node_status with no arguments.',
      'node_status',
    );
  return guidance(
    invoked ? 'outcome_unverified' : 'request_not_admitted',
    invoked ? 'Stop. Do not repeat this operation.' : 'The request was refused.',
  );
}

export function presentAgentResult(name: AgentToolName, result: unknown): unknown {
  if (!result || typeof result !== 'object') return result;
  const outcome = result as Record<string, unknown>;
  if (name === 'agent_send' && outcome.accepted === true) {
    const { id, recipientNode, recipientNickname } = outcome;
    return { id, accepted: true, recipientNode, recipientNickname };
  }
  if (name === 'agent_connect') {
    if (outcome.status === 'nickname_in_use') {
      // Transfer offers require the public name and caller's own tokens, not the other chat's identifiers.
      const { currentOwner: _currentOwner, ...offer } = outcome;
      return {
        ...offer,
        ...guidance(
          'nickname_in_use',
          'Ask the owner to keep history, delete history if offered, or choose another name. For an approved move, call agent_connect with nickname, the offered connectionId, the selected choices[].transferId and confirmTransfer=true. Set resetHistory=true only for the explicitly approved reset choice.',
          'agent_connect',
        ),
      };
    }
    if (outcome.status === 'connected') {
      const delivery = outcome.delivery as { automatic: boolean } | undefined;
      return {
        ...outcome,
        ...(delivery && { delivery: { automatic: delivery.automatic } }),
        description: 'Connected.',
      };
    }
  }
  if (name === 'agent_rename') {
    if (outcome.status === 'unchanged')
      return {
        ...outcome,
        description: 'This agent already has the requested name.',
      };
    if (outcome.status === 'nickname_in_use')
      return {
        ...outcome,
        description: 'Name occupied. Ask the owner for a different name.',
      };
    if (outcome.status === 'stale')
      return {
        ...outcome,
        description: 'Binding changed. Stop.',
      };
  }
  if (name === 'agent_clear_history' && outcome.status === 'confirmation_required')
    return {
      ...outcome,
      description:
        'Show the owner the targets and scope. After approval, repeat with the same arguments, this operationId and confirm=true before expiresAt.',
    };
  return result;
}
