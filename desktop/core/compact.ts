import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { z } from 'zod';
import { nicknameSchema, nicknameKey, type Binding } from '../shared/contracts.js';
import type { NodeService } from './service.js';

export const outcomes = z.enum(['pending', 'completed', 'failed', 'unsupported']);
export type Outcome = z.infer<typeof outcomes>;
export type CompactJob = {
  id: string;
  binding: Binding;
  current: () => boolean;
  signal: AbortSignal;
  /** A matching host event may arrive after the synchronous adapter wait expires. */
  settleLate?: (status: Exclude<Outcome, 'pending'>) => void;
};
export const compactFrame = z
  .object({
    type: z.literal('compact'),
    operationId: z.uuid(),
    agent: nicknameSchema.optional(),
    waitMs: z.number().int().min(0).max(25000),
    requestId: z.uuid(),
  })
  .strict();
export const compactReply = z
  .object({
    type: z.literal('compact/result'),
    operationId: z.uuid(),
    requestId: z.uuid(),
    status: outcomes,
  })
  .strict();
type Request = { agent?: string; node?: string; operationId?: string; waitMs?: number };
type Stored = { status: Outcome; caller: string; binding: string };
export class Compactions {
  constructor(private service: NodeService) {}
  private active = new Set<string>();
  private stopped = new AbortController();
  close() {
    this.stopped.abort();
    this.active.clear();
    for (const wait of this.remote.values()) wait.finish('pending');
    this.stopped = new AbortController();
  }
  private remote = new Map<
    string,
    { peer: string; id: string; finish: (result: Outcome) => void }
  >();
  result(peer: string, frame: z.infer<typeof compactReply>) {
    const wait = this.remote.get(frame.requestId);
    if (wait?.peer === peer && wait.id === frame.operationId) wait.finish(frame.status);
  }
  async request(binding: Binding, args: Request) {
    const { store, settings, network } = this.service;
    const self = store.assertOwner(binding.connectionId);
    const operationId = args.operationId ?? randomUUID(),
      peer = args.node?.toLowerCase() ?? settings.value.nodeId;
    const waitMs = args.waitMs ?? 0;
    if (args.operationId && args.agent) return { operationId, status: 'failed' };
    if (peer === settings.value.nodeId) {
      const target = args.operationId ? undefined : (args.agent ?? self.nickname);
      const own = target && nicknameKey(self.nickname) === nicknameKey(target);
      return {
        operationId,
        status: await this.local(binding.connectionId, operationId, target, own ? 0 : waitMs),
      };
    }
    if ((!args.operationId && !args.agent) || !settings.value.peers.some((p) => p.id === peer))
      return { operationId, status: 'failed' };
    if (!network.canAutomate(peer))
      return {
        operationId,
        status: args.operationId
          ? 'pending'
          : network.states().find((s) => s.id === peer)?.connected
            ? 'unsupported'
            : 'failed',
      };
    const requestId = randomUUID();
    const status = await new Promise<Outcome>((resolve) => {
      const finish = (value: Outcome) => {
        clearTimeout(timer);
        this.remote.delete(requestId);
        resolve(value);
      };
      const timer = setTimeout(() => finish('pending'), waitMs + 3000);
      this.remote.set(requestId, { peer, id: operationId, finish });
      network
        .send(peer, { type: 'compact', agent: args.agent, operationId, waitMs, requestId })
        .catch(() => finish('pending'));
    });
    return { operationId, status };
  }
  async local(
    caller: string,
    id: string,
    target: string | undefined,
    waitMs: number,
  ): Promise<Outcome> {
    const { store, adapters } = this.service,
      db = store.db,
      signal = this.stopped.signal;

    const lookup = () =>
      db.prepare('SELECT * FROM compactions WHERE id=?').get(id) as Stored | undefined;
    const known = lookup();
    if (
      known &&
      (known.caller !== caller ||
        (target && store.bindingForNickname(target)?.connectionId !== known.binding))
    )
      return 'failed';
    if (!known) {
      if (!target) return 'failed';
      const binding = store.bindingForNickname(target);
      if (!binding) return 'failed';
      const adapter = adapters.find(binding.adapterId);
      if (!adapter) return 'failed';
      if (!adapter.compact) return 'unsupported';

      // A lost acknowledgement may still correspond to an active native operation.
      if (
        this.active.has(binding.connectionId) ||
        db
          .prepare("SELECT 1 FROM compactions WHERE binding=? AND status='pending' AND updated>?")
          .get(binding.connectionId, Date.now() - 300000)
      )
        return 'failed';
      db.prepare("INSERT INTO compactions VALUES(?,?,?,'pending',?)").run(
        id,
        caller,
        binding.connectionId,
        Date.now(),
      );
      this.active.add(binding.connectionId);
      const current = () => {
        if (signal.aborted || !this.service.integrationsReady || store !== this.service.store)
          return false;
        const now = store.bindingForNickname(target);
        return (
          now?.connectionId === binding.connectionId &&
          now.generation === binding.generation &&
          now.chatId === binding.chatId &&
          now.adapterId === binding.adapterId &&
          adapters.matches(binding.adapterId, adapter)
        );
      };
      const finish = (status: Outcome) => {
        if (signal.aborted || store !== this.service.store) return;
        db.prepare("UPDATE compactions SET status=?,updated=? WHERE id=? AND status='pending'").run(
          current() ? status : 'failed',
          Date.now(),
          id,
        );
      };
      void adapter
        .compact({ id, binding, current, signal, settleLate: finish })
        .then(finish, () => finish('pending'))
        .finally(() => {
          if (!signal.aborted) this.active.delete(binding.connectionId);
        })
        .catch(() => {
          /* The store closed during shutdown. */
        });
    }
    const until = Date.now() + waitMs;
    while (!signal.aborted) {
      const row = lookup();
      if (!row) return 'failed';
      try {
        store.assertOwner(row.binding);
      } catch {
        return 'failed';
      }
      if (row.status !== 'pending' || Date.now() >= until) return row.status;
      await delay(Math.min(100, until - Date.now()), undefined, { signal }).catch(() => {});
    }
    return 'pending';
  }
}
