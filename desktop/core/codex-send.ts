import { z } from 'zod';
import type { NodeService } from './service.js';
import type { AdapterProfile, Binding } from '../shared/contracts.js';
import { changedSender, sendFromChat, type Outgoing } from './chat-send.js';
import { nativeMessageId, sendInputHash } from '../integrations/send-hash.js';
import { SendChatRequired } from './mcp-agent-guidance.js';

const witness = z
  .object({
    thread: z.uuid(),
    turn: z.uuid(),
    call: z.string().min(1).max(256),
    hash: z.string().regex(/^[0-9a-f]{64}$/),
  })
  .strict();
type Witness = z.infer<typeof witness>;
interface AuthorizedCall {
  hash: string;
  epoch: string;
  binding?: Binding;
  profile?: AdapterProfile;
  expires: number;
  result?: ReturnType<typeof sendFromChat>;
}
const missingWitness = () =>
  new SendChatRequired(
    'send_chat_unverified',
    'Open Applications → ChatGPT in NCF Agent Interconnect and check the sending permission for this profile.',
  );
const keyOf = (thread: string, turn: string, call: string) => JSON.stringify([thread, turn, call]);

export class CodexSends {
  private readonly calls = new Map<string, AuthorizedCall>();
  constructor(private readonly service: NodeService) {}
  clear() {
    this.calls.clear();
  }

  // Only the separately authenticated native hook can register this witness.
  // A hook never writes a message or changes the host's tool approval decision.
  prepare(raw: unknown) {
    const { thread, turn, call, hash }: Witness = witness.parse(raw);
    if (!this.service.integrationsReady) throw missingWitness();
    const key = keyOf(thread, turn, call);
    const now = Date.now();
    for (const [id, item] of this.calls) if (item.expires <= now) this.calls.delete(id);
    const existing = this.calls.get(key);
    if (existing) {
      if (existing.hash !== hash) throw changedSender();
      return;
    }
    if (this.calls.size >= 2048) throw missingWitness();
    const binding = this.service.store.bindingForChat('Codex', thread);
    const profile = this.service.settings.value.adapters.find(
      (p) =>
        p.kind === 'codex-desktop' &&
        p.threadId === thread &&
        p.id === binding?.adapterId &&
        !p.released,
    );
    this.calls.set(key, {
      hash,
      binding,
      profile,
      epoch: this.service.deliveryIncarnation,
      expires: now + 5 * 60_000,
    });
  }

  send(
    thread: string,
    meta: Record<string, unknown> | undefined,
    args: Outgoing,
    assertRequest: () => void,
  ) {
    let info = meta?.['x-codex-turn-metadata'];
    if (typeof info === 'string') {
      try {
        info = JSON.parse(info);
      } catch {
        throw missingWitness();
      }
    }
    const turn = z.object({ thread_id: z.literal(thread), turn_id: z.uuid() }).safeParse(info);
    const call = z.string().min(1).max(256).safeParse(meta?.callId);
    if (!turn.success || !call.success) throw missingWitness();
    const key = keyOf(thread, turn.data.turn_id, call.data);
    const item = this.calls.get(key);
    if (!item || item.hash !== sendInputHash(args)) throw missingWitness();
    const { binding, profile } = item;
    if (!binding || !profile)
      throw new SendChatRequired(
        'send_chat_unbound',
        'Connect this chat with the agent name chosen by its owner.',
      );
    const current = () => {
      assertRequest();
      const owner = this.service.store.bindingForChat('Codex', thread, profile.id);
      if (
        !this.service.integrationsReady ||
        item.epoch !== this.service.deliveryIncarnation ||
        item.expires <= Date.now() ||
        this.calls.get(key) !== item ||
        !this.service.settings.value.adapters.includes(profile) ||
        profile.released ||
        owner?.connectionId !== binding.connectionId ||
        owner?.generation !== binding.generation
      )
        throw changedSender();
    };
    current();
    if (!item.result)
      item.result = sendFromChat(
        this.service,
        binding,
        {
          ...args,
          id:
            args.id ??
            nativeMessageId('ncf.codex.send.v1', this.service.settings.value.nodeId, key),
        },
        current,
      );
    return item.result.then((result) => {
      current();
      return result;
    });
  }
}
