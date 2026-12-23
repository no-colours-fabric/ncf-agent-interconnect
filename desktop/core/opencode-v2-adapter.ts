import { setTimeout as wait } from 'node:timers/promises';
import { get, type IncomingMessage, type ServerResponse } from 'node:http';
import { EventEmitter } from 'node:events';
import { randomUUID, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import { isDeepStrictEqual } from 'node:util';
import type { AdapterProfile, AdapterState, OpenCodeV2Runtime } from '../shared/contracts.js';
import type { CompactJob } from './compact.js';
import type { AgentAdapter, Admission, EventInput } from './adapters.js';
import { agentMessageText } from './adapters.js';
import { OpenCodeV2Auth } from './opencode-v2-auth.js';
import {
  parseOpenCodeV2Evidence,
  openCodeV2Fingerprint,
  openCodeV2HostMessageId,
  openCodeV2Prompt,
  openCodeV2HostVersion,
  openCodeV2PayloadHash,
  type OpenCodeV2Scope,
  type OpenCodeV2Owner,
  type OpenCodeV2Evidence,
  type OpenCodeV2Command,
  type OpenCodeV2Registration,
} from './opencode-v2-protocol.js';

const registrationSchema = z
  .object({
    protocol: z.literal(2),
    nodeId: z.uuid(),
    targetId: z.uuid(),
    generation: z.uuid(),
    bootId: z.uuid(),
    workspace: z.string().min(1).max(4000),
    appVersion: z.string().max(96).regex(openCodeV2HostVersion),
    bridgeUrl: z.url(),
    bridgeCredential: z.string().regex(/^[a-f0-9]{64}$/),
    instanceCredential: z
      .string()
      .regex(/^[a-f0-9]{64}$/)
      .optional(),
  })
  .strict();
const same = isDeepStrictEqual;
const unsupportedSchema = registrationSchema
  .pick({ nodeId: true, targetId: true, generation: true })
  .extend({
    kind: z.literal('unsupported-host'),
    version: z
      .string()
      .max(96)
      .regex(/^[0-9A-Za-z.+-]+$/)
      .optional(),
  })
  .strict();
interface Bridge {
  key: string;
  admissionId: string;
  previousAssetGeneration?: string;
  registration: OpenCodeV2Registration;
  credential: string;
  scope: OpenCodeV2Scope;
  abort: AbortController;
  events: EventEmitter;
  sessions: Map<string, { revoked: boolean }>;
  active: boolean;
  ready: boolean;
  requests: number;
  receiverReady?: boolean;
  supportsCompact?: boolean;
}
export interface OpenCodeV2Invocation {
  readonly nonce: string;
  readonly sessionID: string;
  readonly scope: OpenCodeV2Scope;
  assertCurrent(): void;
  onRevoke(callback: () => void): () => void;
}
export interface OpenCodeV2Identity extends OpenCodeV2Invocation {
  readonly bridge: Bridge;
  readonly sessionFingerprint?: string;
  readonly matchesPreviousLocation?: (directory: string, fingerprint: string) => boolean;
}
async function boundedJSON(response: Response): Promise<unknown> {
  if (!response.ok || !response.body) throw new Error('V2_BRIDGE_UNAVAILABLE');
  const reader = response.body.getReader();
  let length = 0;
  const chunks: Uint8Array[] = [];
  try {
    for (;;) {
      const next = await reader.read();
      if (next.done) break;
      length += next.value.length;
      if (length > 16384) throw new Error('V2_BRIDGE_RESPONSE_LIMIT');
      chunks.push(next.value);
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
  return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)));
}

/** Per-boot transport/authority only; durable attempts stay in the common dispatch ledger. */
export class OpenCodeV2Bridges {
  private readonly bridges = new Map<string, Bridge>();
  private readonly legacyBlocked = new Map<string, string>();
  private readonly unsupported = new Map<string, OpenCodeV2Runtime>();
  private requests = 0;
  private unobserve?: () => void;
  constructor(
    readonly auth: OpenCodeV2Auth,
    private readonly node: () => { id: string; epoch: string; ready: boolean },
    private readonly profileRetired?: (id: string) => void,
    private readonly changed?: () => void,
    private readonly restoreReceivers?: (
      scope: OpenCodeV2Scope,
      workspace: string,
      admissionId: string,
      adapterId?: string,
    ) => void,
    private readonly wakePending?: () => void,
    private readonly wakeCurrent?: (id: string, connection: string, head: string) => boolean,
  ) {}
  private readonly wakeStreams = new Map<
    ServerResponse,
    {
      targetId: string;
      generation: string;
      previousGeneration?: string;
      requests: Map<
        string,
        {
          ticket: string;
          head: string;
          connection: string;
          adapterId: string;
          compact?: { current: () => boolean; finish: (ready: boolean) => void };
        }
      >;
      failed: Map<string, string>;
    }
  >();
  async locationStream(raw: unknown, credential: string, response: ServerResponse): Promise<void> {
    const input = z
      .object({
        kind: z.enum(['wake-stream', 'wake-result', 'wake-check']),
        nodeId: z.uuid(),
        targetId: z.uuid(),
        generation: z.uuid(),
        ticket: z.uuid().optional(),
        directory: z.string().min(1).max(4000).optional(),
      })
      .strict()
      .parse(raw);
    const node = this.node();
    if (!node.ready || input.nodeId !== node.id) throw Error('V2_NODE_UNAVAILABLE');
    const target = await this.auth.authenticate(input.targetId, input.generation, credential);
    if (!this.node().ready || this.node().epoch !== node.epoch || response.destroyed)
      throw Error('V2_NODE_UNAVAILABLE');
    if (input.kind !== 'wake-stream') {
      if (!input.ticket) throw Error('V2_INVALID_TICKET');
      const streams = this.activeStreams(input.targetId);
      for (const [, stream] of streams) {
        if (streams.length !== 1 || stream.generation !== input.generation) continue;
        for (const request of stream.requests.values()) {
          const id = request.adapterId;
          if (request.ticket !== input.ticket) continue;
          if (input.kind === 'wake-check') {
            response.writeHead(
              (
                request.compact
                  ? request.compact.current()
                  : this.wakeCurrent?.(id, request.connection, request.head)
              )
                ? 204
                : 409,
            );
            response.end();
            return;
          }
          request.ticket = '';
          const directory = input.directory;
          if (request.compact && (!directory || !request.compact.current())) {
            request.compact.finish(false);
            continue;
          }
          if (!directory) stream.failed.set(id, request.connection);
          this.changed?.();
          if (directory)
            for (const bridge of this.bridges.values()) {
              if (
                bridge.receiverReady &&
                this.current(bridge) &&
                bridge.scope.targetId === input.targetId &&
                bridge.scope.generation === input.generation &&
                bridge.registration.workspace === directory &&
                this.soleAtLocation(bridge.scope, directory)
              )
                this.restoreReceivers?.(bridge.scope, directory, bridge.admissionId, id);
            }
        }
      }
      response.writeHead(input.kind === 'wake-result' ? 204 : 409);
      response.end();
      return;
    }
    if (this.wakeStreams.size >= 128) throw Error('V2_BRIDGE_CAPACITY');
    this.wakeStreams.set(response, {
      targetId: input.targetId,
      generation: input.generation,
      previousGeneration: target.previousAssetGeneration,
      requests: new Map(),
      failed: new Map(),
    });
    response.once('close', () => {
      if (!this.wakeStreams.delete(response)) return;
      this.changed?.();
      this.wakePending?.();
    });
    response.writeHead(200, {
      'content-type': 'application/x-ndjson',
      'cache-control': 'no-store',
    });
    response.write('\n');
    this.changed?.();
    this.wakePending?.();
  }
  // A later arrival can retry a failed location lookup without polling
  // or reissuing an in-flight request for the same mailbox.
  locationMessageReady(id: string): void {
    for (const stream of this.wakeStreams.values()) {
      if (stream.requests.get(id)?.ticket === '') stream.requests.delete(id);
    }
  }
  private activeStreams(targetId?: string) {
    return [...this.wakeStreams].filter(
      ([r, s]) => !r.destroyed && !r.writableEnded && s.targetId === targetId,
    );
  }
  private locationRoute(profile: AdapterProfile) {
    if (
      !this.node().ready ||
      !profile.setupTargetId ||
      !profile.workspace ||
      !profile.sessionId ||
      !profile.openCodeV2ChatFingerprint
    )
      return;
    const streams = this.activeStreams(profile.setupTargetId);
    return streams.length === 1 ? streams[0] : undefined;
  }
  canWakeLocation(profile: AdapterProfile, connection: string): boolean {
    const route = this.locationRoute(profile);
    if (!route || profile.released) return false;
    return route[1].failed.get(profile.id) !== connection;
  }
  // A retry is not evidence of recovery. Only the exact receiver can clear a failure.
  locationReady(id: string, connection: string): void {
    for (const stream of this.wakeStreams.values()) {
      stream.failed.delete(id);
      const request = stream.requests.get('compact:' + id);
      if (request?.compact)
        request.compact.finish(request.connection === connection && request.compact.current());
    }
  }

  // A control request cannot take the place of a queued envelope or acknowledge it.
  // Only an exact receiver arm completes the wake, never a successful location lookup.
  wakeForCompact(profile: AdapterProfile, job: CompactJob): Promise<boolean> {
    const route = this.locationRoute(profile);
    if (
      !route ||
      profile.released ||
      profile.sessionId !== job.binding.chatId ||
      profile.id !== job.binding.adapterId ||
      !job.current() ||
      job.signal.aborted
    )
      return Promise.resolve(false);
    const [response, stream] = route;
    const key = 'compact:' + profile.id;
    if (stream.requests.has(key)) return Promise.resolve(false);
    return new Promise((resolve) => {
      const current = () =>
        !job.signal.aborted && job.current() && this.locationRoute(profile)?.[0] === response;
      const abort = () => finish(false);
      const timer = setTimeout(abort, 30000).unref();
      const finish = (ready: boolean) => {
        clearTimeout(timer);
        response.off('close', abort);
        job.signal.removeEventListener('abort', abort);
        stream.requests.delete(key);
        resolve(ready);
      };
      response.once('close', abort);
      job.signal.addEventListener('abort', abort, { once: true });
      const ticket = randomUUID();
      stream.requests.set(key, {
        adapterId: profile.id,
        ticket,
        connection: job.binding.connectionId,
        head: job.id,
        compact: { current, finish },
      });
      try {
        this.writeLocation(response, profile, ticket, stream.previousGeneration);
      } catch {
        abort();
      }
    });
  }
  requestLocation(profile: AdapterProfile, head: string, connection: string): void {
    const route = this.locationRoute(profile);
    if (!route) return;
    const [response, stream] = route;
    const existing = stream.requests.get(profile.id);
    if (existing?.head === head && existing.connection === connection) return;
    const ticket = randomUUID();
    stream.requests.set(profile.id, { adapterId: profile.id, head, connection, ticket });
    this.writeLocation(response, profile, ticket, stream.previousGeneration);
  }
  private writeLocation(
    response: ServerResponse,
    profile: AdapterProfile,
    ticket: string,
    previousGeneration?: string,
  ) {
    response.write(
      JSON.stringify({
        ticket,
        sessionID: profile.sessionId,
        workspace: profile.workspace,
        fingerprint: profile.openCodeV2ChatFingerprint,
        previousGeneration,
      }) + '\n',
    );
  }

  start(): void {
    this.unobserve?.();
    this.unobserve = this.auth.observe((id) => {
      let changed = this.unsupported.delete(id);
      for (const [response, stream] of this.wakeStreams) {
        if (stream.targetId !== id) continue;
        this.wakeStreams.delete(response);
        response.end();
        changed = true;
      }
      if (changed) this.changed?.();
      this.legacyBlocked.delete(id);
      for (const bridge of this.bridges.values())
        if (bridge.scope.targetId === id) this.retire(bridge);
    });
  }
  sessionEnded(profile: AdapterProfile, bootId = profile.instanceId, moved = false): void {
    for (const bridge of this.bridges.values()) {
      if (
        bridge.scope.targetId === profile.setupTargetId &&
        bridge.scope.bootId === bootId &&
        profile.sessionId
      ) {
        const claim = bridge.sessions.get(profile.sessionId);
        if (claim) claim.revoked = true;
        bridge.sessions.delete(profile.sessionId);
      }
    }
    profile.released = true;
    if (!moved) delete profile.openCodeV2ChatFingerprint;
    this.profileRetired?.(profile.id);
    // A location may already have a live plugin when another location moves a chat into it.
    if (moved)
      for (const other of this.bridges.values()) {
        if (
          other.receiverReady &&
          this.current(other) &&
          other.scope.targetId === profile.setupTargetId &&
          other.registration.workspace !== profile.workspace
        )
          this.restoreReceivers?.(
            other.scope,
            other.registration.workspace,
            other.admissionId,
            profile.id,
          );
      }
  }
  private current(bridge: Bridge): boolean {
    const node = this.node();
    return (
      node.ready &&
      bridge.active &&
      bridge.ready &&
      !bridge.abort.signal.aborted &&
      node.id === bridge.scope.nodeId &&
      node.epoch === bridge.scope.nodeEpoch &&
      this.bridges.get(bridge.key) === bridge
    );
  }
  private retire(bridge: Bridge): void {
    if (!bridge.active) return;
    bridge.active = false;
    bridge.abort.abort();
    for (const listener of bridge.events.listeners('closed')) {
      try {
        listener();
      } catch {
        /* Every independent listener must observe revocation. */
      }
    }
    bridge.events.removeAllListeners();
    if (this.bridges.get(bridge.key) === bridge) this.bridges.delete(bridge.key);
    if (bridge.ready) {
      this.changed?.();
      for (const remaining of this.bridges.values()) {
        if (
          remaining.receiverReady &&
          remaining.scope.targetId === bridge.scope.targetId &&
          remaining.registration.workspace === bridge.registration.workspace &&
          this.current(remaining) &&
          this.soleAtLocation(remaining.scope, remaining.registration.workspace)
        )
          this.restoreReceivers?.(
            remaining.scope,
            remaining.registration.workspace,
            remaining.admissionId,
          );
      }
    }
  }
  runtime(): OpenCodeV2Runtime[] {
    const entries = [...this.unsupported.values()];
    for (const bridge of this.bridges.values()) {
      if (!this.current(bridge)) continue;
      entries.push({
        targetId: bridge.scope.targetId,
        generation: bridge.scope.generation,
        state: 'registered',
        version: bridge.registration.appVersion,
      });
    }
    return entries;
  }
  // The server can keep its registered plugin alive after evicting every directory.
  reportedRuntime(): OpenCodeV2Runtime[] {
    const entries = this.runtime();
    if (this.node().ready) {
      for (const { targetId, generation } of this.wakeStreams.values()) {
        if (
          !entries.some((e) => e.targetId === targetId && e.generation === generation) &&
          this.activeStreams(targetId).length === 1
        )
          entries.push({ targetId, generation, state: 'registered' });
      }
    }
    return entries;
  }
  async reportUnsupported(raw: unknown, credential: string): Promise<void> {
    const { nodeId, targetId, generation, version } = unsupportedSchema.parse(raw);
    const node = this.node();
    if (!node.ready || node.id !== nodeId) throw new Error('V2_NODE_UNAVAILABLE');
    await this.auth.authenticate(targetId, generation, credential);
    if (!this.node().ready || this.node().epoch !== node.epoch)
      throw new Error('V2_NODE_UNAVAILABLE');
    if (this.unsupported.size >= 128 && !this.unsupported.has(targetId)) return;
    this.unsupported.set(targetId, { targetId, generation, state: 'unsupported', version });
    this.changed?.();
  }
  async register(raw: unknown, credential: string): Promise<OpenCodeV2Scope> {
    const input = registrationSchema.parse(raw),
      node = this.node();
    if (!node.ready || input.nodeId !== node.id) throw new Error('V2_NODE_UNAVAILABLE');
    const target = await this.auth.authenticate(input.targetId, input.generation, credential);
    if (!this.node().ready || this.node().epoch !== node.epoch)
      throw new Error('V2_NODE_UNAVAILABLE');
    const url = new URL(input.bridgeUrl);
    if (
      url.protocol !== 'http:' ||
      url.hostname !== '127.0.0.1' ||
      url.pathname !== '/' ||
      url.username ||
      url.password ||
      url.search ||
      url.hash
    )
      throw new Error('V2_BRIDGE_ADDRESS');
    const key = [input.targetId, input.generation, input.bootId].join('/');
    const old = this.bridges.get(key);
    if (!input.instanceCredential && this.legacyBlocked.get(input.targetId) === input.generation)
      throw new Error('V2_BRIDGE_AMBIGUOUS');
    if (old && old.active && old.scope.nodeEpoch === node.epoch) {
      if (same(old.registration, input)) {
        if (!old.ready) throw new Error('V2_BRIDGE_REGISTERING');
        return old.scope;
      }
      throw new Error('V2_BRIDGE_AMBIGUOUS');
    }
    // Older installed plugins use one shared endpoint with no instance proof.
    const legacy = this.legacy(input.targetId, input.generation);
    if (legacy && !input.instanceCredential) {
      this.legacyBlocked.set(input.targetId, input.generation);
      this.retire(legacy);
      throw new Error('V2_BRIDGE_AMBIGUOUS');
    }
    if (this.bridges.size >= 128) throw new Error('V2_BRIDGE_CAPACITY');
    const bridge: Bridge = {
      key,
      admissionId: randomUUID(),
      registration: input,
      previousAssetGeneration: target.previousAssetGeneration,
      credential,
      scope: {
        protocol: 2,
        nodeId: node.id,
        targetId: input.targetId,
        generation: input.generation,
        bootId: input.bootId,
        nodeEpoch: node.epoch,
      },
      abort: new AbortController(),
      events: new EventEmitter(),
      sessions: new Map(),
      active: true,
      ready: false,
      requests: 0,
    };
    this.bridges.set(key, bridge);
    const headerTimer = setTimeout(() => bridge.abort.abort(), 5000);
    headerTimer.unref();
    try {
      // This is a persistent loopback event stream. Silence is normal between turns.
      const response = await new Promise<IncomingMessage>((resolve, reject) => {
        get(
          new URL('/events', url),
          {
            headers: { authorization: 'Bearer ' + input.bridgeCredential },
            signal: bridge.abort.signal,
            agent: false,
          },
          resolve,
        ).once('error', reject);
      });
      clearTimeout(headerTimer);
      if (
        response.statusCode !== 200 ||
        !this.node().ready ||
        this.node().epoch !== node.epoch ||
        this.bridges.get(key) !== bridge ||
        bridge.abort.signal.aborted
      )
        throw new Error('V2_BRIDGE_UNAVAILABLE');
      bridge.supportsCompact = response.headers['x-ncf-compact'] === '1';
      bridge.ready = true;
      this.unsupported.delete(input.targetId);
      this.changed?.();
      if (input.instanceCredential) {
        this.legacyBlocked.set(input.targetId, input.generation);
        const previous = this.legacy(input.targetId, input.generation);
        if (previous) this.retire(previous);
      }
      void (async () => {
        let buffer = '';
        const decoder = new TextDecoder('utf-8', { fatal: true });
        try {
          for await (const chunk of response) {
            buffer += decoder.decode(chunk, { stream: true });
            if (Buffer.byteLength(buffer) > 1024 * 1024) throw new Error('V2_BRIDGE_FRAME_LIMIT');
            let end: number;
            while ((end = buffer.indexOf('\n\n')) >= 0) {
              const frame = buffer.slice(0, end);
              if (Buffer.byteLength(frame) > 32768) throw new Error('V2_BRIDGE_FRAME_LIMIT');
              buffer = buffer.slice(end + 2);
              if (!frame.startsWith('data: ')) continue;
              const event = parseOpenCodeV2Evidence(JSON.parse(frame.slice(6)));
              if (!this.current(bridge) || !same(event.scope, bridge.scope))
                throw new Error('V2_BRIDGE_SCOPE');
              bridge.events.emit('evidence', event);
            }
            if (Buffer.byteLength(buffer) > 32768) throw new Error('V2_BRIDGE_FRAME_LIMIT');
          }
        } catch {
          /* Any stream loss revokes current authority; never reconnect a content call. */
        } finally {
          response.destroy();
          this.retire(bridge);
        }
      })();
      setImmediate(() => this.receiverReady(bridge));
      return bridge.scope;
    } catch {
      clearTimeout(headerTimer);
      this.retire(bridge);
      throw new Error('V2_BRIDGE_UNAVAILABLE');
    }
  }
  private legacy(targetId: string, generation: string): Bridge | undefined {
    return [...this.bridges.values()].find(
      (b) =>
        b.scope.targetId === targetId &&
        b.scope.generation === generation &&
        !b.registration.instanceCredential,
    );
  }
  hasLegacy(targetId: string, generation: string): boolean {
    const bridge = this.legacy(targetId, generation);
    return !!bridge && this.current(bridge);
  }
  private get(targetId: string, generation: string, bootId?: string): Bridge {
    const bridge = bootId
      ? this.bridges.get([targetId, generation, bootId].join('/'))
      : this.legacy(targetId, generation);
    if (!bridge || !this.current(bridge)) throw new Error('V2_BRIDGE_UNAVAILABLE');
    return bridge;
  }
  private receiverReady(bridge: Bridge): void {
    if (bridge.receiverReady || !bridge.registration.instanceCredential || !this.current(bridge))
      return;
    bridge.receiverReady = true;
    this.restoreReceivers?.(bridge.scope, bridge.registration.workspace, bridge.admissionId);
  }
  verifyRoute(targetId: string, generation: string, bootId: string, proof: unknown): string {
    const bridge = this.get(targetId, generation, bootId);
    const secret = bridge.registration.instanceCredential;
    if (
      !secret ||
      typeof proof !== 'string' ||
      !/^[a-f0-9]{64}$/.test(proof) ||
      !timingSafeEqual(Buffer.from(secret), Buffer.from(proof))
    )
      throw new Error('V2_SCOPE_UNAVAILABLE');
    // Existing plugin versions signal readiness through their first authenticated MCP handshake.
    this.receiverReady(bridge);
    return bridge.admissionId;
  }
  async authenticate(targetId: string, generation: string, credential: string): Promise<void> {
    await this.auth.authenticate(targetId, generation, credential);
  }
  async command(
    identity: OpenCodeV2Identity,
    command: OpenCodeV2Command,
    beforeSend?: () => void,
  ): Promise<OpenCodeV2Evidence | { revoked: true }> {
    const bridge = identity.bridge;
    identity.assertCurrent();
    if (!same(command.scope, bridge.scope) || bridge.requests >= 32 || this.requests >= 128)
      throw new Error('V2_BRIDGE_CAPACITY');
    bridge.requests++;
    this.requests++;
    try {
      await this.auth.authenticate(
        bridge.scope.targetId,
        bridge.scope.generation,
        bridge.credential,
      );
      identity.assertCurrent();
      const body = JSON.stringify(command);
      beforeSend?.();
      const response = await fetch(new URL('/command', bridge.registration.bridgeUrl), {
        method: 'POST',
        headers: {
          authorization: 'Bearer ' + bridge.registration.bridgeCredential,
          'content-type': 'application/json',
        },
        body,
        redirect: 'error',
        signal: AbortSignal.any([bridge.abort.signal, AbortSignal.timeout(12000)]),
      });
      const raw = await boundedJSON(response);
      identity.assertCurrent();
      if (
        command.kind === 'revoke' &&
        raw &&
        typeof raw === 'object' &&
        (raw as { revoked?: unknown }).revoked === true
      )
        return { revoked: true };
      const evidence = parseOpenCodeV2Evidence(raw);
      if (!same(evidence.scope, bridge.scope)) throw new Error('V2_BRIDGE_SCOPE');
      return evidence;
    } finally {
      bridge.requests--;
      this.requests--;
    }
  }
  async identity(
    targetId: string,
    generation: string,
    sessionID: string,
    bootId?: string,
    admissionId?: string,
    connecting = false,
  ): Promise<OpenCodeV2Identity> {
    if (!sessionID.startsWith('ses') || sessionID.length > 200)
      throw new Error('V2_SESSION_UNAVAILABLE');
    const bridge = this.get(targetId, generation, bootId),
      nonce = randomUUID();
    if (bootId && bridge.admissionId !== admissionId) throw new Error('V2_SCOPE_UNAVAILABLE');
    const sessionEvent = 'session:' + sessionID;
    let claim: { revoked: boolean } | undefined;
    const identity: OpenCodeV2Identity = {
      nonce,
      sessionID,
      scope: bridge.scope,
      bridge,
      assertCurrent: () => {
        if (!this.current(bridge) || claim?.revoked) throw new Error('V2_SCOPE_UNAVAILABLE');
      },
      onRevoke: (callback) => {
        bridge.events.on('closed', callback);
        bridge.events.on(sessionEvent, callback);
        return () => {
          bridge.events.off('closed', callback);
          bridge.events.off(sessionEvent, callback);
        };
      },
    };
    const result = await this.command(identity, {
      kind: 'identity',
      scope: bridge.scope,
      nonce,
      sessionID,
      expiresAt: Date.now() + 30000,
    });
    if (
      !('kind' in result) ||
      result.kind !== 'identity' ||
      result.nonce !== nonce ||
      result.sessionID !== sessionID ||
      result.workspace !== bridge.registration.workspace
    )
      throw new Error('V2_SESSION_UNAVAILABLE');
    // A verified second origin for the same physical chat also invalidates
    // pending deliveries to that chat. Independent chats keep their authority.
    const peers = [...this.bridges.values()].filter(
      (other) =>
        other !== bridge &&
        this.current(other) &&
        other.scope.targetId === targetId &&
        other.scope.generation === generation &&
        other.registration.workspace === result.workspace &&
        other.sessions.has(sessionID),
    );
    claim = bridge.sessions.get(sessionID);
    if (connecting || peers.length || claim) {
      if (!claim || (claim.revoked && !peers.length)) {
        if (!claim && !peers.length && bridge.sessions.size >= 512)
          throw new Error('V2_BRIDGE_CAPACITY');
        claim = { revoked: false };
        bridge.sessions.set(sessionID, claim);
      }
      if (peers.length) {
        for (const participant of [bridge, ...peers]) {
          const held = participant.sessions.get(sessionID)!;
          if (held.revoked) continue;
          held.revoked = true;
          participant.events.emit(sessionEvent);
        }
        throw new Error('V2_SESSION_AMBIGUOUS');
      }
    }
    const { sessionCreated, workspaceID, projectID, sessionFingerprint } = result;
    if (sessionCreated === undefined) return { ...identity, sessionFingerprint };
    const fingerprintAt = (directory: string, salt: string) =>
      openCodeV2Fingerprint(
        targetId,
        salt,
        directory,
        workspaceID,
        projectID,
        sessionID,
        sessionCreated,
      );
    if (fingerprintAt(result.workspace, generation) !== sessionFingerprint)
      throw new Error('V2_SESSION_MISMATCH');
    return {
      ...identity,
      sessionFingerprint,
      matchesPreviousLocation: (directory, saved) =>
        fingerprintAt(directory, generation) === saved ||
        (!!bridge.previousAssetGeneration &&
          fingerprintAt(directory, bridge.previousAssetGeneration) === saved),
    };
  }
  async receiverIdentity(
    scope: OpenCodeV2Scope,
    admissionId: string,
    sessionID: string,
  ): Promise<OpenCodeV2Identity> {
    const { targetId, generation, bootId } = scope;
    const bridge = this.get(targetId, generation, bootId);
    // The registration response can cross the first identity probe. Retry only
    // the read-only handshake on this admission, never a submitted message.
    for (const delay of [0, 100, 500]) {
      if (delay) await wait(delay, undefined, { signal: bridge.abort.signal });
      try {
        return await this.identity(targetId, generation, sessionID, bootId, admissionId);
      } catch (error) {
        if (!(error instanceof Error) || error.message !== 'V2_BRIDGE_UNAVAILABLE' || delay === 500)
          throw error;
      }
    }
    throw new Error('V2_SESSION_UNAVAILABLE');
  }
  isSoleRuntimeForLocation(identity: OpenCodeV2Identity): boolean {
    identity.assertCurrent();
    return this.soleAtLocation(identity.scope, identity.bridge.registration.workspace);
  }
  soleAtLocation(scope: OpenCodeV2Scope, workspace: string): boolean {
    return ![...this.bridges.values()].some(
      (other) =>
        other.scope.bootId !== scope.bootId &&
        this.current(other) &&
        other.scope.targetId === scope.targetId &&
        other.scope.generation === scope.generation &&
        other.registration.workspace === workspace,
    );
  }
  listen(
    profile: AdapterProfile,
    callback: (evidence: OpenCodeV2Evidence) => void,
    closed: () => void,
    bootId = profile.instanceId,
  ): () => void {
    const bridge = [...this.bridges.values()].find(
      (b) =>
        b.scope.targetId === profile.setupTargetId && b.scope.bootId === bootId && this.current(b),
    );
    if (!bridge) throw new Error('V2_SCOPE_UNAVAILABLE');
    bridge.events.on('evidence', callback);
    bridge.events.on('closed', closed);
    const sessionEvent = 'session:' + profile.sessionId;
    bridge.events.on(sessionEvent, closed);
    return () => {
      bridge.events.off('evidence', callback);
      bridge.events.off('closed', closed);
      bridge.events.off(sessionEvent, closed);
    };
  }
  close(): void {
    this.unobserve?.();
    this.unobserve = undefined;
    for (const response of this.wakeStreams.keys()) response.end();
    this.wakeStreams.clear();
    for (const bridge of [...this.bridges.values()]) this.retire(bridge);
    this.legacyBlocked.clear();
    this.unsupported.clear();
  }
}

interface Pending {
  command: Extract<OpenCodeV2Command, { kind: 'submit' }>;
  input: EventInput;
  resolve: (result: Admission) => void;
  timer: NodeJS.Timeout;
  uncertain: boolean;
}
/** Node-side exact-session v2 adapter. It never owns an inbox or a receipt ledger. */
export class OpenCodeV2Adapter implements AgentAdapter {
  readonly contentGate = true;
  readonly wakeOnly = false;
  private state: AdapterState;
  private identity?: OpenCodeV2Identity;
  private owner?: OpenCodeV2Owner;
  private arm?: Extract<OpenCodeV2Evidence, { kind: 'ready' }>;
  private unlisten?: () => void;
  private pending?: Pending;
  private readonly late = new Map<string, Pending>();
  private stopped = false;
  constructor(
    public profile: AdapterProfile,
    private readonly bridges: OpenCodeV2Bridges,
    private readonly changed: () => void,
    private readonly idle: () => void,
  ) {
    this.state = {
      id: profile.id,
      label: profile.label,
      kind: 'opencode-v2',
      state: 'recovering',
      error: null,
      capabilities: {
        wakeIdle: false,
        receiveActive: false,
        nativeDisplay: true,
        exactSession: true,
      },
    };
  }
  status(): AdapterState {
    return structuredClone(this.state);
  }
  receivingOn(admissionId: string, connectionId: string): boolean {
    return (
      this.identity?.bridge.admissionId === admissionId &&
      this.owner?.connectionId === connectionId &&
      this.state.state !== 'error' &&
      !this.stopped
    );
  }
  private releasePending(pending: Pending): void {
    if (this.pending !== pending) return;
    clearTimeout(pending.timer);
    this.pending = undefined;
    pending.uncertain = true;
    this.late.set(pending.command.attemptId, pending);
    if (this.late.size > 64) this.late.delete(this.late.keys().next().value!);
    pending.resolve({ state: 'uncertain' });
  }
  private retirePending(): void {
    if (this.pending) this.releasePending(this.pending);
    this.late.clear();
  }
  private unavailable(): void {
    this.arm = undefined;
    this.state.state = 'error';
    this.state.error = 'The OpenCode v2 receive path is unavailable';
    this.state.capabilities.wakeIdle = false;
    this.state.capabilities.receiveActive = false;
    this.retirePending();
    if (!this.stopped) this.changed();
  }
  async start(): Promise<void> {
    if (this.profile.released) {
      this.state.released = true;
      this.unavailable();
      return;
    }
    try {
      this.attach();
    } catch {
      this.unavailable();
    }
  }
  private attach(): void {
    this.unlisten?.();
    this.unlisten = undefined;
    this.unlisten = this.bridges.listen(
      this.profile,
      (event) => {
        try {
          this.evidence(event);
        } catch {
          this.unavailable();
        }
      },
      () => this.unavailable(),
      this.identity?.scope.bootId,
    );
  }
  canChangeLocation(): boolean {
    return (
      !this.stopped &&
      (this.profile.released === true || !this.identity || this.state.state === 'error')
    );
  }
  replaceLocation(profile: AdapterProfile): void {
    this.unlisten?.();
    this.unlisten = undefined;
    this.identity = undefined;
    this.owner = undefined;
    this.profile = profile;
    delete this.state.released;
    this.unavailable();
  }
  async bind(identity: OpenCodeV2Identity, owner: OpenCodeV2Owner): Promise<void> {
    identity.assertCurrent();
    if (
      this.stopped ||
      this.profile.released ||
      (identity.scope.bootId !== this.profile.instanceId &&
        (!this.profile.openCodeV2ChatFingerprint ||
          this.profile.openCodeV2ChatFingerprint !== identity.sessionFingerprint ||
          !this.bridges.isSoleRuntimeForLocation(identity))) ||
      identity.scope.targetId !== this.profile.setupTargetId ||
      identity.sessionID !== this.profile.sessionId ||
      owner.chatId !== this.profile.sessionId ||
      owner.adapterId !== this.profile.id
    )
      throw new Error('V2_SCOPE_UNAVAILABLE');
    this.retirePending();
    this.identity = identity;
    this.owner = owner;
    this.arm = undefined;
    // Persisted adapters start before an external bridge can register. Reattach
    // before bind can publish any evidence, replacing exactly our old listeners.
    this.attach();
    const result = await this.bridges.command(identity, {
      kind: 'bind',
      scope: identity.scope,
      nonce: identity.nonce,
      owner,
    });
    identity.assertCurrent();
    if (!('kind' in result) || result.kind !== 'arming' || !same(result.owner, owner))
      throw new Error('V2_BIND_UNAVAILABLE');
  }
  private compactWait?: { nonce: string; finish: (status: import('./compact.js').Outcome) => void };
  private lateCompact?: { nonce: string; settle: NonNullable<CompactJob['settleLate']> };
  async compact(job: CompactJob): Promise<import('./compact.js').Outcome> {
    if (this.stopped || this.compactWait || !job.current()) return 'failed';
    if (this.state.state === 'error' && !(await this.bridges.wakeForCompact(this.profile, job)))
      return 'failed';
    const { identity, owner } = this;
    if (
      !identity ||
      !owner ||
      this.compactWait ||
      owner.connectionId !== job.binding.connectionId ||
      owner.chatId !== job.binding.chatId ||
      !job.current()
    )
      return 'failed';
    // The process may still be running the previous plugin after an on-disk upgrade.
    if (!identity.bridge.supportsCompact) return 'unsupported';
    return new Promise((resolve) => {
      const abort = () => finish('pending');
      const timer = setTimeout(() => {
        if (submitted && job.settleLate && !job.signal.aborted && job.current())
          this.lateCompact = { nonce: job.id, settle: job.settleLate };
        abort();
      }, 300000).unref();
      const finish = (status: import('./compact.js').Outcome) => {
        if (this.compactWait?.nonce !== job.id) return;
        clearTimeout(timer);
        job.signal.removeEventListener('abort', abort);
        this.compactWait = undefined;
        resolve(status);
      };
      let submitted = false;
      this.compactWait = { nonce: job.id, finish };
      job.signal.addEventListener('abort', abort, { once: true });
      void this.bridges
        .command(identity, { kind: 'compact', scope: identity.scope, nonce: job.id, owner }, () => {
          if (!job.current() || this.owner !== owner || this.identity !== identity)
            throw new Error('V2_OWNER_UNAVAILABLE');
          submitted = true;
        })
        .then((result) => {
          if ('kind' in result && result.kind === 'compact') this.evidence(result);
        })
        .catch(() => {
          // A lost command response can still be followed by durable session evidence.
          if (!submitted) finish('failed');
        });
    });
  }
  private evidence(event: OpenCodeV2Evidence): void {
    if (
      this.stopped ||
      !this.identity ||
      !this.owner ||
      !same(event.scope, this.identity.scope) ||
      !('owner' in event) ||
      !same(event.owner, this.owner)
    )
      return;
    try {
      this.identity.assertCurrent();
    } catch {
      this.unavailable();
      return;
    }
    if (event.kind === 'compact') {
      if (event.status === 'pending') return;
      if (this.compactWait?.nonce === event.nonce) this.compactWait.finish(event.status);
      else if (this.lateCompact?.nonce === event.nonce) {
        const late = this.lateCompact;
        this.lateCompact = undefined;
        late.settle(event.status);
      }
      return;
    }
    if (event.kind === 'ready') {
      this.arm = event;
      this.bridges.locationReady(this.profile.id, this.owner.connectionId);
      this.state.state = 'ready';
      this.state.error = null;
      this.state.capabilities.wakeIdle = true;
      this.state.capabilities.receiveActive = true;
      this.changed();
      this.idle();
      return;
    }
    if (event.kind === 'revoked') {
      if (event.reasonCode === 'V2_SESSION_ENDED' || event.reasonCode === 'V2_SESSION_MOVED') {
        this.bridges.sessionEnded(
          this.profile,
          this.identity.scope.bootId,
          event.reasonCode === 'V2_SESSION_MOVED',
        );
        this.state.released = true;
      }
      this.arm = undefined;
      this.state.capabilities.wakeIdle = false;
      this.state.capabilities.receiveActive = false;
      this.state.state = 'recovering';
      this.changed();
      return;
    }
    if (!('attemptId' in event)) return;
    const pending = this.late.get(event.attemptId) ?? this.pending;
    if (
      !pending ||
      event.attemptId !== pending.command.attemptId ||
      event.hostMessageId !== pending.command.hostMessageId ||
      event.nonce !== pending.command.nonce ||
      event.outboundHash !== pending.command.outboundHash
    )
      return;
    if (pending.uncertain && pending.input.isCurrent?.() === false) {
      this.late.delete(event.attemptId);
      return;
    }
    if (event.kind === 'submitted') pending.input.onHostAccepted?.();
    if (event.kind === 'projected') {
      if (event.canonicalHash !== createCanonicalHash(pending.command.text)) return;
      // The node verifies the same durable attempt/current owner before the sole commit.
      if (pending.input.isCurrent?.() === false) return;
      if (pending.uncertain) {
        this.late.delete(event.attemptId);
        pending.input.onNativeProjected?.({
          host: {
            messageId: event.hostMessageId,
            runtime: nativeRuntime(event.scope),
            session: event.owner.chatId,
          },
          payloadHash: event.outboundHash,
        });
        // A later command may already own the current arm.
        return;
      }
      clearTimeout(pending.timer);
      this.pending = undefined;
      pending.resolve({ state: 'admitted' });
      void this.bridges
        .command(this.identity, {
          kind: 'arm',
          scope: this.identity.scope,
          owner: this.owner,
          nonce: randomUUID(),
        })
        .catch(() => this.unavailable());
    } else if (event.kind === 'uncertain') {
      this.releasePending(pending);
    } else if (event.kind === 'not-released' && pending === this.pending) {
      clearTimeout(pending.timer);
      this.pending = undefined;
      pending.resolve({ state: 'failed', definiteNoBody: true });
    }
  }
  async deliver(input: EventInput): Promise<Admission> {
    const identity = this.identity,
      owner = this.owner,
      arm = this.arm;
    if (
      this.stopped ||
      !identity ||
      !owner ||
      !arm ||
      this.pending ||
      (!input.deliveryAttempt && !input.systemEvent)
    )
      return { state: 'waiting', definiteNoBody: true };
    // A transfer notice belongs to the retired binding. Ordinary inbox content
    // still requires its current, reserved delivery attempt.
    const event = input.systemEvent;
    const addressed = event
      ? event.connectionId === owner.connectionId &&
        event.binding.connectionId === owner.connectionId &&
        event.binding.adapterId === owner.adapterId &&
        event.binding.chatId === owner.chatId &&
        event.binding.generation === owner.generation
      : same(owner, input.deliveryAttempt!.meta.owner);
    const validRuntime = () =>
      identity.scope.bootId === this.profile.instanceId ||
      this.bridges.isSoleRuntimeForLocation(identity);
    if (!validRuntime()) return { state: 'waiting', definiteNoBody: true };
    if (!addressed || input.isCurrent?.() === false)
      return { state: 'revoked', definiteNoBody: true };
    const text = agentMessageText(input),
      attemptId = event ? randomUUID() : input.deliveryAttempt!.id,
      hostMessageId = openCodeV2HostMessageId(attemptId);
    const prompt = openCodeV2Prompt(owner.chatId, hostMessageId, text, arm.delivery),
      outboundHash = openCodeV2PayloadHash(prompt);
    const command: Extract<OpenCodeV2Command, { kind: 'submit' }> = {
      kind: 'submit',
      scope: identity.scope,
      nonce: randomUUID(),
      owner,
      armId: arm.armId,
      ...(arm.delivery && { delivery: arm.delivery }),
      attemptId,
      hostMessageId,
      text,
      outboundHash,
    };
    try {
      identity.assertCurrent();
      await this.bridges.authenticate(
        identity.scope.targetId,
        identity.scope.generation,
        identity.bridge.credential,
      );
      identity.assertCurrent();
      if (input.isCurrent?.() === false) return { state: 'revoked', definiteNoBody: true };
    } catch {
      return { state: 'failed', definiteNoBody: true };
    }
    if (this.arm !== arm || this.pending) return { state: 'waiting', definiteNoBody: true };
    this.arm = undefined;
    this.state.capabilities.wakeIdle = false;
    this.state.capabilities.receiveActive = false;
    this.state.state = 'recovering';
    this.changed();
    return new Promise<Admission>((resolve) => {
      let issued = false;
      const timer = setTimeout(() => {
        if (this.pending?.command !== command) return;
        this.releasePending(this.pending);
        if (!this.arm) {
          this.state.state = 'uncertain';
          this.changed();
          void this.bridges
            .command(identity, { kind: 'arm', scope: identity.scope, owner, nonce: randomUUID() })
            .catch(() => {
              if (this.identity === identity) this.unavailable();
            });
        }
      }, 13000);
      timer.unref();
      this.pending = { command, input, resolve, timer, uncertain: false };
      void this.bridges
        .command(identity, command, () => {
          identity.assertCurrent();
          if (
            this.stopped ||
            this.owner !== owner ||
            this.pending?.command !== command ||
            !validRuntime() ||
            input.isCurrent?.() === false
          )
            throw new Error('V2_SCOPE_UNAVAILABLE');
          // No await separates this durable node CAS from the bridge content write.
          input.beforeRelease?.(JSON.stringify(prompt), {
            messageId: hostMessageId,
            runtime: nativeRuntime(identity.scope),
            session: owner.chatId,
          });
          issued = true;
        })
        .then(
          (result) => {
            try {
              if ('kind' in result) this.evidence(result);
            } catch {
              this.unavailable();
            }
          },
          () => {
            if (!issued) {
              if (this.pending?.command === command) {
                clearTimeout(this.pending.timer);
                this.pending = undefined;
              }
              resolve({ state: 'failed', definiteNoBody: true });
              return;
            }
            if (this.pending?.command === command) {
              this.releasePending(this.pending);
              void this.bridges
                .command(identity, {
                  kind: 'arm',
                  scope: identity.scope,
                  owner,
                  nonce: randomUUID(),
                })
                .catch(() => {
                  if (this.identity === identity) this.unavailable();
                });
            }
          },
        );
    });
  }
  async stop(): Promise<void> {
    this.stopped = true;
    this.lateCompact = undefined;
    this.unlisten?.();
    this.unlisten = undefined;
    if (this.identity && this.owner)
      void this.bridges
        .command(this.identity, {
          kind: 'revoke',
          scope: this.identity.scope,
          owner: this.owner,
          nonce: randomUUID(),
        })
        .catch(() => {});
    this.unavailable();
  }
}
import { createHash } from 'node:crypto';
const createCanonicalHash = (text: string) =>
  createHash('sha256').update(JSON.stringify({ text })).digest('hex');
export const nativeRuntime = (scope: OpenCodeV2Scope): string =>
  scope.targetId + ':' + scope.generation + ':' + scope.bootId;
