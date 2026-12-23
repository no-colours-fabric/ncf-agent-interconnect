import { codexChatHookMatcher } from '../shared/codex-send-hook-label.js';
import { execFile, spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { randomUUID } from 'node:crypto';
import { watch, type FSWatcher } from 'node:fs';
import { lstat, realpath } from 'node:fs/promises';
import { createConnection } from 'node:net';
import path from 'node:path';
import { Duplex, Readable, Writable } from 'node:stream';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import WebSocket from 'ws';
import { z } from 'zod';
import type { CodexSendHookState } from '../shared/mcp-setup.js';
import { NativeDiscoveryFiles } from './application-discovery-platforms.js';
import type { AdapterProfile, AdapterState } from '../shared/contracts.js';
import {
  agentMessageText,
  type Admission,
  type AgentAdapter,
  type EventInput,
} from './adapters.js';
import { codexQueueWitness, contentHash, type DeliveryAttempt } from './delivery-attempt.js';

const macBundledCodex =
  '/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex';
const rolloutId = '[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}';
const rolloutFilename = new RegExp(
  '^rollout-.+-(' + rolloutId + ')(?:_' + rolloutId + ')?\\.jsonl$',
);
const maximumFrameBytes = 2 * 1024 * 1024;
const operationTimeout = 8000;
const projectionPageSize = 4;
const projectionPageLimit = 32;
const controlDirectory = 'app-server-control';
const controlSocket = 'app-server-control.sock';

const wakeQueueLimit = 24;

const connectStages = {
  profile: 'verifying the selected configuration',
  desktop_owner: 'verifying the current owner of this chat',
  app_server: 'opening the integration session for this chat',
  chat: 'verifying the requested chat',
  queue: 'reading the input queue for this chat',
  history: 'reading the message history for this chat',
  transcript: 'verifying the transcript for this chat',
  turn: 'reading the current turn for this chat',
};
type ConnectStage = keyof typeof connectStages;

const chatFailureReasons = {
  missing: 'ChatGPT did not find the requested chat in the checked profile.',
  ambiguous: 'More than one configured ChatGPT profile returned the requested chat.',
  different: 'ChatGPT returned a different chat from thread/read.',
  ephemeral: 'ChatGPT did not confirm that this chat is saved.',
  unavailable: 'ChatGPT did not complete thread/read for the requested chat.',
};
type ChatFailureReason = keyof typeof chatFailureReasons;

export class CodexConnectFailure extends Error {
  constructor(
    readonly stage: ConnectStage,
    readonly reason?: ChatFailureReason,
  ) {
    super(
      'Automatic chat delivery stopped while ' +
        connectStages[stage] +
        '.' +
        (reason ? ' ' + chatFailureReasons[reason] : ''),
    );
  }
  newDestination = false;
  savedMailbox = false;
  expiresAt?: string;
}

function singleText(input: unknown): string | undefined {
  if (
    Array.isArray(input) &&
    input.length === 1 &&
    input[0]?.type === 'text' &&
    typeof input[0]?.text === 'string'
  )
    return input[0].text;
}

function completedUserMessage(
  item: unknown,
): { clientId: string; text: string; completedAtMs: number } | undefined {
  if (!item || typeof item !== 'object') return;
  const { id, type, clientId, completedAtMs, content } = item as Record<string, unknown>;
  const text = singleText(content);
  if (
    typeof id === 'string' &&
    id &&
    type === 'userMessage' &&
    typeof clientId === 'string' &&
    typeof completedAtMs === 'number' &&
    Number.isFinite(completedAtMs) &&
    text !== undefined
  )
    return { clientId, text, completedAtMs };
}

function matchesPayload(text: string, hash: string): boolean {
  // Desktop may append one line feed when steering a queued message.
  return (
    contentHash(text) === hash || (text.endsWith('\n') && contentHash(text.slice(0, -1)) === hash)
  );
}

type Projection = {
  wakePending: false | 'delivery' | 'launch';
  payloadHash: string;
  isCurrent: () => boolean;
  admit: () => void;
};

type QueueCall = (method: string, params: object) => Promise<Record<string, unknown>>;
type QueueSession = <T>(
  profile: AdapterProfile,
  signal: AbortSignal,
  operation: (call: QueueCall) => Promise<T>,
) => Promise<T>;

export type WakeCodexChat = (
  profile: AdapterProfile,
  isCurrent: () => boolean,
  reason: 'delivery' | 'launch',
) => Promise<void>;

type QueueOperation<T> = (call: QueueCall, shared: boolean) => Promise<T>;

type RpcConnection = {
  send: (line: string) => void;
  receive: (listener: (frame: string) => void) => void;
  fail: () => void;
};

export class CodexRpcRejection extends Error {
  constructor(
    readonly code: unknown,
    readonly reason: unknown,
  ) {
    super('Codex app-server rejected the request');
  }

  expiredTurn(expected: string): boolean {
    if (this.code !== -32600 || typeof this.reason !== 'string') return false;
    const mismatch = /^expected active turn id `([a-f0-9-]{36})` but found `[a-f0-9-]{36}`$/i.exec(
      this.reason,
    );
    return this.reason === 'no active turn to steer' || mismatch?.[1] === expected;
  }
}

type RpcRequest = (method: string, params: object, signal: AbortSignal) => ReturnType<QueueCall>;

async function initializeRpc(
  connection: RpcConnection,
  signal: AbortSignal,
  initialized?: (info: Record<string, unknown>) => void,
): Promise<RpcRequest> {
  let requestId = 0;
  const pending = new Map<number, (reply: Record<string, unknown>) => void>();
  connection.receive((frame) => {
    try {
      const reply = JSON.parse(frame) as Record<string, unknown>;
      if (typeof reply?.id === 'number') pending.get(reply.id)?.(reply);
    } catch {
      connection.fail();
    }
  });
  const call: RpcRequest = (method, params, stopped) =>
    new Promise((resolve, reject) => {
      stopped.throwIfAborted();
      const id = ++requestId;
      const abort = () => {
        pending.delete(id);
        reject(new Error('Codex app-server did not confirm the request'));
      };
      stopped.addEventListener('abort', abort, { once: true });
      pending.set(id, (reply) => {
        pending.delete(id);
        stopped.removeEventListener('abort', abort);
        if (reply.error && typeof reply.error === 'object') {
          const error = reply.error as Record<string, unknown>;
          reject(new CodexRpcRejection(error.code, error.message));
        } else if (reply.error || !reply.result || typeof reply.result !== 'object')
          reject(new Error('Codex app-server did not return a result'));
        else resolve(reply.result as Record<string, unknown>);
      });
      try {
        connection.send(JSON.stringify({ id, method, params }));
      } catch (error) {
        stopped.removeEventListener('abort', abort);
        pending.delete(id);
        reject(error);
      }
    });
  const info = await call(
    'initialize',
    {
      clientInfo: { name: 'ncf_agent_interconnect', title: 'NCF Agent Interconnect', version: '1' },
      capabilities: { experimentalApi: true },
    },
    signal,
  );
  connection.send(JSON.stringify({ method: 'initialized' }));
  initialized?.(info);
  return call;
}

async function exchange<T>(
  signal: AbortSignal,
  connection: RpcConnection,
  operation: (call: QueueCall) => Promise<T>,
  initialized?: (info: Record<string, unknown>) => void,
): Promise<T> {
  const call = await initializeRpc(connection, signal, initialized);
  return operation((method, params) => call(method, params, signal));
}

export function codexQueueLocator(home: string): string {
  return process.platform === 'win32'
    ? path.join(home, controlDirectory, controlSocket)
    : path.join(home, 'ipc', 'ipc.sock');
}

export async function codexQueueHome(socket: string | undefined): Promise<string> {
  if (process.platform === 'win32') {
    if (
      !socket ||
      !/^[a-z]:[\\/]/i.test(socket) ||
      path.basename(socket) !== controlSocket ||
      path.basename(path.dirname(socket)) !== controlDirectory
    )
      throw new Error('The saved Codex binding does not identify a local Windows profile');
    const home = path.dirname(path.dirname(socket));
    const canonical = await realpath(home);
    if (path.relative(canonical, home) || !(await lstat(canonical)).isDirectory())
      throw new Error('The saved Codex profile is outside its canonical directory');
    return canonical;
  }
  if (
    (process.platform !== 'darwin' && process.platform !== 'linux') ||
    !socket ||
    !path.isAbsolute(socket) ||
    path.basename(socket) !== 'ipc.sock' ||
    path.basename(path.dirname(socket)) !== 'ipc'
  )
    throw new Error('The saved Codex binding does not identify a local Codex profile');
  const directory = path.dirname(socket);
  const home = path.dirname(directory);
  const uid = process.getuid!();
  for (const entry of [home, directory]) {
    const info = await lstat(entry).catch((error: NodeJS.ErrnoException) => {
      if (entry === directory && error.code === 'ENOENT') return undefined;
      throw error;
    });
    if (!info) continue;
    if (
      !info.isDirectory() ||
      info.uid !== uid ||
      (info.mode & 0o022) !== 0 ||
      (await realpath(entry)) !== entry
    )
      throw new Error('The saved Codex profile failed its ownership check');
  }
  return home;
}

export function codexTranscriptMatchesThread(filename: string, threadId: string): boolean {
  return rolloutFilename.exec(filename)?.[1] === threadId;
}

async function codexTranscript(
  profile: AdapterProfile,
  threadId: string,
  transcript: unknown,
): Promise<string> {
  const home = await codexQueueHome(profile.socket);
  if (typeof transcript !== 'string' || !path.isAbsolute(transcript))
    throw new Error('Codex did not expose the saved chat transcript');
  const transcriptPath =
    process.platform === 'win32' &&
    transcript.startsWith('\\\\?\\') &&
    /^[a-z]:\\/i.test(transcript.slice(4))
      ? transcript.slice(4)
      : transcript;
  const [scope] = path.relative(home, transcriptPath).split(path.sep);
  const canonical = await realpath(transcriptPath);
  if (
    (scope !== 'sessions' && scope !== 'archived_sessions') ||
    !codexTranscriptMatchesThread(path.basename(transcriptPath), threadId) ||
    (process.platform === 'win32'
      ? path.relative(canonical, transcriptPath)
      : canonical !== transcriptPath)
  )
    throw new Error('Codex returned a transcript outside the saved profile');
  const stat = await lstat(transcriptPath);
  if (
    !stat.isFile() ||
    (process.platform === 'win32'
      ? stat.nlink !== 1
      : stat.uid !== process.getuid!() || (stat.mode & 0o022) !== 0)
  )
    throw new Error('The saved Codex transcript failed its ownership check');
  return transcriptPath;
}

type WindowsQueueVendorResolver = (info: { root: string }) => Promise<{ originalCli: string }>;

export async function resolveWindowsCodexQueueExecutable(
  files: Pick<NativeDiscoveryFiles, 'windowsCodex'> = new NativeDiscoveryFiles(),
  resolveVendor: WindowsQueueVendorResolver = async (info) => {
    const bridge = createRequire(import.meta.url)('../integrations/codex-windows-bridge.cjs') as {
      resolveVendor: WindowsQueueVendorResolver;
    };
    return bridge.resolveVendor(info);
  },
): Promise<string> {
  const installs = await files.windowsCodex();
  if (installs.length !== 1) throw new Error('The ChatGPT package is unavailable or ambiguous');
  // Resolve the verified legacy cache or the app-contained Core of this package.
  const vendor = await resolveVendor({ root: installs[0].root });
  return vendor.originalCli;
}

async function bundledQueueExecutable(): Promise<string> {
  if (process.platform === 'win32') return resolveWindowsCodexQueueExecutable();
  const cli = process.platform === 'linux' ? '/usr/lib/chatgpt/resources/codex' : macBundledCodex;
  const executable = await lstat(cli);
  const allowedOwners = process.platform === 'linux' ? [0] : [0, process.getuid!()];
  if (
    !executable.isFile() ||
    !allowedOwners.includes(executable.uid) ||
    (executable.mode & 0o022) !== 0 ||
    (await realpath(cli)) !== cli
  )
    throw new Error('The bundled Codex executable failed its ownership check');
  return cli;
}

async function openQueueWorker(home: string, lifetime: AbortController) {
  const bundledCodex = await bundledQueueExecutable();
  const signal = lifetime.signal;
  signal.throwIfAborted();
  const env = { ...process.env, CODEX_HOME: home };
  // Select the already-bound profile, independent of the environment inherited by NCF.
  delete (env as NodeJS.ProcessEnv).CODEX_SQLITE_HOME;
  const child = spawn(bundledCodex, ['app-server', '--listen', 'stdio://'], {
    cwd: home,
    env,
    windowsHide: true,
    stdio: ['pipe', 'pipe', 'ignore'],
    signal,
  });
  const closed = new Promise<void>((resolve) => child.once('close', () => resolve()));
  const disconnected = () =>
    lifetime.abort(new Error('Codex app-server closed the queue connection'));
  child.on('error', disconnected);
  child.stdin.on('error', disconnected);
  child.once('close', disconnected);
  // Stop only our passive RPC worker. The desktop keeps ownership of its turns and tools.
  signal.addEventListener(
    'abort',
    () => {
      const force = setTimeout(() => child.kill('SIGKILL'), 1000);
      void closed.then(() => clearTimeout(force));
    },
    { once: true },
  );
  const ready = initializeRpc(
    {
      send: (line) => child.stdin.write(line + '\n'),
      receive: (listener) => {
        let buffer = Buffer.alloc(0);
        child.stdout.on('data', (chunk: Buffer) => {
          buffer = Buffer.concat([buffer, chunk]);
          let next: number;
          while ((next = buffer.indexOf(10)) !== -1) {
            const frame = buffer.subarray(0, next);
            buffer = buffer.subarray(next + 1);
            if (frame.length > maximumFrameBytes) {
              disconnected();
              return;
            }
            listener(frame.toString('utf8'));
          }
          if (buffer.length > maximumFrameBytes) disconnected();
        });
      },
      fail: disconnected,
    },
    AbortSignal.any([signal, AbortSignal.timeout(operationTimeout)]),
  );
  return { ready, closed };
}

type QueueWorker = {
  lifetime: AbortController;
  users: Set<AbortSignal>;
  open: ReturnType<typeof openQueueWorker>;
};

const passiveWorkers = new Map<string, QueueWorker>();

const appServerSession: QueueSession = async (profile, stopped, operation) => {
  const home = await codexQueueHome(profile.socket);
  stopped.throwIfAborted();
  let worker = passiveWorkers.get(home);
  if (!worker || worker.lifetime.signal.aborted) {
    const lifetime = new AbortController();
    worker = { lifetime, users: new Set(), open: openQueueWorker(home, lifetime) };
    const created = worker;
    passiveWorkers.set(home, worker);
    const forget = () => {
      if (passiveWorkers.get(home) === created) passiveWorkers.delete(home);
    };
    lifetime.signal.addEventListener('abort', forget, { once: true });
    void worker.open.then(({ ready }) => ready).catch(() => lifetime.abort());
  }
  worker.users.add(stopped);
  const signal = AbortSignal.any([
    stopped,
    worker.lifetime.signal,
    AbortSignal.timeout(operationTimeout),
  ]);
  const call = await (await worker.open).ready;
  signal.throwIfAborted();
  return operation((method, params) => call(method, params, signal));
};

async function releaseQueueWorker(user: AbortSignal): Promise<void> {
  const closing: Promise<void>[] = [];
  for (const worker of passiveWorkers.values()) {
    if (worker.users.delete(user) && !worker.users.size) {
      worker.lifetime.abort();
      closing.push(worker.open.then(({ closed }) => closed).catch(() => {}));
    }
  }
  await Promise.all(closing);
}

export const macProfileSocketName = 'ncf-desktop.sock';

export async function macControlSocket(
  home: string,
  name: typeof macProfileSocketName | typeof controlSocket = controlSocket,
) {
  const uid = process.getuid!();
  const directory = path.join(home, controlDirectory);
  const socketPath = path.join(directory, name);
  const directoryInfo = await lstat(directory);
  if (
    !directoryInfo.isDirectory() ||
    directoryInfo.uid !== uid ||
    (directoryInfo.mode & 0o022) !== 0 ||
    (await realpath(directory)) !== directory
  )
    throw new Error('The local Codex control directory failed its ownership check');

  const alias = await lstat(socketPath);
  const endpoint = await realpath(socketPath);
  if (alias.isSymbolicLink()) {
    // Codex places long Unix socket paths under a private, same-user daemon directory.
    const temporary = path.join(await realpath('/tmp'), 'codex-daemon-' + uid);
    if (endpoint !== path.join(temporary, contentHash(socketPath)))
      throw new Error('The local Codex control socket has an unexpected target');
    const info = await lstat(temporary);
    if (!info.isDirectory() || info.uid !== uid || (info.mode & 0o077) !== 0)
      throw new Error('The local Codex daemon directory failed its ownership check');
  } else if (endpoint !== socketPath) {
    throw new Error('The local Codex control socket has an unexpected target');
  }
  const info = await lstat(endpoint);
  if (alias.uid !== uid || !info.isSocket() || info.uid !== uid || (info.mode & 0o077) !== 0)
    throw new Error('The local Codex control socket failed its ownership check');
  return endpoint;
}

function connectWindowsControlSocket(home: string, signal: AbortSignal) {
  const root = fileURLToPath(new URL('../../', import.meta.url));
  const resources = path.join(
    path.basename(root).endsWith('.asar')
      ? path.join(path.dirname(root), 'app.asar.unpacked')
      : root,
    'build',
    'assets',
  );
  const child = spawn(
    path.join(resources, 'codex-win-socket.exe'),
    [path.join(home, controlDirectory, controlSocket)],
    { windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'], signal },
  );
  const stream: Duplex = Object.assign(
    Duplex.fromWeb({
      readable: Readable.toWeb(child.stdout, {
        strategy: {
          highWaterMark: child.stdout.readableHighWaterMark,
          size: (chunk: Buffer) => chunk.byteLength,
        },
      }),
      writable: Writable.toWeb(child.stdin),
    }),
    {
      setTimeout: () => stream,
      setNoDelay: () => stream,
      setKeepAlive: () => stream,
    },
  );
  child.once('error', () => stream.destroy(new Error('The private Codex socket is unavailable')));
  return stream as ReturnType<typeof createConnection>;
}

const sharedAppServerSession: QueueSession = async (profile, stopped, operation) =>
  withSharedServer(await codexQueueHome(profile.socket), stopped, operation);

export async function verifyMacServer(home: string, endpoint: string) {
  // An unknown version is not a protocol failure. Only a known build can trigger a refresh.
  let version: string | undefined;
  await withSharedServer(
    home,
    AbortSignal.timeout(operationTimeout),
    async () => {},
    endpoint,
    (info) => {
      if (info.codexHome === home && typeof info.userAgent === 'string')
        version = /^[^/\s]+\/(\d+\.\d+\.\d+(?:[-+][.a-zA-Z0-9-]+)?)\s/.exec(info.userAgent)?.[1];
    },
  );
  return version;
}

async function selectedMacControlSocket(home: string) {
  // A freshly enabled GUI uses the profile-local listener. Older sessions retain
  // the vendor endpoint. Only an absent private listener selects the old route.
  if (process.platform === 'darwin') {
    let endpoint: string | undefined;
    try {
      endpoint = await macControlSocket(home, macProfileSocketName);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    if (endpoint) {
      const helper = fileURLToPath(new URL('../assets/codex-mac-launcher', import.meta.url));
      const { stdout } = await promisify(execFile)(
        helper,
        ['--verify-registered-listener', home, endpoint],
        { timeout: 2500 },
      );
      if (stdout.trim() === 'selected') return endpoint;
      if (stdout.trim() !== 'previous')
        throw new Error('Could not confirm the desktop server for this profile');
    }
  }
  return macControlSocket(home);
}

async function withSharedServer<T>(
  home: string,
  stopped: AbortSignal,
  operation: (call: QueueCall) => Promise<T>,
  verifiedEndpoint?: string,
  initialized?: (info: Record<string, unknown>) => void,
): Promise<T> {
  const endpoint =
    verifiedEndpoint ??
    (process.platform === 'win32' ? undefined : await selectedMacControlSocket(home));
  const lifetime = new AbortController();
  const signal = AbortSignal.any([stopped, lifetime.signal, AbortSignal.timeout(operationTimeout)]);
  signal.throwIfAborted();
  const ws = new WebSocket('ws://localhost/rpc', {
    createConnection: () =>
      endpoint ? createConnection(endpoint) : connectWindowsControlSocket(home, signal),
    maxPayload: maximumFrameBytes,
    handshakeTimeout: 2000,
  });
  const disconnected = () => lifetime.abort(new Error('The Codex control connection closed'));
  ws.on('error', disconnected);
  ws.once('close', disconnected);
  try {
    await new Promise<void>((resolve, reject) => {
      signal.throwIfAborted();
      const abort = () => reject(signal.reason);
      signal.addEventListener('abort', abort, { once: true });
      ws.once('open', () => {
        signal.removeEventListener('abort', abort);
        resolve();
      });
    });
    return await exchange(
      signal,
      {
        send: (line) => ws.send(line),
        receive: (listener) => {
          ws.on('message', (frame, binary) => {
            if (binary) disconnected();
            else listener(frame.toString());
          });
        },
        fail: disconnected,
      },
      operation,
      initialized,
    );
  } finally {
    ws.terminate();
    lifetime.abort();
  }
}

const hooksList = z.object({
  data: z.array(
    z.object({
      cwd: z.string(),
      errors: z.array(z.unknown()),
      hooks: z.array(
        z.object({
          sourcePath: z.string(),
          matcher: z.string().nullable(),
          eventName: z.string(),
          handlerType: z.string(),
          command: z.string().optional(),
          enabled: z.boolean(),
          trustStatus: z.string(),
        }),
      ),
    }),
  ),
});

// Rust may return a verbatim drive path for a canonical Windows file.
function sameHookPath(actual: string, expected: string, platform: NodeJS.Platform) {
  if (platform !== 'win32') return actual === expected;
  const drivePath = (value: string) => value.replace(/^\\\\\?\\(?=[a-z]:\\)/i, '').toLowerCase();
  return drivePath(actual) === drivePath(expected);
}

export function codexSendHookState(
  result: unknown,
  configuration: string,
  command: string,
  platform: NodeJS.Platform = process.platform,
  report?: (reason: string) => void,
): CodexSendHookState {
  const unknown = (reason: string) => {
    report?.(reason);
    return 'unknown' as const;
  };
  const parsed = hooksList.safeParse(result);
  if (!parsed.success) return unknown('schema');
  const directory = (platform === 'win32' ? path.win32 : path).dirname(configuration);
  const rows = parsed.data.data.filter((row) => sameHookPath(row.cwd, directory, platform));
  if (rows.length !== 1) return unknown('profile');
  if (rows[0].errors.length) return unknown('errors');
  const matching = rows[0].hooks.filter(
    (hook) =>
      sameHookPath(hook.sourcePath, configuration, platform) &&
      hook.eventName === 'preToolUse' &&
      hook.matcher === codexChatHookMatcher &&
      hook.handlerType === 'command' &&
      hook.command === command,
  );
  if (matching.length !== 1) {
    if (matching.length) return unknown('duplicate');
    const candidates = rows[0].hooks.filter(
      (h) =>
        sameHookPath(h.sourcePath, configuration, platform) &&
        h.eventName === 'preToolUse' &&
        h.handlerType === 'command',
    );
    if (candidates.some((h) => h.command === command)) return unknown('matcher');
    if (candidates.some((h) => h.matcher === codexChatHookMatcher)) return unknown('command');
    return unknown('missing');
  }
  const hook = matching[0];
  if (hook.trustStatus === 'modified' || hook.trustStatus === 'untrusted') return 'review';
  if (!hook.enabled) return 'disabled';
  return hook.trustStatus === 'trusted' || hook.trustStatus === 'managed'
    ? 'trusted'
    : unknown('trust');
}

/** Read vendor-owned hook status. Only ChatGPT can collect the owner's trust decision. */
export async function inspectCodexSendHook(
  configuration: string,
  command: string,
  report?: (reason: string) => void,
): Promise<CodexSendHookState> {
  try {
    if (
      path.basename(configuration) !== 'config.toml' ||
      !sameHookPath(await realpath(configuration), configuration, process.platform)
    ) {
      report?.('path');
      return 'unknown';
    }
    const home = path.dirname(configuration);
    return await withSharedServer(home, AbortSignal.timeout(2500), async (call) =>
      codexSendHookState(
        await call('hooks/list', { cwds: [home] }),
        configuration,
        command,
        process.platform,
        report,
      ),
    );
  } catch {
    report?.('unavailable');
    return 'unknown';
  }
}

export class CodexQueueAdapter implements AgentAdapter {
  readonly contentGate = true;
  readonly wakeOnly = false;
  private readonly controller = new AbortController();
  private readonly jobs = new Set<Promise<unknown>>();
  private state: AdapterState['state'] = 'checking';
  private error: string | null = null;
  private failedCheck?: CodexConnectFailure;
  private transcript?: string;
  private sharedOwner = false;
  private ownerObservation = 0;
  private launchGeneration = 0;
  private lastWokenMessage?: string;
  private watcher?: FSWatcher;
  private readonly projections = new Map<string, Projection>();
  private projectionTimer?: ReturnType<typeof setTimeout>;
  private projecting = false;
  private projectionChanged = false;
  private checking?: Promise<void>;
  private recoveryTimer?: ReturnType<typeof setTimeout>;
  private recoveryAttempt = 0;
  private recoveryChanged = false;
  private homeWatcher?: FSWatcher;
  private controlWatcher?: FSWatcher;

  constructor(
    readonly profile: AdapterProfile,
    private readonly changed: () => void,
    private readonly session: QueueSession = appServerSession,
    private readonly resolveTranscript = codexTranscript,
    private readonly ownerSession: QueueSession = sharedAppServerSession,
    private readonly wakeChat?: WakeCodexChat,
  ) {}

  static forDesktop(profile: AdapterProfile, changed: () => void, wake?: WakeCodexChat) {
    return new CodexQueueAdapter(profile, changed, undefined, undefined, undefined, wake);
  }

  status(): AdapterState {
    return {
      id: this.profile.id,
      label: this.profile.label,
      kind: 'codex-desktop',
      capabilities: {
        wakeIdle: this.state === 'ready',
        receiveActive: this.state === 'ready' && this.sharedOwner,
        nativeDisplay: this.state === 'ready',
        exactSession: this.state === 'ready',
      },
      state: this.state,
      error: this.error,
    };
  }

  requireReady(): void {
    const status = this.status();
    if (status.state !== 'ready') {
      if (this.failedCheck)
        throw new CodexConnectFailure(this.failedCheck.stage, this.failedCheck.reason);
      throw new Error(status.error ?? 'The exact Codex chat is unavailable');
    }
  }

  private run<T>(operation: QueueOperation<T>): Promise<T> {
    const signal = this.controller.signal;
    const job = (async () => {
      let began = false;
      try {
        return await this.ownerSession(this.profile, signal, (call) => {
          began = true;
          return operation(call, true);
        });
      } catch (error) {
        // Once an operation has started, the server may have accepted content.
        if (began || signal.aborted) throw error;
      }
      return this.session(this.profile, signal, (call) => operation(call, false));
    })();
    this.jobs.add(job);
    return job.finally(() => this.jobs.delete(job));
  }

  private async verifyThread(call: QueueCall, shared: boolean) {
    const observation = ++this.ownerObservation;
    const threadId = this.profile.threadId;
    if (!threadId) throw new Error('The saved Codex chat is missing');
    let result;
    try {
      result = await call('thread/read', { threadId, includeTurns: false });
    } catch (error) {
      const missing =
        error instanceof CodexRpcRejection &&
        error.code === -32600 &&
        (error.reason === 'thread not loaded: ' + threadId ||
          error.reason === 'thread not found: ' + threadId);
      throw new CodexConnectFailure('chat', missing ? 'missing' : 'unavailable');
    }
    const thread = result.thread as
      | { id?: unknown; ephemeral?: unknown; path?: unknown; status?: { type?: unknown } }
      | undefined;
    if (thread?.id !== threadId) throw new CodexConnectFailure('chat', 'different');
    if (thread.ephemeral !== false) throw new CodexConnectFailure('chat', 'ephemeral');
    const state = thread.status?.type;
    const live = shared && (state === 'active' || state === 'idle');
    if (
      observation === this.ownerObservation &&
      !this.controller.signal.aborted &&
      live !== this.sharedOwner
    ) {
      this.sharedOwner = live;
      if (this.state === 'ready') this.changed();
    }
    return { id: threadId, path: thread.path, state };
  }

  async compact(job: import('./compact.js').CompactJob): Promise<import('./compact.js').Outcome> {
    const threadId = this.profile.threadId;
    if (!threadId || threadId !== job.binding.chatId) return 'failed';
    const deadline = Date.now() + 300000;
    let issued = false;
    let baseline: string | undefined;
    const pause = () => new Promise<void>((resolve) => setTimeout(resolve, 500).unref());
    while (job.current() && Date.now() < deadline) {
      try {
        const status = await this.run(async (call, shared) => {
          if (!shared) return issued ? ('pending' as const) : ('unsupported' as const);
          const thread = await this.verifyThread(call, shared);
          if (!job.current()) return 'failed' as const;
          if (!issued) {
            if (thread.state === 'active') return;
            if (thread.state === 'notLoaded') {
              await call('thread/resume', { threadId, excludeTurns: true });
              if ((await this.verifyThread(call, shared)).state !== 'idle') return;
            } else if (thread.state !== 'idle') return 'failed' as const;
            baseline = (await this.latestTurn(call, threadId))?.id;
            if (!job.current()) return 'failed' as const;
            issued = true;
            try {
              await call('thread/compact/start', { threadId });
            } catch (error) {
              if (error instanceof CodexRpcRejection)
                return error.code === -32601 ? ('unsupported' as const) : ('failed' as const);
              throw error;
            }
            return;
          }
          const page = await call('thread/turns/list', {
            threadId,
            limit: 4,
            sortDirection: 'desc',
            itemsView: 'full',
          });
          if (!Array.isArray(page.data)) return;
          const turns = page.data;
          const index = baseline ? turns.findIndex((t) => t.id === baseline) : turns.length;
          if (index < 1) return;
          const turn = turns[index - 1];
          if (!turn?.id || !Array.isArray(turn.items)) return;
          if (turn.items.some((i: { type: string }) => i.type === 'userMessage'))
            return 'pending' as const;
          if (turn.status === 'failed' || turn.status === 'interrupted') return 'failed' as const;
          if (
            turn.status === 'completed' &&
            turn.items.some((i: { type: string }) => i.type === 'contextCompaction')
          )
            return 'completed' as const;
        });
        if (status) return status;
      } catch (error) {
        if (error instanceof CodexRpcRejection)
          return error.code === -32601 ? 'unsupported' : issued ? 'pending' : 'failed';
        if (!issued) return 'failed';
      }
      await pause();
    }
    return issued ? 'pending' : 'failed';
  }
  async hasExactChat(): Promise<boolean> {
    return this.run(async (call, shared) => {
      let thread;
      try {
        thread = await this.verifyThread(call, shared);
      } catch (error) {
        if (error instanceof CodexConnectFailure && error.reason === 'missing') return false;
        throw error;
      }
      try {
        await this.resolveTranscript(this.profile, thread.id, thread.path);
      } catch {
        throw new CodexConnectFailure('transcript');
      }
      return true;
    });
  }

  private async enqueue(
    call: QueueCall,
    threadId: string,
    text: string,
    clientUserMessageId: string = randomUUID(),
  ) {
    const response = await call('thread/queue/add', {
      threadId,
      clientUserMessageId,
      input: [{ type: 'text', text, text_elements: [] }],
    });
    const submission = response.queuedSubmission as
      { id?: unknown; clientUserMessageId?: unknown; input?: unknown } | undefined;
    if (
      typeof submission?.id !== 'string' ||
      !submission.id ||
      submission.clientUserMessageId !== clientUserMessageId
    )
      throw new Error('Codex did not confirm the queue submission');
    return { id: submission.id, echoed: singleText(submission.input) === text };
  }

  private async latestTurn(call: QueueCall, threadId: string) {
    const { data } = await call('thread/turns/list', {
      threadId,
      limit: 1,
      sortDirection: 'desc',
    });
    const turn: { id?: unknown; status?: unknown } | undefined = Array.isArray(data)
      ? data[0]
      : undefined;
    if (typeof turn?.id !== 'string' || !turn.id) return;
    return { id: turn.id, status: turn.status };
  }

  private async projectionPage(call: QueueCall, threadId: string, cursor?: string) {
    const result = await call('thread/items/list', {
      threadId,
      limit: projectionPageSize,
      sortDirection: 'desc',
      ...(cursor === undefined ? {} : { cursor }),
    });
    if (!Array.isArray(result.data)) throw new Error('Codex did not confirm transcript access');
    return result;
  }

  async start(): Promise<void> {
    if (process.platform !== 'win32' && process.platform !== 'darwin') return this.check();
    if (this.controller.signal.aborted) return;
    if (this.checking) return this.checking;
    const checking = this.check();
    this.checking = checking;
    try {
      await checking;
    } finally {
      this.checking = undefined;
      if (this.recoveryChanged) {
        this.recoveryChanged = false;
        this.scheduleRecovery(100);
      }
    }
  }

  private async check(): Promise<void> {
    if (process.platform === 'win32' || process.platform === 'darwin') {
      await this.watchControlEndpoint();
      if (this.controller.signal.aborted) return;
    }
    let stage: ConnectStage = 'app_server';
    try {
      await this.run(async (call, shared) => {
        stage = 'chat';
        const thread = await this.verifyThread(call, shared);
        stage = 'queue';
        const response = await call('thread/queue/list', { threadId: thread.id, limit: 1 });
        if (!Array.isArray(response.data)) throw new Error('Codex did not confirm queue support');
        stage = 'history';
        await this.projectionPage(call, thread.id);
        stage = 'transcript';
        this.transcript = await this.resolveTranscript(this.profile, thread.id, thread.path);
      });
      if (this.controller.signal.aborted) return;
      this.failedCheck = undefined;
      this.state = 'ready';
      this.error = null;
      clearTimeout(this.recoveryTimer);
      this.recoveryTimer = undefined;
      this.recoveryAttempt = 0;
    } catch (error) {
      if (this.controller.signal.aborted) return;
      this.failedCheck =
        error instanceof CodexConnectFailure ? error : new CodexConnectFailure(stage);
      this.state = 'error';
      this.error = this.failedCheck.message;
      this.scheduleRecovery();
    }
    this.changed();
  }

  private scheduleRecovery(delay?: number): void {
    if (this.controller.signal.aborted) return;
    if (delay === undefined) {
      if (process.platform !== 'win32' && process.platform !== 'darwin') return;
      // A short, bounded reconnect burst covers startup readiness races. After
      // that, only a change to this profile's control endpoint can trigger it.
      const backoff = [250, 1000, 3000];
      if (this.recoveryAttempt >= backoff.length || this.recoveryTimer) return;
      delay = backoff[this.recoveryAttempt++];
    }
    clearTimeout(this.recoveryTimer);
    this.recoveryTimer = setTimeout(() => {
      this.recoveryTimer = undefined;
      if (this.checking) this.recoveryChanged = true;
      else void this.start();
    }, delay);
    this.recoveryTimer.unref?.();
  }

  private async watchControlEndpoint(): Promise<void> {
    if (this.controller.signal.aborted || !this.profile.socket) return;
    try {
      const home = await codexQueueHome(this.profile.socket);
      if (this.controller.signal.aborted) return;
      const changed = () => {
        this.recoveryAttempt = 0;
        this.scheduleRecovery(100);
      };
      if (!this.homeWatcher) {
        const watcher = watch(home, { persistent: false }, (_event, filename) => {
          if (filename !== null && filename.toString() !== controlDirectory) return;
          this.controlWatcher?.close();
          this.controlWatcher = undefined;
          changed();
        });
        this.homeWatcher = watcher;
        watcher.once('error', () => {
          watcher.close();
          if (this.homeWatcher === watcher) this.homeWatcher = undefined;
        });
      }
      const directory = path.join(home, controlDirectory);
      const info = await lstat(directory);
      const canonical = await realpath(directory);
      if (
        this.controller.signal.aborted ||
        this.controlWatcher ||
        !info.isDirectory() ||
        info.isSymbolicLink() ||
        path.relative(canonical, directory)
      )
        return;
      const watcher = watch(directory, { persistent: false }, (_event, filename) => {
        if (
          filename === null ||
          filename.toString() === controlSocket ||
          filename.toString() === macProfileSocketName
        )
          changed();
      });
      this.controlWatcher = watcher;
      watcher.once('error', () => {
        watcher.close();
        if (this.controlWatcher === watcher) this.controlWatcher = undefined;
      });
    } catch {
      // Do not stat the Windows AF_UNIX socket. The native helper remains the
      // authority for endpoint ownership, peer identity and protocol readiness.
    }
  }

  observeDelivery(attempt: DeliveryAttempt, isCurrent: () => boolean, admit: () => void): void {
    const { host, payloadHash, owner } = attempt.meta;
    if (
      this.state !== 'ready' ||
      this.controller.signal.aborted ||
      !host ||
      !payloadHash ||
      host.runtime !== codexQueueWitness ||
      host.messageId !== attempt.id ||
      host.session !== this.profile.threadId ||
      owner.chatId !== host.session ||
      owner.adapterId !== this.profile.id ||
      this.projections.get(host.messageId)?.isCurrent()
    )
      return;
    this.projections.set(host.messageId, {
      payloadHash,
      isCurrent,
      admit,
      wakePending: this.lastWokenMessage !== host.messageId && 'delivery',
    });
    this.ensureWatcher();
    // The item may have been persisted before observation was registered.
    this.scheduleProjection(0);
  }

  desktopLaunched(): void {
    this.launchGeneration++;
    if (process.platform === 'darwin' && this.profile.socket && !this.controller.signal.aborted) {
      // The GUI can change servers while the node and the binding remain alive.
      if (this.state === 'error') void this.start();
      else if (this.state === 'ready') {
        const refresh = this.run(async (call, shared) => {
          await this.verifyThread(call, shared);
        }).catch(() => {});
        this.jobs.add(refresh);
        void refresh.finally(() => this.jobs.delete(refresh));
      }
    }
    this.lastWokenMessage = undefined;
    for (const projection of this.projections.values()) projection.wakePending = 'launch';
    this.scheduleProjection(0);
  }

  private ensureWatcher(): void {
    if (this.watcher || !this.transcript) return;
    try {
      const watcher = watch(this.transcript, { persistent: false }, (event) => {
        if (this.watcher !== watcher) return;
        if (event === 'rename') {
          watcher.close();
          this.watcher = undefined;
        }
        this.scheduleProjection();
      });
      this.watcher = watcher;
      watcher.once('error', () => {
        watcher.close();
        if (this.watcher === watcher) this.watcher = undefined;
      });
    } catch {
      // The immediate check can still confirm a persisted item.
    }
  }

  private scheduleProjection(delay = 100): void {
    if (this.controller.signal.aborted || !this.projections.size) return;
    if (this.projecting) {
      this.projectionChanged = true;
      return;
    }
    if (this.projectionTimer && delay) return;
    clearTimeout(this.projectionTimer);
    this.projectionTimer = setTimeout(() => {
      this.projectionTimer = undefined;
      this.projecting = true;
      const job = this.run(async (call, shared) => {
        const thread = await this.verifyThread(call, shared);
        if (thread.path !== this.transcript) {
          this.transcript = await this.resolveTranscript(this.profile, thread.id, thread.path);
          this.watcher?.close();
          this.watcher = undefined;
        }
        this.ensureWatcher();
        for (const [id, projection] of this.projections)
          if (!projection.isCurrent()) this.projections.delete(id);
        if (shared ? thread.state === 'notLoaded' || thread.state === 'idle' : this.wakeChat)
          await this.wakePendingQueue(call, thread.id, shared).catch(() => {});
        let cursor: string | undefined;
        for (let page = 0; page < projectionPageLimit && this.projections.size; page++) {
          const { data, nextCursor } = await this.projectionPage(call, thread.id, cursor);
          for (const entry of data as { item?: unknown }[]) this.project(entry?.item);
          if (typeof nextCursor !== 'string' || !nextCursor || nextCursor === cursor) break;
          cursor = nextCursor;
        }
      }).catch(() => {});
      void job.finally(() => {
        this.projecting = false;
        if (!this.projections.size) {
          this.watcher?.close();
          this.watcher = undefined;
        }
        if (this.projectionChanged) {
          this.projectionChanged = false;
          this.scheduleProjection();
        }
      });
    }, delay);
    this.projectionTimer.unref?.();
  }

  private async wakePendingQueue(
    call: QueueCall,
    threadId: string,
    shared: boolean,
  ): Promise<void> {
    const pending = [...this.projections].filter(
      ([, item]) => item.wakePending && item.isCurrent(),
    );
    if (!pending.length) return;
    const wanted = new Map(pending);
    // Recovery may start after another consumer has already removed a submission.
    // Address the desktop only for an existing row with the original ID and body.
    let cursor: string | undefined;
    const visited = new Set<string>();
    do {
      const response = await call('thread/queue/list', {
        threadId,
        limit: shared ? 1 : wakeQueueLimit,
        cursor,
      });
      if (!Array.isArray(response.data)) return;
      for (const row of response.data) {
        const item = wanted.get(row?.clientUserMessageId);
        const body = singleText(row?.input);
        if (
          !item ||
          body === undefined ||
          (shared
            ? contentHash(body) !== item.payloadHash
            : !matchesPayload(body, item.payloadHash))
        ) {
          // Resuming can consume the head of the queue, including an unrelated draft.
          if (shared) return;
          continue;
        }
        const current = () => !this.controller.signal.aborted && item.isCurrent();
        if (!current()) continue;
        const generation = this.launchGeneration;
        if (shared) {
          const state = (await this.verifyThread(call, shared)).state;
          if (!current()) return;
          if (state === 'notLoaded') await call('thread/resume', { threadId, excludeTurns: true });
          else if (state !== 'idle') return;
          // A passive writer or an earlier owner can leave the exact head on an idle chat.
          // Start only that same row; the owner atomically claims its queue ID.
          if (
            typeof row.id === 'string' &&
            row.id &&
            (await this.verifyThread(call, shared)).state === 'idle' &&
            current()
          ) {
            const head = await call('thread/queue/list', { threadId, limit: 1 });
            const first = Array.isArray(head.data) ? head.data[0] : undefined;
            if (
              first?.id === row.id &&
              first.clientUserMessageId === row.clientUserMessageId &&
              singleText(first.input) === body &&
              current()
            ) {
              item.wakePending = false;
              await call('thread/queue/start', { threadId, queuedSubmissionId: row.id });
            }
          }
          // Leave later submissions eligible once they become the head.
          if (generation === this.launchGeneration) item.wakePending = false;
          return;
        } else {
          await this.wakeChat?.(this.profile, current, item.wakePending || 'delivery');
        }
        if (generation === this.launchGeneration) {
          for (const [, projection] of pending) projection.wakePending = false;
        }
        return;
      }
      cursor = typeof response.nextCursor === 'string' ? response.nextCursor : undefined;
      if (!cursor || visited.has(cursor)) return;
      visited.add(cursor);
    } while (!this.controller.signal.aborted);
  }

  private project(item: unknown): void {
    const message = completedUserMessage(item);
    if (!message) return;
    const projection = this.projections.get(message.clientId);
    if (!projection || !matchesPayload(message.text, projection.payloadHash)) return;
    if (projection.isCurrent()) projection.admit();
    this.projections.delete(message.clientId);
  }

  async deliver(input: EventInput): Promise<Admission> {
    if (
      this.state !== 'ready' ||
      input.binding.adapterId !== this.profile.id ||
      input.binding.chatId !== this.profile.threadId
    )
      return { state: 'failed', error: 'The saved Codex chat is unavailable' };
    if (this.controller.signal.aborted || (input.isCurrent && !input.isCurrent()))
      return { state: 'revoked' };
    let submitting = false;
    try {
      return await this.run(async (call, shared) => {
        const thread = await this.verifyThread(call, shared);
        const threadId = thread.id;
        const turn =
          shared && !input.systemEvent && (thread.state === 'active' || thread.state === 'idle')
            ? await this.latestTurn(call, threadId)
            : undefined;
        const activeTurn =
          thread.state === 'active' && turn?.status === 'inProgress' ? turn.id : undefined;
        const interruptedTurn =
          thread.state === 'idle' && turn?.status === 'interrupted' ? turn.id : undefined;
        if (this.controller.signal.aborted || (input.isCurrent && !input.isCurrent()))
          return { state: 'revoked' };
        const text = agentMessageText(input);
        if (input.systemEvent) {
          submitting = true;
          await this.enqueue(call, threadId, text);
          return { state: 'offered' };
        }
        if (!input.deliveryAttempt || !input.beforeRelease)
          return { state: 'failed', error: 'The native delivery attempt is unavailable' };
        const messageId = input.deliveryAttempt.id;
        input.beforeRelease(text, { messageId, runtime: codexQueueWitness, session: threadId });
        submitting = true;
        if (activeTurn) {
          try {
            const result = await call('turn/steer', {
              threadId,
              expectedTurnId: activeTurn,
              clientUserMessageId: messageId,
              input: [{ type: 'text', text, text_elements: [] }],
            });
            if (result.turnId !== activeTurn)
              throw new Error('Codex did not confirm the active turn');
            return { state: 'queued' };
          } catch (error) {
            // Only the host's explicit precondition failure proves that Steer did not admit the body.
            if (
              !(error instanceof CodexRpcRejection) ||
              !error.expiredTurn(activeTurn) ||
              this.controller.signal.aborted ||
              (input.isCurrent && !input.isCurrent())
            )
              throw error;
          }
        }
        const { id: queuedSubmissionId, echoed } = await this.enqueue(
          call,
          threadId,
          text,
          messageId,
        );
        if (echoed && this.wakeChat && !shared) {
          const generation = this.launchGeneration;
          const current = () => !this.controller.signal.aborted && (input.isCurrent?.() ?? true);
          if (current()) {
            try {
              await this.wakeChat(this.profile, current, 'delivery');
              if (generation === this.launchGeneration) this.lastWokenMessage = messageId;
            } catch {
              // Restart recovery checks the durable queue if the desktop could not open the chat.
            }
          }
        }
        if (interruptedTurn) {
          const latest = await this.latestTurn(call, threadId);
          if (
            latest?.id === interruptedTurn &&
            latest.status === 'interrupted' &&
            !this.controller.signal.aborted &&
            (!input.isCurrent || input.isCurrent())
          ) {
            try {
              this.lastWokenMessage = messageId;
              await call('thread/queue/start', { threadId, queuedSubmissionId });
            } catch (error) {
              if (
                !(error instanceof CodexRpcRejection) ||
                error.code !== -32600 ||
                (error.reason !== 'thread already has an active or pending turn' &&
                  error.reason !== `queued submission not found: ${queuedSubmissionId}`)
              )
                throw error;
            }
          }
        }
        return { state: 'queued' };
      });
    } catch {
      return {
        state: submitting ? 'uncertain' : 'failed',
        error: submitting
          ? 'Codex did not confirm the queued message'
          : 'The saved Codex chat is unavailable',
      };
    }
  }

  async stop(): Promise<void> {
    this.controller.abort();
    clearTimeout(this.recoveryTimer);
    this.homeWatcher?.close();
    this.controlWatcher?.close();
    this.homeWatcher = undefined;
    this.controlWatcher = undefined;
    clearTimeout(this.projectionTimer);
    this.watcher?.close();
    this.watcher = undefined;
    this.projections.clear();
    await releaseQueueWorker(this.controller.signal);
    await Promise.allSettled([...this.jobs, ...(this.checking ? [this.checking] : [])]);
  }
}
