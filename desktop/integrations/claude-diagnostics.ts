import { chatEvent, supportEvent, diagnosticCode } from './diagnostic-codes.js';
import { createHash } from 'node:crypto';
import {
  constants,
  closeSync,
  fstatSync,
  ftruncateSync,
  readSync,
  lstatSync,
  mkdirSync,
  openSync,
  type BigIntStats,
  writeSync,
} from 'node:fs';
import path from 'node:path';

/** Diagnostic-build metadata only. Never pass tokens, arguments, text or raw errors. */
export interface ClaudeTraceFields {
  session?: string | null;
  helper?: string;
  attempt?: string;
  request?: string | number;
  epoch?: string;
  phase?: string;
  outcome?: string;
  count?: number;
}

const identifiers = new Set(['session', 'helper', 'attempt', 'request', 'epoch']);
const codes = new Set(['phase', 'outcome']);
const codeValues = new Set([
  'validate',
  'commit',
  'cancel',
  'uncertain',
  'reserved',
  'issued',
  'committed',
  'cancelled',
  'sessionstart',
  'sessionend',
  'pretooluse',
  'stop',
  'resume',
  'accepted',
  'refused',
  'withheld',
  'initial',
  'initial-read-failed',
  'blocked',
  'missing',
  'not-pinned',
  'node-bootstrap',
  'unpinned-stream-ended',
  'consumed',
  'rejected',
  'started',
  'validated',
  'unknown',
  'active',
  'inactive',
  'absent',
  'unavailable',
]);
const limit = 4 * 1024 * 1024;

function existing(pathname: string): BigIntStats | undefined {
  try {
    return lstatSync(pathname, { bigint: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}

function sameFile(left: BigIntStats, right: BigIntStats): boolean {
  return left.dev === right.dev && left.ino === right.ino;
}

function regularFile(file: BigIntStats): boolean {
  return file.isFile() && !file.isSymbolicLink() && file.nlink === 1n;
}

/** Best-effort bounded private JSONL shared by node, hook and helper processes. */
export function traceClaude(nodeFile: string, event: string, fields: ClaudeTraceFields = {}): void {
  writeIntegrationTrace(nodeFile, 'claude-code.jsonl', event, fields);
}

export function traceCodex(directory: string, event: string) {
  if (!chatEvent(event)) return;
  writeIntegrationTrace(path.join(directory, 'node.json'), 'chatgpt.jsonl', event, {});
  // Preserve failures even if routine hook probes displace them from the activity tail.
  if (
    !event.startsWith('hook.status-') &&
    !event.startsWith('hook.probe-') &&
    !event.endsWith('.hook-registered') &&
    !event.endsWith('.verified') &&
    event !== 'desktop.refresh-requested'
  )
    traceSupport(directory, 'chatgpt.' + event);
}

export function traceSupport(directory: string, event: string, code?: string) {
  if (supportEvent(event))
    writeIntegrationTrace(path.join(directory, 'node.json'), 'support.jsonl', event, {}, code);
}
export function nodeFailure(root: string, event: string, code?: string) {
  traceSupport(path.join(root, 'Integrations'), event, code);
}
function writeIntegrationTrace(
  nodeFile: string,
  logName: 'claude-code.jsonl' | 'chatgpt.jsonl' | 'support.jsonl',
  event: string,
  fields: ClaudeTraceFields,
  code?: string,
) {
  let fd: number | undefined;
  try {
    if (!/^[a-z][a-z0-9_.-]{0,79}$/.test(event)) return;
    const directory = path.join(path.dirname(nodeFile), 'Diagnostics');
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    const dir = lstatSync(directory, { bigint: true });
    if (!dir.isDirectory() || dir.isSymbolicLink()) return;
    if (
      process.platform !== 'win32' &&
      ((dir.mode & 0o077n) !== 0n || (process.getuid && dir.uid !== BigInt(process.getuid())))
    )
      return;
    const filename = path.join(directory, logName),
      before = existing(filename);
    if (before && !regularFile(before)) return;
    const noFollow = process.platform === 'win32' ? 0 : (constants.O_NOFOLLOW ?? 0),
      create = before ? 0 : constants.O_CREAT | constants.O_EXCL;
    fd = openSync(filename, constants.O_WRONLY | constants.O_APPEND | noFollow | create, 0o600);
    const file = fstatSync(fd, { bigint: true });
    if (!regularFile(file) || (before && !sameFile(before, file))) return;
    const current = existing(filename),
      currentDir = lstatSync(directory, { bigint: true });
    if (
      !current ||
      !regularFile(current) ||
      !sameFile(file, current) ||
      !currentDir.isDirectory() ||
      currentDir.isSymbolicLink() ||
      !sameFile(dir, currentDir)
    )
      return;
    if (
      process.platform !== 'win32' &&
      ((file.mode & 0o077n) !== 0n || (process.getuid && file.uid !== BigInt(process.getuid())))
    )
      return;
    if (file.size >= BigInt(limit)) {
      if (logName === 'claude-code.jsonl') return;
      // Windows append handles cannot truncate. Keep atomic append for every writer
      // and resize only through a separate handle to the same verified file.
      const resize = openSync(filename, constants.O_RDWR | noFollow);
      try {
        const target = fstatSync(resize, { bigint: true });
        if (!regularFile(target) || !sameFile(file, target)) return;
        if (target.size >= BigInt(limit)) ftruncateSync(resize, 0);
      } finally {
        closeSync(resize);
      }
    }
    const safe: Record<string, string | number> = {};
    if (code) safe.code = diagnosticCode(code);
    for (const [key, value] of Object.entries(fields)) {
      if (identifiers.has(key) && (typeof value === 'string' || typeof value === 'number'))
        safe[key] = createHash('sha256').update(String(value)).digest('hex').slice(0, 20);
      else if (codes.has(key) && typeof value === 'string' && codeValues.has(value))
        safe[key] = value;
      else if (key === 'count' && Number.isSafeInteger(value)) safe[key] = value as number;
    }
    writeSync(
      fd,
      JSON.stringify({ at: new Date().toISOString(), pid: process.pid, event, ...safe }) + '\n',
    );
  } catch {
    // Diagnostics must never affect admission, receipt or recovery.
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        /* Best-effort logging cannot affect delivery. */
      }
    }
  }
}

export function diagnosticTail(directory: string, log: 'chatgpt' | 'support') {
  const rows: string[] = [];
  let fd: number | undefined;
  try {
    const dir = path.join(directory, 'Diagnostics');
    const filename = path.join(dir, log + '.jsonl');
    const folder = existing(dir);
    if (!folder?.isDirectory()) return ['unavailable'];
    const before = existing(filename);
    if (!before) return ['empty'];
    if (!regularFile(before)) return ['unavailable'];
    fd = openSync(
      filename,
      constants.O_RDONLY |
        (process.platform === 'win32' ? 0 : constants.O_NOFOLLOW | constants.O_NONBLOCK),
    );
    const stat = fstatSync(fd, { bigint: true });
    if (
      !regularFile(stat) ||
      !sameFile(before, stat) ||
      !sameFile(folder, lstatSync(dir, { bigint: true }))
    )
      return ['unavailable'];
    const length = Math.min(Number(stat.size), 128 * 1024);
    const chunk = Buffer.alloc(length);
    const count = readSync(fd, chunk, 0, length, Number(stat.size) - length);
    for (const line of chunk.toString('utf8', 0, count).split('\n')) {
      if (!line || line.length > 512) continue;
      try {
        const { at, event, code } = JSON.parse(line);
        if (
          typeof at !== 'string' ||
          !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(at) ||
          typeof event !== 'string'
        )
          continue;
        if (!(log === 'support' ? supportEvent(event) : chatEvent(event))) continue;
        rows.push(at + ' ' + event + (code ? ' ' + diagnosticCode(code) : ''));
      } catch {
        /* Ignore partial or obsolete records. */
      }
    }
    return rows.length ? rows.slice(-60) : ['empty'];
  } catch {
    return ['unavailable'];
  } finally {
    if (fd !== undefined)
      try {
        closeSync(fd);
      } catch {
        /* best effort */
      }
  }
}
