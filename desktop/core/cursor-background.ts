import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import type { Binding } from '../shared/contracts.js';
import { CursorHookAdapter } from './adapters.js';
import { quote, type CursorIntegrationOptions } from './cursor-integration.js';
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

// Shell runs in the local chat. Keep the executable, hook and arguments
// identical across hosts and limit the environment change to this task.
export function cursorWatchCommand(
  { platform, executable, hook, nodeFile }: Omit<CursorIntegrationOptions, 'bridge'>,
  home: string,
  target: string,
) {
  if (!/^[a-f0-9]{64}$/.test(target)) throw new Error('Invalid Cursor watch target');
  const windows = platform === 'win32';
  const paths = windows ? path.win32 : path.posix;
  const arg = (value: string) => {
    const local = home && value.startsWith(home + paths.sep);
    const part = local ? value.slice(home.length) : value;
    if (!windows) return (local ? '"$HOME"' : '') + quote(part, platform);
    // PowerShell also treats typographic apostrophes as quote delimiters.
    const literal = quote(part, platform).replace(
      /[\u2018-\u201b]/g,
      (c) => "' + [char]" + c.charCodeAt(0) + " + '",
    );
    return '(' + (local ? '$HOME + ' : '') + literal + ')';
  };
  const invocation = [
    arg(executable),
    arg(hook),
    '--node-file',
    arg(nodeFile),
    '--event',
    'watch',
    '--target',
    target,
  ].join(' ');
  if (!windows) return 'ELECTRON_RUN_AS_NODE=1 ' + invocation;
  // Piping the GUI executable keeps PowerShell attached to its output stream.
  return [
    '& { $previous = $env:ELECTRON_RUN_AS_NODE; try {',
    "$env:ELECTRON_RUN_AS_NODE = '1'; &",
    invocation,
    '| ForEach-Object { $_ } } finally { $env:ELECTRON_RUN_AS_NODE = $previous } }',
  ].join(' ');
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
    if (!process.versions.electron || binding.client !== 'Cursor') return;
    const target = cursorTarget(binding);
    if (this.active(binding)) return;
    const command = cursorWatchCommand(
      {
        platform: process.platform,
        executable: process.execPath,
        hook: fileURLToPath(new URL('../integrations/cursor-hook.js', import.meta.url)),
        nodeFile: path.join(this.service.directory, 'Integrations', 'node.json'),
      },
      homedir(),
      target,
    );
    return {
      instruction:
        'In local Grok Build with notify_on_output, explain that this background task keeps NCF listening until stopped. Start it once with Shell using the supplied arguments.' +
        (process.platform === 'win32' ? ' Use PowerShell.' : '') +
        ' Explain any approval prompt. Respect denial. On NCF_INBOX_PENDING alone, end the turn.',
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
