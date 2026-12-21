import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import type { Binding } from '../shared/contracts.js';
import { CursorHookAdapter } from './adapters.js';
import { quote } from './cursor-integration.js';
import type { NodeService } from './service.js';

export const cursorWatchRequest = z
  .object({
    event: z.literal('watch'),
    target: z.string().regex(/^[a-f0-9]{64}$/),
    after: z.number().int().nonnegative().safe(),
  })
  .strict();

// This opaque selector grants no authority. The installed hook authenticates
// through the existing loopback route, independently of the shell arguments.
export function cursorTarget(binding: Binding) {
  return createHash('sha256')
    .update(
      JSON.stringify([
        binding.client,
        binding.chatId,
        binding.adapterId,
        binding.generation,
        binding.connectionId,
      ]),
    )
    .digest('hex');
}

type Response =
  { status: 'closed' | 'restart' | 'duplicate' } | { status: 'signal'; after: number };
type Watch = {
  after: number;
  pending?: number;
  timer?: NodeJS.Timeout;
  finish: (result: Response) => void;
};

export class CursorBackground {
  private readonly watchers = new Map<string, Watch>();
  constructor(
    private readonly service: NodeService,
    private readonly grace = 8000,
  ) {}

  active(binding: Binding): boolean {
    return this.watchers.has(cursorTarget(binding));
  }
  instruction(binding: Binding) {
    if (process.platform !== 'darwin' || !process.versions.electron || binding.client !== 'Cursor')
      return;
    const target = cursorTarget(binding);
    if (this.active(binding)) return;
    const script = fileURLToPath(new URL('../integrations/cursor-hook.js', import.meta.url));
    const nodeFile = path.join(this.service.directory, 'Integrations', 'node.json');
    const arg = (s: string) =>
      s.startsWith(homedir() + path.sep)
        ? '"$HOME"/' + quote(s.slice(homedir().length + 1), 'darwin')
        : quote(s, 'darwin');
    const command = [
      'ELECTRON_RUN_AS_NODE=1',
      arg(process.execPath),
      arg(script),
      '--node-file',
      arg(nodeFile),
      '--event',
      'watch',
      '--target',
      target,
    ].join(' ');
    return {
      instruction:
        'In local Grok Build with notify_on_output, explain that this background task keeps NCF listening until stopped. Start it once with Shell using the supplied arguments. Explain any approval prompt. Respect denial. On NCF_INBOX_PENDING alone, end the turn.',
      command,
      block_until_ms: 0,
      notify_on_output: { pattern: '^NCF_INBOX_PENDING$', reason: 'Incoming NCF message' },
    };
  }

  wait(
    { target, after }: z.infer<typeof cursorWatchRequest>,
    signal: AbortSignal,
  ): Promise<Response> {
    if (signal.aborted) return Promise.resolve({ status: 'closed' });
    if (this.watchers.has(target)) return Promise.resolve({ status: 'duplicate' });
    return new Promise((resolve) => {
      const abort = () => watch.finish({ status: 'closed' });
      const watch: Watch = {
        after,
        finish: (result) => {
          if (this.watchers.get(target) !== watch) return;
          clearTimeout(watch.timer);
          this.watchers.delete(target);
          signal.removeEventListener('abort', abort);
          if (!this.watchers.size) this.service.off('change', this.refresh);
          resolve(result);
        },
      };
      if (!this.watchers.size) this.service.on('change', this.refresh);
      this.watchers.set(target, watch);
      signal.addEventListener('abort', abort, { once: true });
      this.refresh();
    });
  }

  close() {
    for (const w of this.watchers.values()) w.finish({ status: 'restart' });
  }

  private readonly refresh = () => {
    if (!this.service.integrationsReady) return this.close();
    try {
      const owners = new Map(
        this.service.store
          .boundMailboxes()
          .filter((m) => m.binding.client === 'Cursor')
          .map((m) => [cursorTarget(m.binding), m]),
      );
      for (const [target, w] of this.watchers) {
        const owner = owners.get(target);
        if (!owner) {
          w.finish({ status: 'closed' });
          continue;
        }
        const { binding, key, unread } = owner;
        const adapter = this.service.adapters.get(binding.adapterId);
        if (
          !(adapter instanceof CursorHookAdapter) ||
          adapter.profile.sessionId !== binding.chatId
        ) {
          w.finish({ status: 'closed' });
          continue;
        }
        const next =
          unread && !adapter.hasActiveWait()
            ? this.service.store.cursorWakeSequence(key, binding.connectionId, w.after)
            : undefined;
        if (next === w.pending) continue;
        clearTimeout(w.timer);
        w.pending = next;
        if (next === undefined) continue;
        // An ordinary stop or admission during the grace period wins.
        w.timer = setTimeout(() => {
          this.refresh();
          if (w.pending === next) w.finish({ status: 'signal', after: next });
        }, this.grace);
      }
    } catch {
      // A transient adapter replacement must not break the node's event loop.
      this.close();
    }
  };
}
