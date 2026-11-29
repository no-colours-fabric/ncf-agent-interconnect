import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import {
  deliveryStatus,
  type Binding,
  type Envelope,
  type SendResult,
} from '../shared/contracts.js';
import type { NodeService } from './service.js';
import {
  agentToolFailure,
  SendChatRequired,
  SendNotStored,
  UnverifiedSend,
} from './mcp-agent-guidance.js';

export type Outgoing = {
  id?: string;
  text: string;
  files?: string[];
  replyRef?: string;
  recipientNode?: string;
  recipientNickname?: string;
  replyTo?: string | null;
};
export const changedSender = () =>
  new SendChatRequired(
    'send_chat_changed',
    'The original sending chat could not be verified. To recover its binding, call agent_connect in that chat with its last confirmed nickname and recoverOnly=true.',
  );
export async function sendFromChat(
  service: NodeService,
  binding: Binding,
  args: Outgoing,
  verify: () => void,
) {
  const epoch = service.deliveryIncarnation;
  const current = () => {
    if (!service.integrationsReady || service.deliveryIncarnation !== epoch) throw changedSender();
    verify();
    const actual = service.store.bindingForChat(binding.client, binding.chatId, binding.adapterId);
    if (
      !actual ||
      actual.connectionId !== binding.connectionId ||
      actual.generation !== binding.generation
    )
      throw changedSender();
  };
  current();
  const address = service.resolveReplyAddress(binding.connectionId, args);
  const id = args.id ?? randomUUID();
  let attempted: Envelope | undefined;
  try {
    return await service.send(
      { ...args, ...address, id, connectionId: binding.connectionId },
      current,
      (envelope) => {
        attempted = envelope;
      },
    );
  } catch (error) {
    if (
      error instanceof SendChatRequired ||
      agentToolFailure('agent_send', error, args, true).status !== 'send_outcome_unverified'
    )
      throw error;
    current();
    if (!attempted) throw new SendNotStored(id);
    // The write may have committed before receipt generation failed. Only the
    // original owner's exact envelope (including captured attachment hashes) qualifies.
    const owner = service.store.assertOwner(binding.connectionId);
    try {
      const row = service.store.get(id, 'out');
      if (
        row &&
        service.store.messageOwnerKey(id, 'out') === owner.key &&
        isDeepStrictEqual(row.envelope, attempted)
      ) {
        return {
          id,
          accepted: true,
          recipientNode: row.envelope.toNode,
          recipientNickname: row.envelope.toNickname,
          delivery: deliveryStatus(row.state),
        } satisfies SendResult;
      }
    } catch {
      // An unavailable store cannot certify the outcome. Never replay the write.
    }
    throw new UnverifiedSend(id, binding.connectionId);
  }
}
