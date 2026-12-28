import path from 'node:path';
import { publishManagedFile } from './integration-assets.js';
import { createHash } from 'node:crypto';
import { readFile, lstat } from 'node:fs/promises';
import { z } from 'zod';
import { nicknameKey, nicknameSchema } from '../shared/contracts.js';
import { secretMatches } from './peer.js';
export const notificationInput = z
  .object({
    id: z.uuid(),
    node: z.uuid().toLowerCase(),
    to: nicknameSchema,
    text: z.string().min(1).max(65536),
  })
  .strict();
export const compactInput = notificationInput.omit({ text: true }).extend({
  lookup: z.boolean(),
  waitMs: z.number().int().min(0).max(25000),
});
export async function authorized(
  directory: string,
  node: string,
  to: string,
  auth: string | undefined,
  grant: 'notifications' | 'compact' = 'notifications',
) {
  const key = createHash('sha256')
    .update(JSON.stringify([node, nicknameKey(to)]))
    .digest('hex');
  const file = path.join(directory, 'Integrations', grant, key);
  try {
    const stat = await lstat(file);
    if (
      !stat.isFile() ||
      stat.nlink !== 1 ||
      stat.size !== 64 ||
      (process.platform !== 'win32' && (stat.mode & 0o077) !== 0)
    )
      return false;
    const token = await readFile(file, 'utf8');
    return /^[a-f0-9]{64}$/.test(token) && secretMatches(auth, 'Bearer ' + token);
  } catch {
    return false;
  }
}
function launcher(dir: string) {
  return path.join(dir, process.platform === 'win32' ? 'ncfai.cmd' : 'ncfai');
}

export function notifierInfo(directory: string) {
  return {
    path: launcher(path.join(directory, 'Integrations')),
    usage: 'ncfai notify [--node <uuid>] --to "<agent>" --text "<message>"',
    permission:
      'Ask the owner to authorize the recipient with ncfai allow --to "<agent>" [--node <uuid>].',
    compact: {
      usage: 'ncfai compact --agent "<agent>" [--node <uuid>] [--wait-ms 0..25000]',
      status:
        'Use the same agent and node with --operation-id <uuid> to check the result. Do not repeat a pending or unknown operation.',
      permission:
        'Separate permission required. Ask the owner to run ncfai allow --agent "<agent>" [--node <uuid>]. Use revoke instead of allow to withdraw permission.',
    },
  };
}

export async function publishNotifier(dir: string) {
  const win = process.platform === 'win32';
  const command = launcher(dir);
  const executable = process.execPath;
  const quote = (s: string) => "'" + s.replaceAll("'", "'\\''") + "'";
  const script = path.join(dir, 'ncfai.mjs');
  const data = await readFile(new URL('../integrations/ncfai.mjs', import.meta.url));
  const body = win
    ? '@echo off\r\nsetlocal DisableDelayedExpansion\r\nset "ELECTRON_RUN_AS_NODE=1"\r\n"' +
      executable.replaceAll('%', '%%') +
      '" "%~dp0ncfai.mjs" "%~dp0." %*\r\n'
    : '#!/bin/sh\nexport ELECTRON_RUN_AS_NODE=1\nexec ' +
      quote(executable) +
      ' ' +
      quote(script) +
      ' ' +
      quote(dir) +
      ' "$@"\n';
  for (const [name, bytes] of [
    [path.basename(script), data],
    [path.basename(command), body],
    ['bin/' + path.basename(command), win ? body.replaceAll('%~dp0', '%~dp0..\\') : body],
  ] as const) {
    await publishManagedFile(dir, name, bytes, 0o700);
  }
}
