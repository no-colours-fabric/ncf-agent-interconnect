import path from 'node:path';
import { traceCodex } from '../integrations/claude-diagnostics.js';
import { z } from 'zod';
import type { NodeService } from './service.js';
import { nicknameSchema, type AdapterProfile, type Binding } from '../shared/contracts.js';
import { changedSender, sendFromChat, type Outgoing } from './chat-send.js';
import { connectInputHash, nativeMessageId, sendInputHash } from '../integrations/send-hash.js';
import { CodexConnectUnverified, SendChatRequired } from './mcp-agent-guidance.js';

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

const connectWitness = witness.extend({ nickname: nicknameSchema });
interface AuthorizedConnect {
  hash: string;
  expires: number;
  consumed: boolean;
  assertOwner: () => void;
}

function invocationKey(thread: string, meta: Record<string, unknown> | undefined) {
  let info = meta?.['x-codex-turn-metadata'];
  if (typeof info === 'string') {
    try {
      info = JSON.parse(info);
    } catch {
      return;
    }
  }
  const parsed = z
    .object({
      thread_id: z.literal(thread).optional(),
      threadId: z.literal(thread).optional(),
      turn_id: z.uuid().optional(),
      turnId: z.uuid().optional(),
    })
    .safeParse(info);
  if (!parsed.success) return;
  const { thread_id, threadId, turn_id, turnId } = parsed.data;
  if (!(thread_id ?? threadId) || (turn_id && turnId && turn_id !== turnId)) return;
  const turn = turn_id ?? turnId;
  const call = z.string().min(1).max(256).safeParse(meta?.callId);
  if (turn && call.success) return keyOf(thread, turn, call.data);
}

export class CodexSends {
  private readonly calls = new Map<string, AuthorizedCall>();
  private readonly connects = new Map<string, AuthorizedConnect>();
  constructor(private readonly service: NodeService) {}
  recordFailure(reason: string) {
    traceCodex(path.join(this.service.directory, 'Integrations'), reason);
  }
  clear() {
    this.calls.clear();
    this.connects.clear();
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

  prepareConnect(raw: unknown) {
    const { thread, turn, call, nickname, hash } = connectWitness.parse(raw);
    if (!this.service.integrationsReady) {
      this.recordFailure('connect.node-not-ready');
      throw new CodexConnectUnverified();
    }
    const key = keyOf(thread, turn, call);
    const now = Date.now();
    for (const [id, proof] of this.connects) if (proof.expires <= now) this.connects.delete(id);
    const prior = this.connects.get(key);
    if (prior) {
      if (prior.hash !== hash) {
        this.recordFailure('connect.arguments-changed');
        throw new CodexConnectUnverified();
      }
      return;
    }
    if (this.connects.size >= 2048) {
      this.recordFailure('connect.capacity');
      throw new CodexConnectUnverified();
    }
    const epoch = this.service.deliveryIncarnation;
    const stamp = this.service.store.sourceStamp(nickname);
    const destination = this.service.store.bindingForChat('Codex', thread);
    this.connects.set(key, {
      hash,
      expires: now + 5 * 60_000,
      consumed: false,
      assertOwner: () => {
        const current = this.service.store.sourceStamp(nickname);
        const chat = this.service.store.bindingForChat('Codex', thread);
        if (
          !this.service.integrationsReady ||
          this.service.deliveryIncarnation !== epoch ||
          current.incarnation !== stamp.incarnation ||
          current.generation !== stamp.generation ||
          current.connectionId !== stamp.connectionId ||
          chat?.connectionId !== destination?.connectionId ||
          chat?.generation !== destination?.generation
        ) {
          this.recordFailure('connect.owner-changed');
          throw new CodexConnectUnverified();
        }
      },
    });
  }

  authorizeConnect(
    thread: string,
    meta: Record<string, unknown> | undefined,
    input: Record<string, unknown>,
    assertRequest: () => void,
  ) {
    const key = invocationKey(thread, meta);
    if (!key) {
      this.recordFailure('connect.invalid-invocation-metadata');
      throw new CodexConnectUnverified();
    }
    const proof = this.connects.get(key);
    if (!proof) {
      const [chat, turn] = JSON.parse(key);
      const prefix = JSON.stringify([chat, turn]).slice(0, -1) + ',';
      let otherCall = false;
      for (const [other, entry] of this.connects)
        if (other.startsWith(prefix) && !entry.consumed && entry.expires > Date.now()) {
          this.recordFailure('connect.other-call-in-turn');
          otherCall = true;
          break;
        }
      this.recordFailure('connect.no-matching-hook');
      throw new CodexConnectUnverified(otherCall ? undefined : 'missing-hook');
    }
    if (proof.consumed || proof.hash !== connectInputHash(input)) {
      this.recordFailure(proof.consumed ? 'connect.already-consumed' : 'connect.arguments-changed');
      throw new CodexConnectUnverified();
    }
    const current = () => {
      assertRequest();
      if (this.connects.get(key) !== proof || Date.now() >= proof.expires) {
        this.recordFailure('connect.expired');
        throw new CodexConnectUnverified();
      }
      proof.assertOwner();
    };
    current();
    traceCodex(path.join(this.service.directory, 'Integrations'), 'connect.verified');
    proof.consumed = true;
    return current;
  }

  send(
    thread: string,
    meta: Record<string, unknown> | undefined,
    args: Outgoing,
    assertRequest: () => void,
  ) {
    const key = invocationKey(thread, meta);
    if (!key) {
      this.recordFailure('send.invalid-invocation-metadata');
      throw missingWitness();
    }
    const item = this.calls.get(key);
    if (!item || item.hash !== sendInputHash(args)) {
      this.recordFailure(item ? 'send.arguments-changed' : 'send.no-matching-hook');
      throw missingWitness();
    }
    const { binding, profile } = item;
    if (!binding || !profile) this.recordFailure('send.unbound');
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
      ) {
        this.recordFailure(item.expires <= Date.now() ? 'send.expired' : 'send.owner-changed');
        throw changedSender();
      }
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
