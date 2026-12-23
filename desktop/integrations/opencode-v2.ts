import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import { isAbsolute } from 'node:path';
import { readFile, lstat, realpath } from 'node:fs/promises';
import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';

export const OPEN_CODE_V2_PROTOCOL = 2 as const;
export const OPEN_CODE_V2_PIN = Object.freeze({
  version: '2.3.0',
  commit: 'a6b15d33daf6ab7d35569f6d711fdb630b9f04e7',
} as const);

const MAX_BYTES = 2 * 1024 * 1024;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const HASH = /^[a-f0-9]{64}$/;
export const openCodeV2HostVersion =
  /^2\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;
const scopeKeys = ['protocol', 'nodeId', 'targetId', 'generation', 'bootId', 'nodeEpoch'];
const ownerKeys = ['agentKey', 'incarnation', 'connectionId', 'generation', 'adapterId', 'chatId'];

export interface OpenCodeV2Provision {
  protocol: 2;
  nodeId: string;
  nodeUrl: string;
  targetId: string;
  generation: string;
  credential: string;
}
export interface OpenCodeV2Scope {
  protocol: 2;
  nodeId: string;
  targetId: string;
  generation: string;
  bootId: string;
  nodeEpoch: string;
}
export interface OpenCodeV2Owner {
  agentKey: string;
  incarnation: string;
  connectionId: string;
  generation: number;
  adapterId: string;
  chatId: string;
}
export interface OpenCodeV2Prompt {
  sessionID: string;
  id: string;
  text: string;
  delivery: 'queue' | 'steer';
  resume: true;
}
interface HostEvent {
  id: string;
  created: number;
  type: string;
  location?: { directory: string; workspaceID?: string };
  durable?: { aggregateID: string; seq: number; version: 1 };
  data: Record<string, unknown>;
}
interface SessionInfo {
  id: string;
  projectID: string;
  location: { directory: string; workspaceID?: string };
  time: { created: number };
}
interface InboxUser {
  id: string;
  sessionID: string;
  type: 'user';
  time: { created: number };
  delivery: 'steer' | 'queue';
  payload: {
    text: string;
    files?: readonly unknown[];
    agents?: readonly unknown[];
    skills?: readonly unknown[];
    metadata?: Record<string, unknown>;
  };
}
interface RpcDefinition {
  id: string;
  methods: Readonly<Record<string, never>>;
  events: Readonly<
    Record<
      string,
      {
        schema: {
          type: 'object';
          properties: Readonly<Record<string, { type: 'string' }>>;
          required: readonly string[];
          additionalProperties: false;
        };
      }
    >
  >;
}
type HostEventType =
  | 'location.shutdown'
  | 'session.inbox.delivered'
  | 'session.status'
  | 'session.idle'
  | 'session.execution.started'
  | 'session.step.started'
  | 'session.execution.succeeded'
  | 'session.execution.failed'
  | 'session.execution.interrupted'
  | 'session.retry.scheduled'
  | 'session.deleted'
  | 'session.moved'
  | 'session.revert.committed'
  | 'session.compaction.started'
  | 'session.compaction.failed'
  | 'session.compaction.ended'
  | `rpc.${string}`;
export interface OpenCodeV2Context {
  app: { name: string; version: string; channel: string };
  location: { directory: string; workspaceID?: string; project?: { id: string } };
  options: Readonly<Record<string, unknown>>;
  mcp: {
    transform(
      callback: (editor: OpenCodeV2McpEditor) => void,
    ): Promise<{ dispose(): Promise<void> }>;
  };
  session: {
    get(input: { sessionID: string }): Promise<SessionInfo>;
    wait(input: { sessionID: string }): Promise<void>;
    compact?(input: { sessionID: string; id: string; delivery: 'queue' }): Promise<unknown>;
    prompt(input: OpenCodeV2Prompt): Promise<InboxUser>;
  };
  event: {
    subscribe(options: {
      types: readonly HostEventType[];
      signal?: AbortSignal;
    }): AsyncIterable<HostEvent>;
  };
  rpc: {
    register(
      definition: RpcDefinition,
      handlers: Readonly<Record<string, never>>,
    ): Promise<{
      dispose(): Promise<void>;
      events: { emit(name: string, data: Record<string, unknown>): Promise<void> };
    }>;
  };
}

interface RemoteEntry {
  type: string;
  url?: string;
  headers?: Record<string, string>;
}
export interface OpenCodeV2McpEditor {
  get(name: string): RemoteEntry | undefined;
  update(name: string, change: (entry: RemoteEntry) => void): void;
}

type Scoped = { scope: OpenCodeV2Scope; nonce: string };
export type OpenCodeV2Command =
  | (Scoped & { kind: 'identity'; sessionID: string; expiresAt: number })
  | (Scoped & { kind: 'bind' | 'arm' | 'revoke' | 'compact'; owner: OpenCodeV2Owner })
  | (Scoped & {
      kind: 'submit';
      owner: OpenCodeV2Owner;
      armId: string;
      delivery?: 'steer';
      attemptId: string;
      hostMessageId: string;
      text: string;
      outboundHash: string;
    });

interface EvidenceBase {
  scope: OpenCodeV2Scope;
  authorityRevision: number;
  receiveRevision: number;
}
export type OpenCodeV2Evidence =
  | (EvidenceBase & {
      kind: 'compact';
      owner: OpenCodeV2Owner;
      nonce: string;
      status: 'pending' | 'failed' | 'completed' | 'unsupported';
    })
  | (EvidenceBase & {
      kind: 'identity';
      nonce: string;
      sessionID: string;
      projectID: string;
      workspace: string;
      sessionFingerprint?: string;
      sessionCreated?: number;
      workspaceID?: string;
    })
  | (EvidenceBase & {
      kind: 'arming';
      owner: OpenCodeV2Owner;
      nonce: string;
    })
  | (EvidenceBase & {
      kind: 'ready';
      owner: OpenCodeV2Owner;
      armId: string;
      delivery?: 'steer';
    })
  | (EvidenceBase & {
      kind: 'revoked';
      owner: OpenCodeV2Owner;
      reasonCode: string;
    })
  | (EvidenceBase & {
      kind: 'not-released' | 'uncertain';
      owner: OpenCodeV2Owner;
      nonce: string;
      attemptId: string;
      hostMessageId: string;
      outboundHash: string;
      reasonCode: string;
    })
  | (EvidenceBase & {
      kind: 'submitted';
      owner: OpenCodeV2Owner;
      nonce: string;
      attemptId: string;
      hostMessageId: string;
      outboundHash: string;
      canonicalHash: string;
    })
  | (EvidenceBase & {
      kind: 'projected';
      owner: OpenCodeV2Owner;
      nonce: string;
      attemptId: string;
      hostMessageId: string;
      outboundHash: string;
      canonicalHash: string;
      nativeEvent: { id: string; seq: number };
    });

export interface OpenCodeV2Registration {
  protocol: 2;
  nodeId: string;
  targetId: string;
  generation: string;
  bootId: string;
  workspace: string;
  appVersion: string;
  bridgeUrl: string;
  bridgeCredential: string;
  instanceCredential?: string;
}
export interface OpenCodeV2Dependencies {
  loadProvision?: () => Promise<unknown>;
  register?: (
    request: OpenCodeV2Registration,
    provision: OpenCodeV2Provision,
    signal?: AbortSignal,
  ) => Promise<OpenCodeV2Scope>;
  now?: () => number;
  timeoutMs?: number;
  maxWaits?: number;
  maxAttempts?: number;
  maxNativePrompts?: number;
}
export interface OpenCodeV2Handle {
  dispose(): Promise<void>;
}

function fail(code: string): never {
  throw new Error(code);
}
function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) fail('V2_INVALID_OBJECT');
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== null && prototype !== Object.prototype) fail('V2_INVALID_OBJECT');
  return value as Record<string, unknown>;
}
function keys(value: Record<string, unknown>, expected: readonly string[]): void {
  if (
    Object.keys(value).length !== expected.length ||
    Object.keys(value).some((key) => !expected.includes(key))
  )
    fail('V2_INVALID_FIELDS');
}
function text(value: unknown, max = 200): string {
  if (typeof value !== 'string' || !value.length || value.length > max) fail('V2_INVALID_TEXT');
  return value;
}
function uuid(value: unknown): string {
  const result = text(value, 36);
  if (!UUID.test(result)) fail('V2_INVALID_UUID');
  return result;
}
function hash(value: unknown): string {
  const result = text(value, 64);
  if (!HASH.test(result)) fail('V2_INVALID_HASH');
  return result;
}
function session(value: unknown): string {
  const result = text(value);
  if (!result.startsWith('ses')) fail('V2_INVALID_SESSION');
  return result;
}
function integer(value: unknown): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0)
    fail('V2_INVALID_INTEGER');
  return value;
}
function owner(value: unknown): OpenCodeV2Owner {
  const raw = object(value);
  keys(raw, ownerKeys);
  if (integer(raw.generation) === 0) fail('V2_INVALID_GENERATION');
  return {
    agentKey: text(raw.agentKey),
    incarnation: uuid(raw.incarnation),
    connectionId: uuid(raw.connectionId),
    generation: integer(raw.generation),
    adapterId: uuid(raw.adapterId),
    chatId: session(raw.chatId),
  };
}
function scope(value: unknown): OpenCodeV2Scope {
  const raw = object(value);
  keys(raw, scopeKeys);
  if (raw.protocol !== 2) fail('V2_INVALID_PROTOCOL');
  return {
    protocol: 2,
    nodeId: uuid(raw.nodeId),
    targetId: uuid(raw.targetId),
    generation: uuid(raw.generation),
    bootId: uuid(raw.bootId),
    nodeEpoch: uuid(raw.nodeEpoch),
  };
}
function loopback(value: unknown): string {
  const raw = text(value, 1000);
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return fail('V2_INVALID_ENDPOINT');
  }
  if (
    url.protocol !== 'http:' ||
    url.hostname !== '127.0.0.1' ||
    !url.port ||
    url.pathname !== '/' ||
    url.search ||
    url.hash ||
    url.username ||
    url.password
  )
    fail('V2_INVALID_ENDPOINT');
  return url.origin;
}
function same(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}
export function openCodeV2Fingerprint(
  targetId: string,
  generation: string,
  directory: string,
  workspaceID: string | undefined,
  projectID: string,
  sessionID: string,
  created: number,
): string {
  return digest(
    JSON.stringify([
      targetId,
      generation,
      directory,
      workspaceID ?? null,
      projectID,
      sessionID,
      created,
    ]),
  );
}

function digest(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}
function credentialEqual(value: unknown, expected: string): boolean {
  if (typeof value !== 'string') return false;
  const left = Buffer.from(value),
    right = Buffer.from(expected);
  return left.length === right.length && timingSafeEqual(left, right);
}

export function parseOpenCodeV2Provision(value: unknown): OpenCodeV2Provision {
  const raw = object(value);
  keys(raw, ['protocol', 'nodeId', 'nodeUrl', 'targetId', 'generation', 'credential']);
  if (raw.protocol !== 2) fail('V2_INVALID_PROTOCOL');
  return {
    protocol: 2,
    nodeId: uuid(raw.nodeId),
    nodeUrl: loopback(raw.nodeUrl),
    targetId: uuid(raw.targetId),
    generation: uuid(raw.generation),
    credential: hash(raw.credential),
  };
}
export function openCodeV2HostMessageId(attemptId: string): string {
  return 'msg_' + uuid(attemptId);
}
export function openCodeV2Prompt(
  sessionID: string,
  hostMessageId: string,
  canonicalText: string,
  delivery: OpenCodeV2Prompt['delivery'] = 'queue',
): OpenCodeV2Prompt {
  session(sessionID);
  if (!hostMessageId.startsWith('msg_') || !UUID.test(hostMessageId.slice(4)))
    fail('V2_INVALID_HOST_ID');
  if (typeof canonicalText !== 'string' || Buffer.byteLength(canonicalText) > MAX_BYTES)
    fail('V2_INVALID_BODY');
  return { sessionID, id: hostMessageId, text: canonicalText, delivery, resume: true };
}
export function openCodeV2PayloadHash(input: OpenCodeV2Prompt): string {
  keys(object(input), ['sessionID', 'id', 'text', 'delivery', 'resume']);
  if ((input.delivery !== 'queue' && input.delivery !== 'steer') || input.resume !== true)
    fail('V2_INVALID_PROMPT_MODE');
  return digest(
    JSON.stringify(openCodeV2Prompt(input.sessionID, input.id, input.text, input.delivery)),
  );
}
export function parseOpenCodeV2Command(value: unknown): OpenCodeV2Command {
  const raw = object(value);
  const common = { scope: scope(raw.scope), nonce: uuid(raw.nonce) };
  if (raw.kind === 'identity') {
    keys(raw, ['kind', 'scope', 'nonce', 'sessionID', 'expiresAt']);
    return {
      ...common,
      kind: 'identity',
      sessionID: session(raw.sessionID),
      expiresAt: integer(raw.expiresAt),
    };
  }
  if (
    raw.kind === 'compact' ||
    raw.kind === 'bind' ||
    raw.kind === 'arm' ||
    raw.kind === 'revoke'
  ) {
    keys(raw, ['kind', 'scope', 'nonce', 'owner']);
    return { ...common, kind: raw.kind, owner: owner(raw.owner) };
  }
  if (raw.kind !== 'submit') fail('V2_INVALID_COMMAND');
  keys(raw, [
    'kind',
    'scope',
    'nonce',
    'owner',
    'armId',
    ...(raw.delivery === 'steer' ? ['delivery'] : []),
    'attemptId',
    'hostMessageId',
    'text',
    'outboundHash',
  ]);
  const capturedOwner = owner(raw.owner),
    attemptId = uuid(raw.attemptId);
  const hostMessageId = text(raw.hostMessageId);
  if (hostMessageId !== openCodeV2HostMessageId(attemptId)) fail('V2_INVALID_HOST_ID');
  const prompt = openCodeV2Prompt(
    capturedOwner.chatId,
    hostMessageId,
    raw.text as string,
    raw.delivery === 'steer' ? 'steer' : 'queue',
  );
  const outboundHash = hash(raw.outboundHash);
  if (openCodeV2PayloadHash(prompt) !== outboundHash) fail('V2_INVALID_PAYLOAD_HASH');
  return {
    ...common,
    kind: 'submit',
    owner: capturedOwner,
    armId: uuid(raw.armId),
    ...(raw.delivery === 'steer' && { delivery: 'steer' as const }),
    attemptId,
    hostMessageId,
    text: prompt.text,
    outboundHash,
  };
}

export function parseOpenCodeV2Evidence(value: unknown): OpenCodeV2Evidence {
  const raw = object(value);
  const base = {
    scope: scope(raw.scope),
    authorityRevision: integer(raw.authorityRevision),
    receiveRevision: integer(raw.receiveRevision),
  };
  const baseKeys = ['kind', 'scope', 'authorityRevision', 'receiveRevision'];
  if (raw.kind === 'identity') {
    keys(raw, [
      ...baseKeys,
      'nonce',
      'sessionID',
      'projectID',
      'workspace',
      ...(raw.sessionFingerprint !== undefined ? ['sessionFingerprint'] : []),
      ...(raw.sessionCreated !== undefined ? ['sessionCreated'] : []),
      ...(raw.workspaceID !== undefined ? ['workspaceID'] : []),
    ]);
    return {
      ...base,
      kind: 'identity',
      nonce: uuid(raw.nonce),
      sessionID: session(raw.sessionID),
      projectID: text(raw.projectID),
      workspace: text(raw.workspace, 4000),
      ...(raw.sessionCreated !== undefined && { sessionCreated: integer(raw.sessionCreated) }),
      ...(raw.workspaceID !== undefined && { workspaceID: text(raw.workspaceID) }),
      ...(raw.sessionFingerprint !== undefined && {
        sessionFingerprint: hash(raw.sessionFingerprint),
      }),
    };
  }
  const capturedOwner = owner(raw.owner);
  if (raw.kind === 'compact') {
    keys(raw, [...baseKeys, 'owner', 'nonce', 'status']);
    const status = raw.status;
    if (
      status !== 'pending' &&
      status !== 'completed' &&
      status !== 'failed' &&
      status !== 'unsupported'
    )
      fail('V2_INVALID_COMPACT');
    return { ...base, kind: 'compact', owner: capturedOwner, nonce: uuid(raw.nonce), status };
  }
  if (raw.kind === 'arming') {
    keys(raw, [...baseKeys, 'owner', 'nonce']);
    return { ...base, kind: 'arming', owner: capturedOwner, nonce: uuid(raw.nonce) };
  }
  if (raw.kind === 'ready') {
    keys(raw, [...baseKeys, 'owner', 'armId', ...(raw.delivery === 'steer' ? ['delivery'] : [])]);
    return {
      ...base,
      kind: 'ready',
      owner: capturedOwner,
      armId: uuid(raw.armId),
      ...(raw.delivery === 'steer' && { delivery: 'steer' as const }),
    };
  }
  if (raw.kind === 'revoked') {
    keys(raw, [...baseKeys, 'owner', 'reasonCode']);
    return { ...base, kind: 'revoked', owner: capturedOwner, reasonCode: text(raw.reasonCode) };
  }
  const attempt = {
    owner: capturedOwner,
    nonce: uuid(raw.nonce),
    attemptId: uuid(raw.attemptId),
    hostMessageId: text(raw.hostMessageId),
    outboundHash: hash(raw.outboundHash),
  };
  if (attempt.hostMessageId !== openCodeV2HostMessageId(attempt.attemptId))
    fail('V2_INVALID_HOST_ID');
  const attemptKeys = [...baseKeys, 'owner', 'nonce', 'attemptId', 'hostMessageId', 'outboundHash'];
  if (raw.kind === 'not-released' || raw.kind === 'uncertain') {
    keys(raw, [...attemptKeys, 'reasonCode']);
    return { ...base, ...attempt, kind: raw.kind, reasonCode: text(raw.reasonCode) };
  }
  const canonicalHash = hash(raw.canonicalHash);
  if (raw.kind === 'submitted') {
    keys(raw, [...attemptKeys, 'canonicalHash']);
    return { ...base, ...attempt, kind: 'submitted', canonicalHash };
  }
  if (raw.kind !== 'projected') fail('V2_INVALID_EVIDENCE');
  keys(raw, [...attemptKeys, 'canonicalHash', 'nativeEvent']);
  const nativeEvent = object(raw.nativeEvent);
  keys(nativeEvent, ['id', 'seq']);
  return {
    ...base,
    ...attempt,
    kind: 'projected',
    canonicalHash,
    nativeEvent: { id: text(nativeEvent.id), seq: integer(nativeEvent.seq) },
  };
}

interface Arm {
  delivery: OpenCodeV2Prompt['delivery'];
  id: string;
  receiveRevision: number;
  authorityRevision: number;
  consumed: boolean;
}
interface SessionActivity {
  busy?: boolean;
  compacting?: boolean;
}
interface BoundSession extends SessionActivity {
  compact?: { nonce: string; start?: number; expires: number };
  owner: OpenCodeV2Owner;
  projectID: string;
  created: number;
  authorityRevision: number;
  receiveRevision: number;
  requested: boolean;
  arm?: Arm;
  unusedArms: Set<string>;
  attempt?: Attempt;
  preflight?: string;
}
interface Attempt {
  command: Extract<OpenCodeV2Command, { kind: 'submit' }>;
  bound: BoundSession;
  authorityRevision: number;
  receiveRevision: number;
  returned: boolean;
  projected: boolean;
  failed: boolean;
  event?: { id: string; seq: number };
  canonicalHash: string;
  timer?: NodeJS.Timeout;
}
interface IdentityProof {
  sessionID: string;
  projectID?: string;
  created?: number;
  valid: boolean;
  expires: number;
  pending: boolean;
  consumed?: boolean;
}
interface Wait {
  bound: BoundSession;
  receiveRevision: number;
  expired: boolean;
  timer?: NodeJS.Timeout;
}

async function readProvision(): Promise<unknown> {
  try {
    const filename = new URL('./ncf-target.json', import.meta.url);
    const info = await lstat(filename);
    if (!info.isFile() || info.isSymbolicLink() || info.size > 4096)
      fail('V2_PROVISION_UNAVAILABLE');
    if (
      process.platform !== 'win32' &&
      ((info.mode & 0o077) !== 0 || info.uid !== process.getuid?.())
    )
      fail('V2_PROVISION_UNAVAILABLE');
    return JSON.parse(await readFile(filename, 'utf8'));
  } catch {
    return fail('V2_PROVISION_UNAVAILABLE');
  }
}
async function registerNode(
  request: OpenCodeV2Registration,
  provision: OpenCodeV2Provision,
  signal?: AbortSignal,
): Promise<OpenCodeV2Scope> {
  const response = await fetch(provision.nodeUrl + '/integrations/opencode-v2/register', {
    method: 'POST',
    headers: {
      authorization: 'Bearer ' + provision.credential,
      'content-type': 'application/json',
    },
    body: JSON.stringify(request),
    signal: signal
      ? AbortSignal.any([signal, AbortSignal.timeout(10_000)])
      : AbortSignal.timeout(10_000),
    redirect: 'error',
  });
  if (response.status === 401 || response.status === 403) fail('V2_REGISTRATION_DENIED');
  if (!response.ok) fail('V2_REGISTRATION_UNAVAILABLE');
  const reader = response.body?.getReader();
  if (!reader) fail('V2_REGISTRATION_UNAVAILABLE');
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  try {
    while (true) {
      const chunk = await reader.read();
      if (chunk.done) break;
      bytes += chunk.value.byteLength;
      if (bytes > 8192) {
        await reader.cancel();
        fail('V2_REGISTRATION_UNAVAILABLE');
      }
      chunks.push(chunk.value);
    }
  } finally {
    reader.releaseLock();
  }
  const raw = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks));
  return scope(JSON.parse(raw));
}
async function body(request: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const value of request) {
    const chunk = Buffer.from(value);
    size += chunk.length;
    if (size > 16 * 1024 * 1024) fail('V2_REQUEST_TOO_LARGE');
    chunks.push(chunk);
  }
  return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)));
}
function json(response: ServerResponse, status: number, value: unknown): void {
  if (response.writableEnded || response.destroyed) return;
  response.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
  response.end(JSON.stringify(value));
}

export async function startOpenCodeV2(
  context: OpenCodeV2Context,
  rawProvision: unknown,
  dependencies: OpenCodeV2Dependencies = {},
): Promise<OpenCodeV2Handle> {
  const provision = parseOpenCodeV2Provision(rawProvision);
  const options = object(context.options);
  keys(options, ['targetId', 'generation']);
  if (options.targetId !== provision.targetId || options.generation !== provision.generation)
    fail('V2_TARGET_MISMATCH');
  if (
    typeof context.app?.version !== 'string' ||
    context.app.version.length > 96 ||
    !openCodeV2HostVersion.test(context.app.version) ||
    typeof context.session?.get !== 'function' ||
    typeof context.session?.prompt !== 'function' ||
    typeof context.session?.wait !== 'function' ||
    typeof context.event?.subscribe !== 'function' ||
    typeof context.mcp?.transform !== 'function' ||
    typeof context.rpc?.register !== 'function'
  ) {
    if (!dependencies.register) {
      const version = context.app?.version;
      const response = await fetch(provision.nodeUrl + '/integrations/opencode-v2/register', {
        method: 'POST',
        redirect: 'error',
        signal: AbortSignal.timeout(1500),
        headers: {
          authorization: 'Bearer ' + provision.credential,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          kind: 'unsupported-host',
          nodeId: provision.nodeId,
          targetId: provision.targetId,
          generation: provision.generation,
          version:
            typeof version === 'string' && /^[0-9A-Za-z.+-]{1,96}$/.test(version)
              ? version
              : undefined,
        }),
      }).catch(() => undefined);
      await response?.body?.cancel().catch(() => {});
    }
    fail('V2_HOST_UNSUPPORTED');
  }
  const workspace = text(context.location.directory, 4000);
  const now = dependencies.now ?? Date.now;
  const timeout = Math.min(Math.max(integer(dependencies.timeoutMs ?? 10_000), 1), 60_000);
  const maxWaits = Math.min(Math.max(integer(dependencies.maxWaits ?? 64), 1), 64);
  const maxAttempts = Math.min(Math.max(integer(dependencies.maxAttempts ?? 64), 1), 64);
  const maxNativePrompts = Math.min(Math.max(integer(dependencies.maxNativePrompts ?? 64), 1), 64);
  const bootId = randomUUID(),
    bridgeCredential = randomBytes(32).toString('hex');
  const abort = new AbortController();
  const sessions = new Map<string, BoundSession>();
  // A model can bind from a turn whose execution.started event already arrived.
  // These location-local hints carry no authority and expire at the end of activity.
  const beforeBind = new Map<string, SessionActivity>();
  // An out-of-order step must not undo a later retry or terminal event.
  const stepBarriers = new Map<string, { created: number; seq?: number }>();
  // Uncancellable host waits remain here until actual settlement, even after revoke.
  const waits = new Map<string, Wait>();
  const attempts = new Map<string, Attempt>();
  // Retired authority does not cancel host calls; release slots only on actual settlement.
  let nativePrompts = 0;
  const pendingSubmits = new Set<string>();
  const proofs = new Map<string, IdentityProof>();
  const requests = new Set<ServerResponse>();
  let currentScope: OpenCodeV2Scope | undefined;
  let eventResponse: ServerResponse | undefined;
  let closed = false,
    nativeArmed = false,
    authoritySerial = 0;
  let registration: Awaited<ReturnType<OpenCodeV2Context['rpc']['register']>> | undefined;
  let route: Awaited<ReturnType<OpenCodeV2Context['mcp']['transform']>> | undefined;
  let server: http.Server | undefined;
  let reattach: (() => void) | undefined;
  let reconnectTimer: NodeJS.Timeout | undefined;
  let closing: Promise<void> | undefined;
  let rejectBarrier: ((error: Error) => void) | undefined;
  let resolveBarrier: (() => void) | undefined;
  const barrierNonce = randomUUID();
  const rpcId = 'ncf.agent-interconnect.opencode-v2.' + bootId;
  const barrierType = ('rpc.' + rpcId + '.barrier') as `rpc.${string}`;

  const active = (bound: BoundSession): boolean =>
    !closed &&
    nativeArmed &&
    !!eventResponse &&
    !eventResponse.destroyed &&
    !eventResponse.writableEnded &&
    sessions.get(bound.owner.chatId) === bound;
  const base = (bound: BoundSession): EvidenceBase => ({
    scope: currentScope!,
    authorityRevision: bound.authorityRevision,
    receiveRevision: bound.receiveRevision,
  });
  const captured = (attempt: Attempt) => ({
    scope: currentScope!,
    authorityRevision: attempt.authorityRevision,
    receiveRevision: attempt.receiveRevision,
    owner: attempt.command.owner,
    nonce: attempt.command.nonce,
    attemptId: attempt.command.attemptId,
    hostMessageId: attempt.command.hostMessageId,
    outboundHash: attempt.command.outboundHash,
  });
  const attemptCurrent = (attempt: Attempt): boolean =>
    active(attempt.bound) && attempt.bound.authorityRevision === attempt.authorityRevision;
  const publish = (value: OpenCodeV2Evidence): void => {
    const parsed = parseOpenCodeV2Evidence(value);
    if (!eventResponse || eventResponse.destroyed || eventResponse.writableEnded) return;
    if (eventResponse.writableLength > 512 * 1024) {
      const previous = eventResponse;
      eventResponse = undefined;
      revokeAll('V2_CHANNEL_OVERFLOW');
      previous.end();
      return;
    }
    eventResponse.write('data: ' + JSON.stringify(parsed) + '\n\n');
  };
  // Keep a bounded set of late witnesses without occupying a session's
  // submission slot. Unsettled native calls still count against capacity.
  const late = new Map<string, Attempt>();
  const detach = (attempt: Attempt) => {
    const id = attempt.command.attemptId;
    if (attempts.get(id) !== attempt) return;
    attempts.delete(id);
    if (!attempt.failed && attemptCurrent(attempt)) {
      late.set(id, attempt);
      if (late.size > maxAttempts) late.delete(late.keys().next().value!);
    }
  };
  const uncertain = (
    attempt: Attempt,
    reasonCode: string,
    invalidWitness = true,
  ): OpenCodeV2Evidence => {
    attempt.failed ||= invalidWitness;
    const result: OpenCodeV2Evidence = { kind: 'uncertain', ...captured(attempt), reasonCode };
    publish(result);
    const bound = attempt.bound;
    if (attemptCurrent(attempt) && bound.attempt === attempt) {
      bound.attempt = undefined;
      if (attempt.returned || attempt.failed) detach(attempt);
      bound.requested = true;
      pump();
    }
    return result;
  };
  const revoke = (bound: BoundSession, reasonCode: string): void => {
    bound.authorityRevision = ++authoritySerial;
    bound.receiveRevision++;
    bound.requested = false;
    if (bound.arm) bound.arm.consumed = true;
    if (bound.attempt) {
      const attempt = bound.attempt;
      uncertain(attempt, reasonCode);
      if (attempt.timer) clearTimeout(attempt.timer);
      if (attempts.get(attempt.command.attemptId) === attempt)
        attempts.delete(attempt.command.attemptId);
      bound.attempt = undefined;
    }
    for (const [id, item] of attempts) if (item.bound === bound) attempts.delete(id);
    for (const [id, item] of late) if (item.bound === bound) late.delete(id);
    publish({ kind: 'revoked', ...base(bound), owner: bound.owner, reasonCode });
    sessions.delete(bound.owner.chatId);
  };
  const revokeAll = (reason: string): void => {
    beforeBind.clear();
    stepBarriers.clear();
    for (const proof of proofs.values()) proof.valid = false;
    for (const bound of [...sessions.values()]) revoke(bound, reason);
  };
  const finish = (attempt: Attempt): void => {
    if (
      attempt.projected ||
      attempt.failed ||
      !attempt.returned ||
      !attempt.event ||
      !attemptCurrent(attempt)
    )
      return;
    attempt.projected = true;
    if (attempt.timer) clearTimeout(attempt.timer);
    publish({
      kind: 'projected',
      ...captured(attempt),
      canonicalHash: attempt.canonicalHash,
      nativeEvent: attempt.event,
    });
    attempts.delete(attempt.command.attemptId);
    late.delete(attempt.command.attemptId);
    if (attempt.bound.attempt === attempt) {
      attempt.bound.attempt = undefined;
      pump();
    }
  };
  const snapshot = async (sessionID: string): Promise<SessionInfo> => {
    const info = await context.session.get({ sessionID });
    if (
      info.id !== sessionID ||
      info.location?.directory !== workspace ||
      (info.location.workspaceID !== undefined &&
        info.location.workspaceID !== context.location.workspaceID) ||
      (context.location.project !== undefined && info.projectID !== context.location.project.id) ||
      typeof info.projectID !== 'string' ||
      !info.projectID ||
      !Number.isSafeInteger(info.time?.created)
    )
      fail('V2_SESSION_MISMATCH');
    return info;
  };
  const ready = (bound: BoundSession, delivery: OpenCodeV2Prompt['delivery']): void => {
    const previous = bound.arm;
    if (previous && !previous.consumed) {
      if (previous.receiveRevision === bound.receiveRevision && previous.delivery === delivery)
        return;
      // A submit can cross a readiness update in transit. Only retired, never-used
      // grants can prove that the old request did not reach the native host.
      bound.unusedArms.add(previous.id);
      if (bound.unusedArms.size > 32)
        bound.unusedArms.delete(bound.unusedArms.values().next().value!);
    }
    const arm: Arm = {
      id: randomUUID(),
      delivery,
      consumed: false,
      authorityRevision: bound.authorityRevision,
      receiveRevision: bound.receiveRevision,
    };
    bound.arm = arm;
    publish({
      kind: 'ready',
      ...base(bound),
      owner: bound.owner,
      armId: arm.id,
      ...(delivery === 'steer' && { delivery }),
    });
  };
  const pump = (): void => {
    if (closed || !nativeArmed || !eventResponse || eventResponse.writableEnded) return;
    for (const bound of sessions.values()) {
      const id = bound.owner.chatId;
      if (!bound.requested || bound.attempt || bound.preflight || bound.compacting) continue;
      if (bound.busy) {
        bound.requested = false;
        ready(bound, 'steer');
        continue;
      }
      if (waits.has(id) || waits.size >= maxWaits) continue;
      bound.requested = false;
      const wait: Wait = { bound, receiveRevision: bound.receiveRevision, expired: false };
      waits.set(id, wait);
      wait.timer = setTimeout(() => {
        wait.expired = true;
        if (active(bound) && wait.receiveRevision === bound.receiveRevision) {
          bound.receiveRevision++;
          if (bound.arm) bound.arm.consumed = true;
          publish({
            kind: 'revoked',
            ...base(bound),
            owner: bound.owner,
            reasonCode: 'V2_WAIT_TIMEOUT',
          });
        }
      }, timeout);
      wait.timer.unref();
      void Promise.resolve()
        .then(() => context.session.wait({ sessionID: id }))
        .then(
          () => {
            if (wait.expired || !active(bound) || wait.receiveRevision !== bound.receiveRevision)
              return;
            ready(bound, 'queue');
          },
          () => {
            if (!wait.expired && active(bound) && wait.receiveRevision === bound.receiveRevision) {
              bound.receiveRevision++;
              publish({
                kind: 'revoked',
                ...base(bound),
                owner: bound.owner,
                reasonCode: 'V2_WAIT_UNAVAILABLE',
              });
            }
          },
        )
        .finally(() => {
          if (wait.timer) clearTimeout(wait.timer);
          if (waits.get(id) === wait) waits.delete(id);
          // Only a latched current bind/arm/native idle trigger requests another wait.
          pump();
        });
    }
  };
  const dispatch = (event: HostEvent): void => {
    if (closed) return;
    if (
      event.location?.workspaceID !== undefined &&
      event.location.workspaceID !== context.location.workspaceID
    )
      return;
    if (
      event.type === barrierType &&
      event.data?.nonce === barrierNonce &&
      event.location?.directory === workspace
    ) {
      nativeArmed = true;
      resolveBarrier?.();
      return;
    }
    if (event.type === 'location.shutdown') {
      if (event.location?.directory && event.location.directory !== workspace) return;
      nativeArmed = false;
      revokeAll('V2_LOCATION_ENDED');
      return;
    }
    const id = event.data?.sessionID;
    if (typeof id !== 'string') return;
    if (event.location?.directory && event.location.directory !== workspace) return;
    if (event.type === 'session.deleted' || event.type === 'session.moved') {
      // The host can also publish the move to the destination location.
      if (
        event.type === 'session.moved' &&
        object(event.data.location ?? {}).directory === workspace
      )
        return;
      beforeBind.delete(id);
      stepBarriers.delete(id);
      for (const proof of proofs.values()) if (proof.sessionID === id) proof.valid = false;
      const bound = sessions.get(id);
      if (bound)
        revoke(bound, event.type === 'session.moved' ? 'V2_SESSION_MOVED' : 'V2_SESSION_ENDED');
      return;
    }
    if (event.type === 'session.inbox.delivered') {
      for (const attempt of [...attempts.values(), ...late.values()]) {
        if (
          attempt.command.owner.chatId !== id ||
          attempt.command.hostMessageId !== event.data.inboxID ||
          !attemptCurrent(attempt)
        )
          continue;
        if (
          !event.durable ||
          event.durable.aggregateID !== id ||
          event.durable.version !== 1 ||
          !Number.isSafeInteger(event.durable.seq) ||
          event.durable.seq < 0 ||
          typeof event.id !== 'string' ||
          !event.id
        ) {
          uncertain(attempt, 'V2_DELIVERED_INVALID');
          continue;
        }
        if (!attempt.event) attempt.event = { id: event.id, seq: event.durable.seq };
        finish(attempt);
      }
      return;
    }
    const bound = sessions.get(id);
    // A revert edits history in place. Renew the receive grant without retiring
    // the owner or replaying an issued prompt. Submit still verifies the session.
    const reverted = event.type === 'session.revert.committed';
    // Execution events drive current v2 hosts. Older hosts may report session.status instead.
    const status = event.type === 'session.status' ? object(event.data.status).type : undefined;
    // Provider retries resume inside the same execution. The next step is
    // positive evidence of activity even without a second execution.started.
    const step = event.type === 'session.step.started';
    const busy = step || event.type === 'session.execution.started' || status === 'busy';
    const idle =
      event.type === 'session.execution.succeeded' ||
      event.type === 'session.execution.failed' ||
      event.type === 'session.execution.interrupted' ||
      event.type === 'session.idle' ||
      status === 'idle';
    const retry = event.type === 'session.retry.scheduled' || status === 'retry';
    if (step || idle || retry) {
      if (event.durable && event.durable.aggregateID !== id) return;
      const seq = event.durable?.seq;
      const barrier = stepBarriers.get(id);
      if (
        barrier &&
        (barrier.seq !== undefined && seq !== undefined
          ? seq <= barrier.seq
          : event.created < barrier.created)
      )
        return;
      if (!step) {
        stepBarriers.delete(id);
        stepBarriers.set(id, { created: event.created, seq });
        if (stepBarriers.size > 256) stepBarriers.delete(stepBarriers.keys().next().value!);
      }
    }
    const compactStart = event.type === 'session.compaction.started';
    const compactEnd =
      event.type === 'session.compaction.ended' || event.type === 'session.compaction.failed';
    const compact = bound?.compact;
    if (
      bound &&
      compact &&
      active(bound) &&
      event.durable?.aggregateID === id &&
      Number.isSafeInteger(event.durable.seq)
    ) {
      if (compactStart)
        compact.start =
          event.data.reason === 'manual' && event.data.inputID === 'msg_' + compact.nonce
            ? event.durable.seq
            : undefined;
      if (
        compactEnd &&
        event.data.reason === 'manual' &&
        compact.start !== undefined &&
        event.durable.seq > compact.start
      ) {
        bound.compact = undefined;
        publish({
          ...base(bound),
          kind: 'compact',
          owner: bound.owner,
          nonce: compact.nonce,
          status: event.type === 'session.compaction.ended' ? 'completed' : 'failed',
        });
      }
    }
    if (
      busy ||
      idle ||
      compactStart ||
      compactEnd ||
      reverted ||
      event.type === 'session.status' ||
      retry
    ) {
      const activity = bound ?? beforeBind.get(id) ?? {};
      // Keep an existing steer grant during backoff. The host may report the
      // next step only after it has already sampled its inbox.
      if ((busy || retry) && activity.busy) return;
      if (compactStart || compactEnd) activity.compacting = compactStart;
      else if (!reverted) activity.busy = busy;
      if (!bound) {
        if (activity.busy || activity.compacting) {
          beforeBind.set(id, activity);
          if (beforeBind.size > 256) beforeBind.delete(beforeBind.keys().next().value!);
        } else beforeBind.delete(id);
        return;
      }
      bound.receiveRevision++;
      if (!idle)
        publish({
          kind: 'revoked',
          ...base(bound),
          owner: bound.owner,
          reasonCode: 'V2_RECEIVE_CHANGED',
        });
      bound.requested = !bound.compacting && (idle || busy || compactEnd || reverted);
      pump();
    }
  };
  const dispose = (): Promise<void> => {
    if (closing) return closing;
    closed = true;
    if (reconnectTimer) clearTimeout(reconnectTimer);
    nativeArmed = false;
    rejectBarrier?.(new Error('V2_DISPOSED'));
    revokeAll('V2_DISPOSED');
    for (const wait of waits.values()) if (wait.timer) clearTimeout(wait.timer);
    for (const attempt of attempts.values()) if (attempt.timer) clearTimeout(attempt.timer);
    abort.abort();
    eventResponse?.end();
    for (const response of requests) json(response, 503, { error: 'V2_DISPOSED' });
    closing = (async () => {
      await route?.dispose();
      await registration?.dispose();
      if (server?.listening)
        await new Promise<void>((resolve, reject) => {
          server!.close((error) => (error ? reject(error) : resolve()));
          server!.closeIdleConnections();
          server!.closeAllConnections();
        });
      // Never await uncancellable native waits or an already issued host prompt.
    })();
    return closing;
  };
  const execute = async (
    command: OpenCodeV2Command,
    isRequestCurrent: () => boolean,
  ): Promise<OpenCodeV2Evidence | { revoked: true }> => {
    if (closed || !nativeArmed || !currentScope || !same(command.scope, currentScope))
      fail('V2_SCOPE_UNAVAILABLE');
    if (command.kind === 'identity') {
      for (const [key, proof] of proofs) {
        if (proof.expires <= now()) {
          proof.valid = false;
          if (!proof.pending) proofs.delete(key);
        }
      }
      if (
        command.expiresAt <= now() ||
        command.expiresAt > now() + 60_000 ||
        proofs.has(command.nonce) ||
        proofs.size >= 512
      )
        fail('V2_NONCE_UNAVAILABLE');
      const proof: IdentityProof = {
        sessionID: command.sessionID,
        expires: command.expiresAt,
        valid: true,
        pending: true,
      };
      proofs.set(command.nonce, proof);
      let info: SessionInfo;
      try {
        info = await snapshot(command.sessionID);
      } catch {
        proof.valid = false;
        throw new Error('V2_SESSION_UNAVAILABLE');
      } finally {
        proof.pending = false;
      }
      if (closed || !nativeArmed || !proof.valid || proof.expires <= now() || !isRequestCurrent())
        fail('V2_SCOPE_UNAVAILABLE');
      proof.projectID = info.projectID;
      proof.created = info.time.created;
      const result: OpenCodeV2Evidence = {
        kind: 'identity',
        scope: currentScope,
        authorityRevision: authoritySerial,
        receiveRevision: 0,
        nonce: command.nonce,
        sessionID: command.sessionID,
        projectID: info.projectID,
        workspace,
        sessionCreated: info.time.created,
        ...(info.location.workspaceID !== undefined && { workspaceID: info.location.workspaceID }),
        sessionFingerprint: openCodeV2Fingerprint(
          provision.targetId,
          provision.generation,
          workspace,
          info.location.workspaceID,
          info.projectID,
          info.id,
          info.time.created,
        ),
      };
      return result;
    }
    if (command.kind === 'bind') {
      const proof = proofs.get(command.nonce);
      if (
        !proof?.valid ||
        proof.pending ||
        proof.consumed ||
        proof.expires <= now() ||
        proof.sessionID !== command.owner.chatId ||
        !proof.projectID ||
        sessions.size >= 64
      )
        fail('V2_BIND_UNAVAILABLE');
      proof.pending = true;
      proof.consumed = true;
      let info: SessionInfo;
      try {
        info = await snapshot(command.owner.chatId);
      } finally {
        proof.pending = false;
        if (proofs.get(command.nonce) === proof) proofs.delete(command.nonce);
      }
      if (
        closed ||
        !nativeArmed ||
        !proof.valid ||
        proof.expires <= now() ||
        info.projectID !== proof.projectID ||
        info.time.created !== proof.created ||
        !isRequestCurrent()
      )
        fail('V2_BIND_UNAVAILABLE');
      const previous = sessions.get(command.owner.chatId);
      const activity = previous ?? beforeBind.get(command.owner.chatId);
      beforeBind.delete(command.owner.chatId);
      if (previous) revoke(previous, 'V2_OWNER_REPLACED');
      const bound: BoundSession = {
        owner: command.owner,
        projectID: info.projectID,
        created: info.time.created,
        authorityRevision: ++authoritySerial,
        receiveRevision: 0,
        requested: true,
        busy: activity?.busy,
        compacting: activity?.compacting,
        unusedArms: new Set(),
      };
      sessions.set(command.owner.chatId, bound);
      pump();
      return { kind: 'arming', ...base(bound), owner: bound.owner, nonce: command.nonce };
    }
    const bound = sessions.get(command.owner.chatId);
    if (!bound || !active(bound) || !same(command.owner, bound.owner)) fail('V2_OWNER_UNAVAILABLE');
    if (command.kind === 'compact') {
      const result = (status: 'failed' | 'pending' | 'unsupported'): OpenCodeV2Evidence => ({
        ...base(bound),
        kind: 'compact',
        owner: bound.owner,
        nonce: command.nonce,
        status,
      });
      if (!context.session.compact) return result('unsupported');
      const sessionID = command.owner.chatId;
      const info = await snapshot(sessionID);
      if (
        !active(bound) ||
        (bound.compact && bound.compact.expires > Date.now()) ||
        bound.created !== info.time.created ||
        bound.projectID !== info.projectID
      )
        return result('failed');
      bound.compact = { nonce: command.nonce, expires: Date.now() + 300000 };
      await context.session.compact({ sessionID, id: 'msg_' + command.nonce, delivery: 'queue' });
      return result('pending');
    }
    if (command.kind === 'revoke') {
      revoke(bound, 'V2_OWNER_REVOKED');
      return { revoked: true };
    }
    if (command.kind === 'arm') {
      bound.requested = true;
      pump();
      return { kind: 'arming', ...base(bound), owner: bound.owner, nonce: command.nonce };
    }
    if (command.kind !== 'submit') fail('V2_INVALID_COMMAND');
    const arm = bound.arm;
    const noBody = (reasonCode: string): OpenCodeV2Evidence => {
      if (arm?.id === command.armId) arm.consumed = true;
      const value: OpenCodeV2Evidence = {
        kind: 'not-released',
        ...base(bound),
        owner: bound.owner,
        nonce: command.nonce,
        attemptId: command.attemptId,
        hostMessageId: command.hostMessageId,
        outboundHash: command.outboundHash,
        reasonCode,
      };
      publish(value);
      pump();
      return value;
    };
    if (
      bound.unusedArms.has(command.armId) &&
      !attempts.has(command.attemptId) &&
      !late.has(command.attemptId) &&
      !pendingSubmits.has(command.attemptId)
    )
      return noBody('V2_ARM_CHANGED');
    if (
      !arm ||
      arm.id !== command.armId ||
      arm.consumed ||
      bound.attempt ||
      bound.preflight ||
      attempts.has(command.attemptId) ||
      late.has(command.attemptId) ||
      pendingSubmits.has(command.attemptId)
    )
      fail('V2_ARM_UNAVAILABLE');
    if (
      arm.delivery !== (command.delivery ?? 'queue') ||
      arm.receiveRevision !== bound.receiveRevision ||
      arm.authorityRevision !== bound.authorityRevision
    )
      return noBody('V2_ARM_CHANGED');
    if (attempts.size + pendingSubmits.size >= maxAttempts) return noBody('V2_ATTEMPT_CAPACITY');
    if (nativePrompts >= maxNativePrompts) return noBody('V2_NATIVE_PROMPT_CAPACITY');
    const authority = bound.authorityRevision;
    bound.preflight = command.nonce;
    pendingSubmits.add(command.attemptId);
    let info: SessionInfo;
    try {
      info = await snapshot(bound.owner.chatId);
    } catch {
      if (!active(bound) || bound.authorityRevision !== authority) fail('V2_SCOPE_UNAVAILABLE');
      return noBody('V2_PREFLIGHT_UNAVAILABLE');
    } finally {
      if (bound.preflight === command.nonce) bound.preflight = undefined;
      pendingSubmits.delete(command.attemptId);
    }
    if (!active(bound) || bound.authorityRevision !== authority) fail('V2_SCOPE_UNAVAILABLE');
    if (info.projectID !== bound.projectID || info.time.created !== bound.created)
      fail('V2_SESSION_MISMATCH');
    if (arm.consumed || bound.attempt) fail('V2_ARM_UNAVAILABLE');
    if (arm.receiveRevision !== bound.receiveRevision) return noBody('V2_ARM_CHANGED');
    if (attempts.size >= maxAttempts) return noBody('V2_ATTEMPT_CAPACITY');
    if (nativePrompts >= maxNativePrompts) return noBody('V2_NATIVE_PROMPT_CAPACITY');
    if (!isRequestCurrent()) return noBody('V2_REQUEST_CANCELLED');
    const input = openCodeV2Prompt(
      bound.owner.chatId,
      command.hostMessageId,
      command.text,
      arm.delivery,
    );
    const attempt: Attempt = {
      command,
      bound,
      authorityRevision: authority,
      receiveRevision: ++bound.receiveRevision,
      returned: false,
      projected: false,
      failed: false,
      canonicalHash: digest(JSON.stringify({ text: command.text })),
    };
    arm.consumed = true;
    bound.attempt = attempt;
    bound.requested = false;
    attempts.set(command.attemptId, attempt);
    // No await separates the final local arm CAS from the sole native invocation.
    let returned: Promise<InboxUser>;
    nativePrompts++;
    try {
      returned = context.session.prompt(input);
    } catch {
      nativePrompts--;
      return uncertain(attempt, 'V2_PROMPT_UNCERTAIN');
    }
    const validate = returned
      .finally(() => {
        nativePrompts--;
      })
      .then((value) => {
        if (!attemptCurrent(attempt)) fail('V2_SCOPE_UNAVAILABLE');
        const raw = object(value),
          payload = object(raw.payload);
        const legacyTime = Object.hasOwn(raw, 'timeCreated');
        keys(raw, [
          'id',
          'sessionID',
          'type',
          legacyTime ? 'timeCreated' : 'time',
          'delivery',
          'payload',
        ]);
        if (legacyTime) integer(raw.timeCreated);
        else {
          const time = object(raw.time);
          keys(time, ['created']);
          integer(time.created);
        }
        if (
          raw.id !== command.hostMessageId ||
          raw.sessionID !== bound.owner.chatId ||
          raw.type !== 'user' ||
          raw.delivery !== input.delivery ||
          payload.text !== command.text
        )
          fail('V2_POSTHOOK_MISMATCH');
        if (
          Object.keys(payload).some(
            (key) => !['text', 'files', 'agents', 'skills', 'metadata'].includes(key),
          )
        )
          fail('V2_POSTHOOK_MISMATCH');
        for (const key of ['files', 'agents', 'skills'])
          if (payload[key] !== undefined && (!Array.isArray(payload[key]) || payload[key].length))
            fail('V2_POSTHOOK_MISMATCH');
        if (payload.metadata !== undefined && Object.keys(object(payload.metadata)).length)
          fail('V2_POSTHOOK_MISMATCH');
        attempt.returned = true;
        if (bound.attempt !== attempt) detach(attempt);
        publish({ kind: 'submitted', ...captured(attempt), canonicalHash: attempt.canonicalHash });
        finish(attempt);
        return {
          kind: 'submitted',
          ...captured(attempt),
          canonicalHash: attempt.canonicalHash,
        } as OpenCodeV2Evidence;
      })
      .catch(() => {
        const result = uncertain(attempt, 'V2_PROMPT_UNCERTAIN');
        detach(attempt);
        return result;
      });
    const timed = new Promise<OpenCodeV2Evidence>((resolve) => {
      attempt.timer = setTimeout(
        () => resolve(uncertain(attempt, 'V2_PROMPT_TIMEOUT', false)),
        timeout,
      );
      attempt.timer.unref();
    });
    const result = await Promise.race([validate, timed]);
    if (attempt.timer && (attempt.projected || attempt.failed)) clearTimeout(attempt.timer);
    return result;
  };

  try {
    registration = await context.rpc.register(
      {
        id: rpcId,
        methods: {},
        events: {
          barrier: {
            schema: {
              type: 'object',
              properties: { nonce: { type: 'string' } },
              required: ['nonce'],
              additionalProperties: false,
            },
          },
        },
      },
      {},
    );
    const barrier = new Promise<void>((resolve, reject) => {
      resolveBarrier = resolve;
      rejectBarrier = reject;
    });
    const iterable = context.event.subscribe({
      types: [
        barrierType,
        'location.shutdown',
        'session.inbox.delivered',
        'session.status',
        'session.idle',
        'session.execution.started',
        'session.step.started',
        'session.execution.succeeded',
        'session.execution.failed',
        'session.execution.interrupted',
        'session.retry.scheduled',
        'session.deleted',
        'session.moved',
        'session.revert.committed',
        'session.compaction.started',
        'session.compaction.failed',
        'session.compaction.ended',
      ],
      signal: abort.signal,
    });
    void (async () => {
      try {
        for await (const event of iterable) dispatch(event);
      } catch {
        rejectBarrier?.(new Error('V2_STREAM_UNAVAILABLE'));
      } finally {
        nativeArmed = false;
        revokeAll('V2_STREAM_ENDED');
        rejectBarrier?.(new Error('V2_STREAM_UNAVAILABLE'));
      }
    })();
    void registration.events
      .emit('barrier', { nonce: barrierNonce })
      .catch(() => rejectBarrier?.(new Error('V2_BARRIER_UNAVAILABLE')));
    let barrierTimer: NodeJS.Timeout | undefined;
    try {
      await Promise.race([
        barrier,
        new Promise<never>((_, reject) => {
          barrierTimer = setTimeout(() => reject(new Error('V2_BARRIER_TIMEOUT')), timeout);
        }),
      ]);
    } finally {
      if (barrierTimer) clearTimeout(barrierTimer);
    }
    if (closed || !nativeArmed) fail('V2_STREAM_UNAVAILABLE');
    server = http.createServer({ maxHeaderSize: 8192 }, (request, response) => {
      if (closed || requests.size >= 32) {
        response.setHeader('connection', 'close');
        json(response, 503, { error: 'V2_BRIDGE_CAPACITY' });
        return;
      }
      requests.add(response);
      response.once('close', () => requests.delete(response));
      void (async () => {
        const address = server!.address();
        const port = address && typeof address !== 'string' ? address.port : 0;
        if (
          request.headers.origin !== undefined ||
          request.headers.host !== '127.0.0.1:' + port ||
          !credentialEqual(request.headers.authorization, 'Bearer ' + bridgeCredential)
        ) {
          response.setHeader('connection', 'close');
          json(response, 401, { error: 'V2_AUTH' });
          return;
        }
        if (request.method === 'GET' && request.url === '/events') {
          if (eventResponse && !eventResponse.destroyed) {
            json(response, 409, { error: 'V2_CONSUMER_EXISTS' });
            return;
          }
          eventResponse = response;
          response.writeHead(200, {
            'content-type': 'text/event-stream',
            'x-ncf-compact': '1',
            'cache-control': 'no-store',
          });
          response.write(': connected\n\n');
          pump();
          response.once('close', () => {
            if (eventResponse !== response) return;
            eventResponse = undefined;
            revokeAll('V2_CHANNEL_ENDED');
            reattach?.();
          });
          return;
        }
        if (request.method !== 'POST' || request.url !== '/command') {
          json(response, 404, { error: 'V2_ROUTE' });
          return;
        }
        const command = parseOpenCodeV2Command(await body(request));
        const result = await execute(command, () => !response.destroyed && !response.writableEnded);
        json(response, 200, result);
      })().catch(() => json(response, 409, { error: 'V2_COMMAND_UNAVAILABLE' }));
    });
    server.requestTimeout = 10_000;
    await new Promise<void>((resolve, reject) => {
      server!.once('error', reject);
      server!.listen(0, '127.0.0.1', resolve);
    });
    const address = server.address();
    if (!address || typeof address === 'string') fail('V2_BRIDGE_UNAVAILABLE');
    const request: OpenCodeV2Registration = {
      protocol: 2,
      nodeId: provision.nodeId,
      targetId: provision.targetId,
      generation: provision.generation,
      bootId,
      workspace,
      appVersion: context.app.version,
      bridgeUrl: 'http://127.0.0.1:' + address.port,
      bridgeCredential,
      instanceCredential: randomBytes(32).toString('hex'),
    };
    let streamRevision = 0;
    const attach = async (restoring = false) => {
      const revision = streamRevision;
      let registered: OpenCodeV2Scope;
      let registrationTimer: NodeJS.Timeout | undefined;
      try {
        registered = await Promise.race([
          (dependencies.register ?? registerNode)(request, provision, abort.signal),
          new Promise<never>((_, reject) => {
            registrationTimer = setTimeout(
              () => reject(new Error('V2_REGISTRATION_UNAVAILABLE')),
              timeout,
            );
          }),
        ]);
      } catch (error) {
        if (restoring && error instanceof Error && error.message === 'V2_REGISTRATION_DENIED')
          fail('V2_REGISTRATION_DENIED');
        fail('V2_REGISTRATION_UNAVAILABLE');
      } finally {
        if (registrationTimer) clearTimeout(registrationTimer);
      }
      const nextScope = scope(registered);
      if (
        closed ||
        revision !== streamRevision ||
        !nativeArmed ||
        nextScope.nodeId !== provision.nodeId ||
        nextScope.targetId !== provision.targetId ||
        nextScope.generation !== provision.generation ||
        nextScope.bootId !== bootId
      )
        fail('V2_REGISTRATION_MISMATCH');
      currentScope = nextScope;
      const instanceCredential = request.instanceCredential!;
      await route?.dispose();
      const endpoint =
        provision.nodeUrl +
        '/integrations/opencode-v2/' +
        provision.targetId +
        '/' +
        provision.generation;
      const installed = await context.mcp.transform((editor) => {
        const name = 'ncf_agent_interconnect';
        const entry = editor.get(name);
        if (
          entry?.type !== 'remote' ||
          entry.url !== endpoint + '/mcp' ||
          entry.headers?.Authorization !== 'Bearer ' + provision.credential
        )
          return;
        editor.update(name, (remote) => {
          remote.url = endpoint + '/' + bootId + '/mcp';
          remote.headers = {
            ...remote.headers,
            'x-ncf-opencode-instance': instanceCredential,
            ...(restoring && { 'x-ncf-opencode-epoch': nextScope.nodeEpoch }),
          };
        });
      });
      if (closed || revision !== streamRevision) await installed.dispose();
      else route = installed;
    };
    let reconnecting = false;
    let delay = 100;
    const schedule = () => {
      if (closed || !nativeArmed || reconnecting || reconnectTimer) return;
      reconnectTimer = setTimeout(async () => {
        reconnectTimer = undefined;
        if (closed || !nativeArmed) return;
        reconnecting = true;
        try {
          await attach(true);
          delay = 100;
        } catch (error) {
          if (error instanceof Error && error.message === 'V2_REGISTRATION_DENIED') {
            reattach = undefined;
            return;
          }
          currentScope = undefined;
          delay = Math.min(delay * 2, 30_000);
        } finally {
          reconnecting = false;
          if (reattach && (!eventResponse || !currentScope)) schedule();
        }
      }, delay);
      reconnectTimer.unref();
    };
    reattach = () => {
      if (closed || !nativeArmed) return;
      currentScope = undefined;
      streamRevision++;
      schedule();
    };
    await attach();
    return { dispose };
  } catch (error) {
    await dispose();
    throw error;
  }
}

// The OpenCode process outlives individual directory plugins. Keep one
// authenticated, content-free wake stream per server and installation.
interface LocationWake {
  ticket: string;
  sessionID: string;
  workspace: string;
  fingerprint: string;
  previousGeneration?: string;
}
type HostAPI = (route: string, move?: string) => Promise<unknown>;

export async function wakeOpenCodeLocation(
  input: LocationWake,
  targetId: string,
  generation: string,
  api: HostAPI,
  current: () => boolean,
  authorizeMove: () => Promise<boolean>,
): Promise<string> {
  const id = session(input.sessionID);
  const route = '/api/session/' + encodeURIComponent(id);
  const read = async () => {
    const info = object(object(await api(route)).data);
    const location = object(info.location);
    const directory = text(location.directory, 4000);
    const project = text(info.projectID);
    const created = integer(object(info.time).created);
    const workspaceID = location.workspaceID === undefined ? undefined : text(location.workspaceID);
    if (
      info.id !== id ||
      !isAbsolute(directory) ||
      !current() ||
      object(info.time).archived ||
      ![generation, input.previousGeneration].some(
        (salt) =>
          salt &&
          openCodeV2Fingerprint(
            targetId,
            salt,
            input.workspace,
            workspaceID,
            project,
            id,
            created,
          ) === input.fingerprint,
      )
    )
      fail('V2_SESSION_MISMATCH');
    return { directory, project, workspaceID, time: object(info.time) };
  };
  const info = await read();
  const load = async (directory: string) => {
    if (!current() || !isAbsolute(directory) || (await realpath(directory)) !== directory)
      fail('V2_LOCATION_UNAVAILABLE');
    const location = object(
      await api('/api/location?location%5Bdirectory%5D=' + encodeURIComponent(directory)),
    );
    if (location.directory !== directory || object(location.project).id !== info.project)
      fail('V2_SESSION_MISMATCH');
  };
  const exists = await lstat(info.directory).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error;
    return undefined;
  });
  if (exists) {
    if (!exists.isDirectory()) fail('V2_LOCATION_UNAVAILABLE');
    await load(info.directory);
    return info.directory;
  }
  // Only a missing local directory permits a move. Keep the original session
  // and the host's verified project. Never infer a destination from a name.
  if (info.workspaceID || info.project === 'global') fail('V2_LOCATION_UNAVAILABLE');
  const projects = await api('/api/project');
  if (!Array.isArray(projects)) fail('V2_LOCATION_UNAVAILABLE');
  const matches = projects.filter((p) => p?.id === info.project && p.vcs === 'git');
  if (matches.length !== 1) fail('V2_LOCATION_UNAVAILABLE');
  const destination = text(matches[0].canonical, 4000);
  await load(destination);
  const latest = await read();
  if (
    latest.directory !== info.directory ||
    Number(latest.time.busy ?? 0) > Number(latest.time.idle ?? 0) ||
    (await lstat(latest.directory).then(
      () => true,
      (e: NodeJS.ErrnoException) => e.code !== 'ENOENT',
    )) ||
    !current()
  )
    fail('V2_SESSION_MISMATCH');
  if (!(await authorizeMove()) || !current()) fail('V2_SCOPE_UNAVAILABLE');
  await api(route + '/move', destination);
  if ((await read()).directory !== destination) fail('V2_SESSION_MISMATCH');
  return destination;
}

function attachHostWake(provision: OpenCodeV2Provision): void {
  const port = Number(process.argv[process.argv.indexOf('--port') + 1]);
  const password = process.env.OPENCODE_PASSWORD || process.env.OPENCODE_SERVER_PASSWORD;
  if (!password || !process.argv.includes('serve') || !port) return;
  // Only contact this process's own loopback listener. No discovery or
  // credentials in NCF, plugin settings, URLs or child processes.
  const handles =
    (process as NodeJS.Process & { _getActiveHandles?: () => unknown[] })._getActiveHandles?.() ??
    [];
  const server = handles.find((h): h is http.Server => {
    if (!(h instanceof http.Server) || !h.listening) return false;
    const a = h.address();
    return !!a && typeof a !== 'string' && a.port === port && a.address === '127.0.0.1';
  });
  if (!server) return;
  const key = Symbol.for('ncf.opencode.wake.' + provision.targetId);
  if (Reflect.get(server, key) === provision.generation) return;
  Reflect.set(server, key, provision.generation);
  const controller = new AbortController();
  const signal = controller.signal;
  const close = () => {
    controller.abort();
    if (Reflect.get(server, key) === provision.generation) Reflect.deleteProperty(server, key);
  };
  server.once('close', close);
  const current = () =>
    !signal.aborted && server.listening && Reflect.get(server, key) === provision.generation;
  const post = (data: Record<string, unknown>, stream = false) =>
    fetch(provision.nodeUrl + '/integrations/opencode-v2/register', {
      method: 'POST',
      redirect: 'error',
      headers: {
        authorization: 'Bearer ' + provision.credential,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        nodeId: provision.nodeId,
        targetId: provision.targetId,
        generation: provision.generation,
        ...data,
      }),
      signal: stream ? signal : AbortSignal.any([signal, AbortSignal.timeout(5000)]),
    });
  const api: HostAPI = async (route, move) => {
    if (!current()) fail('V2_SCOPE_UNAVAILABLE');
    const url = new URL(route, 'http://127.0.0.1:' + port);
    if (url.origin !== 'http://127.0.0.1:' + port) fail('V2_SCOPE_UNAVAILABLE');
    const res = await fetch(url, {
      redirect: 'error',
      signal: AbortSignal.any([signal, AbortSignal.timeout(8000)]),
      headers: {
        authorization: 'Basic ' + Buffer.from('opencode:' + password).toString('base64'),
        'content-type': 'application/json',
      },
      ...(move ? { method: 'POST', body: JSON.stringify({ directory: move }) } : {}),
    });
    if (!res.ok) {
      await res.body?.cancel();
      fail('V2_LOCATION_UNAVAILABLE');
    }
    return res.status === 204 ? undefined : res.json();
  };
  const run = async () => {
    let backoff = 250;
    while (current()) {
      try {
        const response = await post({ kind: 'wake-stream' }, true);
        if (!response.ok || !response.body) {
          await response.body?.cancel();
          if (response.status === 401 || response.status === 403) break;
          throw Error('V2_NODE_UNAVAILABLE');
        }
        backoff = 250;
        const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
        try {
          let buffer = '';
          while (current()) {
            const part = await reader.read();
            if (part.done) break;
            buffer += part.value;
            for (let end = buffer.indexOf('\n'); end !== -1; end = buffer.indexOf('\n')) {
              const line = buffer.slice(0, end);
              buffer = buffer.slice(end + 1);
              if (!line) continue;
              const request = JSON.parse(line) as LocationWake;
              try {
                const directory = await wakeOpenCodeLocation(
                  request,
                  provision.targetId,
                  provision.generation,
                  api,
                  current,
                  async () => {
                    const decision = await post({ kind: 'wake-check', ticket: request.ticket });
                    await decision.body?.cancel();
                    return decision.ok;
                  },
                );
                if (current())
                  await (
                    await post({ kind: 'wake-result', ticket: request.ticket, directory })
                  ).body?.cancel();
              } catch {
                if (current())
                  await (
                    await post({ kind: 'wake-result', ticket: request.ticket })
                  ).body?.cancel();
              }
            }
            if (buffer.length > 32768) break;
          }
        } finally {
          await reader.cancel();
        }
      } catch {
        /* Retry only the transport, never a prompt. */
      }
      if (current()) await new Promise<void>((r) => setTimeout(r, backoff).unref());
      backoff = Math.min(backoff * 2, 30000);
    }
  };
  void run().finally(() => {
    server.off('close', close);
    close();
  });
}

export function createOpenCodeV2Plugin(dependencies: OpenCodeV2Dependencies = {}) {
  return {
    id: 'ncf-agent-interconnect-opencode-v2',
    setup: async (context: OpenCodeV2Context): Promise<() => Promise<void>> => {
      let provision: unknown;
      try {
        provision = await (dependencies.loadProvision ?? readProvision)();
      } catch {
        fail('V2_PROVISION_UNAVAILABLE');
      }
      const handle = await startOpenCodeV2(context, provision, dependencies);
      if (!dependencies.register) attachHostWake(parseOpenCodeV2Provision(provision));
      // The pinned Promise adapter accepts a cleanup function, not a {dispose} object.
      return () => handle.dispose();
    },
  };
}

const OpenCodeV2Plugin = createOpenCodeV2Plugin();
export default OpenCodeV2Plugin;
