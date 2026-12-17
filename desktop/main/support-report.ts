import path from 'node:path';
import os from 'node:os';
import type { AdapterState } from '../shared/contracts.js';
import type { DesktopSessionDelivery } from '../shared/desktop-session-delivery.js';
import type { McpSetupStatus } from '../shared/mcp-setup.js';
import { diagnosticTail } from '../integrations/claude-diagnostics.js';
import { diagnosticCode } from '../integrations/diagnostic-codes.js';

function known(value: unknown, choices: string) {
  return typeof value === 'string' && choices.split(' ').includes(value) ? value : 'unknown';
}
function version(value?: string) {
  return value && /^\d{1,6}(?:\.\d{1,10}){1,4}(?:-alpha-\d{1,4}-\d{8}T\d{6})?$/.test(value)
    ? value
    : 'unknown';
}
export async function observe<T>(probe: () => Promise<T>, ms = 4500): Promise<T | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      probe(),
      new Promise<undefined>((resolve) => {
        timer = setTimeout(() => resolve(undefined), ms);
      }),
    ]);
  } catch {
    return undefined;
  } finally {
    clearTimeout(timer);
  }
}

// Project only enumerated values. Never serialize a snapshot, configuration or exception.
export function supportReport(
  root: string,
  input: {
    version: string;
    chatgpt?: string;
    running?: boolean;
    setup?: McpSetupStatus;
    delivery?: DesktopSessionDelivery;
    adapters?: AdapterState[];
  },
) {
  const { setup, delivery } = input;
  const file = setup?.files[0]?.path;
  const profile = file ? path.dirname(file) : undefined;
  const category = !profile
    ? 'unknown'
    : profile === path.join(os.homedir(), '.codex')
      ? 'default'
      : 'custom';
  const same =
    profile && delivery && 'profile' in delivery ? String(profile === delivery.profile) : 'unknown';
  const diagnostic = delivery && 'diagnostic' in delivery ? delivery.diagnostic : undefined;
  const counts = new Map<string, number>();
  for (const item of input.adapters ?? []) {
    const kind = known(
      item.kind,
      'manual opencode-http opencode-v2 codex-desktop cursor-hook aionui claude-code',
    );
    const state = known(item.state, 'manual ready checking recovering error uncertain');
    const key =
      kind + ' ' + state + (item.error ? ' with-error' : '') + (item.released ? ' released' : '');
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  const dir = path.join(root, 'Integrations');
  return [
    'NCF Agent Interconnect ' +
      version(input.version) +
      ' | diagnostics v1 | ' +
      new Date().toISOString(),
    'os=' +
      process.platform +
      ' ' +
      version(os.release().split('-')[0]) +
      ' ' +
      process.arch +
      ' node.running=' +
      (input.running ?? 'unknown'),
    'ChatGPT.detected=' +
      version(input.chatgpt) +
      ' profile=' +
      category +
      ' remembered=' +
      (setup?.remembered ?? 'unknown'),
    'setup=' +
      known(setup?.state, 'configured not-configured needs-update missing unavailable') +
      ' hook.trust=' +
      known(setup?.codexSendHook, 'trusted review disabled unknown'),
    'configFile=' +
      known(setup?.files[0]?.state, 'configured not-configured needs-update missing unavailable'),
    'background=' +
      known(
        delivery?.state,
        'ready enabled conflict unavailable unsupported close-required configuration-required',
      ) +
      ' sameProfile=' +
      same,
    ...(diagnostic
      ? [
          'operation=' +
            known(
              diagnostic.operation,
              'verifyInstall verifyProfile startServer verifyOwner connectServer saveSetting stopServer readSetting',
            ) +
            ' code=' +
            diagnosticCode(diagnostic.code),
        ]
      : []),
    '[adapters]',
    ...(!input.adapters
      ? ['unavailable']
      : Array.from(counts, ([key, count]) => key + ' x' + count).sort()),
    '[failures and starts UTC]',
    ...diagnosticTail(dir, 'support'),
    '[ChatGPT events UTC]',
    ...diagnosticTail(dir, 'chatgpt'),
  ].join('\n');
}
