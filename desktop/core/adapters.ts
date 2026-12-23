import type { CompactJob, Outcome } from './compact.js';
import { agentReplyInstruction } from './agent-reply-instruction.js';
import { EventEmitter } from 'node:events';
import {
  automaticRetryNotice,
  contentHash,
  cursorFollowup,
  cursorRetry,
} from './delivery-attempt.js';
import type {
  AdapterProfile,
  AdapterState,
  Attachment,
  Binding,
  SystemEvent,
} from '../shared/contracts.js';
import { AionUiAdapter } from './aionui-adapter.js';
import type { AionUiSessions } from './aionui-sessions.js';
import { ClaudeCodeAdapter } from './claude-adapter.js';
import type { ClaudeSessions } from './claude-sessions.js';
import { CodexDesktopAdapter } from './codex-adapter.js';
import { CodexQueueAdapter, type WakeCodexChat } from './codex-queue.js';
import { OpenCodeV2Adapter, type OpenCodeV2Bridges } from './opencode-v2-adapter.js';
import type { DeliveryAttempt, DeliveryMetadata } from './delivery-attempt.js';

// Offers and queued submissions do not establish receipt.
export type Admission = {
  state: 'admitted' | 'offered' | 'queued' | 'waiting' | 'failed' | 'uncertain' | 'revoked';
  error?: string;
  /** A contract rejection proves no body was accepted; never inferred from revoke/timeout. */
  definiteNoBody?: true;
};
export interface AgentMessageInput {
  fromNode: string;
  fromNickname: string;
  text: string;
  files: (Attachment & { localPath: string })[];
}
export interface PresentedAgentMessage {
  text: string;
  deliveredAt: number;
}
export type EventInput = {
  nickname: string;
  binding: Binding;
  messageId: string;
  isCurrent?: () => boolean;
  /** Synchronous, one-shot node-owned gate immediately before content leaves. */
  beforeRelease?: (actualRepresentation: string, host?: DeliveryMetadata['host']) => void;
  /** Private common-ledger attempt; never host/model-controlled input. */
  deliveryAttempt?: DeliveryAttempt;
  transferredRetry?: boolean;
  onHostAccepted?: () => void;
  onNativeProjected?: (witness: {
    host: NonNullable<DeliveryMetadata['host']>;
    payloadHash: string;
  }) => void;
} & (
  | {
      message: AgentMessageInput;
      replyRef: string;
      /** Mailbox order of this message and the newest message ready for the binding. */
      sequence?: number;
      backlogUntil?: number;
      /** Node-owned, memoized presentation created at the exact serialization boundary. */
      presentMessage?: (repeated?: (text: string) => boolean) => PresentedAgentMessage;
      systemEvent?: never;
    }
  | { systemEvent: SystemEvent; message?: never }
);
const markdownName = (text: string): string => text.replace(/[\\`*_{}\[\]<>#!|]/g, '\\$&');
export function agentMessageText(input: EventInput, repeated?: (text: string) => boolean): string {
  if (input.systemEvent)
    return input.systemEvent.agentRemoved
      ? `Agent ${markdownName(input.nickname)} and its local MCP history were removed by the user. This connection is disabled.`
      : input.systemEvent.historyCleared
        ? `Agent ${markdownName(input.nickname)} was reset by the user. Its previous MCP history was deleted. This connection is disabled.`
        : `Agent ${markdownName(input.nickname)} was moved to another chat by the user. This connection is disabled.`;
  const presented = input.presentMessage?.(repeated);
  if (presented) return presented.text;
  const { fromNickname, text, files } = input.message;
  const attachments = files.length
    ? '\n\nAttachments:\n' +
      files
        .map((file) => {
          const target = file.localPath
            .replaceAll('\\', '/')
            .replace(/[<>\r\n]/g, (character) => encodeURIComponent(character));
          return `- [${markdownName(file.name)}](<${target}>)`;
        })
        .join('\n')
    : '';
  if (input.replyRef === '' && fromNickname === 'Auto Notifier')
    return `**Incoming NCF Agent Interconnect**\nFrom: Auto Notifier\n\n${text}`;
  const sender = markdownName(JSON.stringify(fromNickname));
  return `**Incoming NCF Agent Interconnect**\nFrom: ${sender}\n\n${text}${attachments}\n\nReply-To: ${input.replyRef}\n${agentReplyInstruction(input.replyRef)}`;
}
// An adapter admits an event to an exact existing session. It does not execute
// arbitrary CLI commands and does not infer permission from peer text.
export interface AgentAdapter {
  compact?(job: CompactJob): Promise<Outcome>;
  status(): AdapterState;
  start(): Promise<void>;
  deliver(input: EventInput): Promise<Admission>;
  stop(): Promise<void>;
  /** Wake-only adapters signal waiting messages; content arrives through agent_read. */
  readonly wakeOnly?: boolean;
  readonly contentGate?: boolean;
  /** Whether an earlier offer still stands in the current transport lifecycle. */
  offerCurrent?(messageId: string): boolean;
  /** Wake-only adapters observe agent_read to coalesce and renew their signals. */
  beforeRead?(connectionId: string): void;
  afterRead?(connectionId: string, remaining: boolean): void;
}
const capabilities = {
  wakeIdle: false,
  receiveActive: false,
  nativeDisplay: false,
  exactSession: false,
};
class ManualAdapter implements AgentAdapter {
  constructor(readonly profile: AdapterProfile) {}
  status(): AdapterState {
    return {
      id: this.profile.id,
      label: this.profile.label,
      kind: 'manual',
      capabilities,
      state: 'manual',
      error: null,
    };
  }
  async start(): Promise<void> {}
  async deliver(): Promise<Admission> {
    return { state: 'waiting' };
  }
  async stop(): Promise<void> {}
}

type CursorHookResponse = { followup_message?: string };
type CursorWaiter = {
  resolve: (value: CursorHookResponse) => void;
};
type CursorAdmission = {
  promptHash: string;
  isCurrent?: () => boolean;
  resolve: (value: Admission) => void;
  timer: NodeJS.Timeout;
};

/** Event-driven exact-chat delivery through Cursor's native Agent hooks. */
export class CursorHookAdapter implements AgentAdapter {
  readonly wakeOnly = false;
  readonly contentGate = true;
  private state: AdapterState;
  private waiter?: CursorWaiter;
  private admission?: CursorAdmission;
  private lastConfirmedPrompt?: string;
  private previousDisplay?: string;
  private stopped = false;
  constructor(
    readonly profile: AdapterProfile,
    readonly changed: () => void,
    readonly idle: () => void,
  ) {
    this.state = {
      id: profile.id,
      label: profile.label,
      kind: 'cursor-hook',
      capabilities: {
        wakeIdle: true,
        receiveActive: true,
        nativeDisplay: true,
        exactSession: true,
      },
      state: 'checking',
      error: null,
    };
  }
  status(): AdapterState {
    return { ...this.state };
  }
  hasActiveWait(): boolean {
    return !this.stopped && this.state.state === 'ready' && this.waiter !== undefined;
  }
  async start(): Promise<void> {
    if (this.stopped) return;
    this.state.state = 'error';
    this.state.error = 'Send any message in this Cursor chat to restore delivery';
    this.changed();
  }
  activate(forceChanged = false): void {
    if (this.stopped) return;
    const changed = this.state.state !== 'ready' || this.state.error !== null;
    this.state.state = 'ready';
    this.state.error = null;
    if (changed || forceChanged) this.changed();
  }
  recover(): void {
    if (this.stopped) return;
    const wasActive = this.waiter !== undefined;
    this.waiter?.resolve({});
    this.waiter = undefined;
    const changed = this.state.state !== 'recovering' || this.state.error !== null;
    this.state.state = 'recovering';
    this.state.error = null;
    if (changed || wasActive) this.changed();
  }
  acknowledge(promptHash?: string): boolean {
    if (!promptHash) return false;
    if (this.admission?.promptHash !== promptHash) return this.lastConfirmedPrompt === promptHash;
    this.activate();
    const admission = this.admission;
    this.admission = undefined;
    clearTimeout(admission.timer);
    this.lastConfirmedPrompt = promptHash;
    admission.resolve(
      admission.isCurrent && !admission.isCurrent() ? { state: 'revoked' } : { state: 'admitted' },
    );
    this.idle();
    return true;
  }
  wait(status: string | undefined, signal: AbortSignal): Promise<CursorHookResponse> {
    if (status !== 'completed' || this.stopped || signal.aborted) {
      if (!this.stopped && this.state.state === 'recovering') {
        this.state.state = 'error';
        this.state.error = 'Send any message in this Cursor chat to restore delivery';
        this.changed();
      }
      return Promise.resolve({});
    }
    const wasActive = this.waiter !== undefined;
    this.waiter?.resolve({});
    return new Promise<CursorHookResponse>((resolve) => {
      const waiter = { resolve };
      this.waiter = waiter;
      this.activate(!wasActive);
      const close = () => {
        if (this.waiter !== waiter) return;
        this.waiter = undefined;
        resolve({});
        if (!this.admission) {
          this.state.state = 'error';
          this.state.error = 'Send any message in this Cursor chat to restore delivery';
        }
        this.changed();
      };
      signal.addEventListener('abort', close, { once: true });
      this.idle();
    });
  }
  end(): void {
    this.waiter?.resolve({});
    this.waiter = undefined;
    if (this.admission) {
      const admission = this.admission;
      this.admission = undefined;
      clearTimeout(admission.timer);
      admission.resolve({
        state: 'uncertain',
        error: 'Cursor closed before confirming message admission',
      });
    }
    if (!this.stopped) {
      this.state.state = 'error';
      this.state.error = 'Send any message in this Cursor chat to restore delivery';
      this.changed();
    }
  }
  async deliver(input: EventInput): Promise<Admission> {
    if (this.stopped) return { state: 'failed', error: 'The Cursor integration is disconnected' };
    if (!this.waiter || this.admission) return { state: 'waiting' };
    if (input.isCurrent && !input.isCurrent()) return { state: 'revoked' };
    const waiter = this.waiter;
    this.waiter = undefined;
    this.changed();
    // Cursor echoes only a hash of the visible prompt. Repeated text can now
    // share a sender address and both displayed timestamps within a second.
    const retry =
      input.deliveryAttempt?.meta.phase === 'uncertain' &&
      input.deliveryAttempt.meta.host?.runtime === cursorFollowup;
    const bodyText = agentMessageText(input, (body) => {
      const hash = contentHash(body);
      const repeated = this.previousDisplay === hash;
      this.previousDisplay = hash;
      return repeated;
    });
    const text = retry ? automaticRetryNotice + bodyText : bodyText;
    const promptHash = contentHash(text);
    const response = { followup_message: text };
    const representation = JSON.stringify(response);
    return new Promise<Admission>((resolve) => {
      const timer = setTimeout(() => {
        if (this.admission?.promptHash !== promptHash) return;
        this.admission = undefined;
        resolve({
          state: 'uncertain',
          error: 'Cursor did not confirm native message admission',
        });
      }, 30000);
      timer.unref();
      this.admission = { promptHash, isCurrent: input.isCurrent, resolve, timer };
      try {
        input.beforeRelease?.(representation, {
          runtime: retry || input.transferredRetry ? cursorRetry : cursorFollowup,
          session: input.binding.chatId,
          messageId: promptHash,
        });
      } catch (error) {
        clearTimeout(timer);
        this.admission = undefined;
        waiter.resolve({});
        resolve({ state: 'failed', error: (error as Error).message });
        return;
      }
      waiter.resolve(response);
    });
  }
  async stop(): Promise<void> {
    this.stopped = true;
    this.end();
    this.state.state = 'error';
    this.state.error = 'The Cursor integration is disconnected';
    this.changed();
  }
}

export class OpenCodeAdapter implements AgentAdapter {
  readonly contentGate = true;
  private state: AdapterState;
  private controller = new AbortController();
  private streamTask?: Promise<void>;
  private streamController?: AbortController;
  private starting?: Promise<void>;
  private retry?: NodeJS.Timeout;
  constructor(
    readonly profile: AdapterProfile,
    readonly changed: () => void,
    readonly idle: () => void,
  ) {
    this.state = {
      id: profile.id,
      label: profile.label,
      kind: 'opencode-http',
      capabilities: { ...capabilities, wakeIdle: true, exactSession: true },
      state: 'checking',
      error: null,
      released: profile.released === true,
    };
  }
  status(): AdapterState {
    return { ...this.state };
  }
  private reconnect(): void {
    if (!this.controller.signal.aborted && !this.retry) {
      this.retry = setTimeout(() => {
        this.retry = undefined;
        void this.start();
      }, 3000);
      this.retry.unref();
    }
  }
  private failure(state: 'failed' | 'uncertain', error: string): Admission {
    this.state.state = state === 'uncertain' ? 'uncertain' : 'error';
    this.state.error = error;
    this.changed();
    this.reconnect();
    return { state, error };
  }
  private url(route: string): URL {
    const url = new URL(this.profile.baseUrl ?? '');
    if (
      !['http:', 'https:'].includes(url.protocol) ||
      url.username ||
      url.password ||
      url.hash ||
      url.search
    )
      throw new Error('Invalid OpenCode API address');
    if (url.protocol === 'http:' && !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname))
      throw new Error('Unencrypted HTTP is only allowed for local OpenCode');
    const [pathname, query] = route.split('?', 2);
    url.pathname = url.pathname.replace(/\/$/, '') + pathname;
    if (query) url.search = query;
    return url;
  }
  private headers(): Record<string, string> {
    return {
      'content-type': 'application/json',
      ...(this.profile.password
        ? {
            authorization:
              'Basic ' +
              Buffer.from(
                (this.profile.username ?? 'opencode') + ':' + this.profile.password,
              ).toString('base64'),
          }
        : {}),
    };
  }
  async compact(job: CompactJob): Promise<Outcome> {
    const session = this.profile.sessionId;
    if (!session || job.binding.chatId !== session || this.profile.released) return 'failed';
    let issued = false;
    try {
      const route = '/session/' + encodeURIComponent(session);
      const deadline = Date.now() + 300000;
      while (job.current() && Date.now() < deadline) {
        const states = await this.request('/session/status');
        if (!states.ok) return states.status === 404 ? 'unsupported' : 'failed';
        const status = ((await states.json()) as Record<string, { type: string }>)[session]?.type;
        if (!status || status === 'idle') break;
        await new Promise<void>((resolve) => setTimeout(resolve, 500).unref());
      }
      const exact = await this.request(route);
      if (!exact.ok || ((await exact.json()) as { id: string }).id !== session) return 'failed';
      const page = await this.request(route + '/message?limit=20');
      if (!page.ok) return page.status === 404 ? 'unsupported' : 'failed';
      const rows = (await page.json()) as {
        info: {
          role: string;
          sessionID: string;
          id: string;
          model?: { providerID: string; modelID: string };
        };
      }[];
      const model = rows.findLast((r) => r.info.role === 'user' && r.info.sessionID === session)
        ?.info.model;
      if (!model?.providerID || !model.modelID) return 'unsupported';
      if (!job.current() || Date.now() >= deadline) return 'failed';
      issued = true;
      const result = await this.request(route + '/summarize', {
        method: 'POST',
        body: JSON.stringify({ providerID: model.providerID, modelID: model.modelID, auto: false }),
        signal: AbortSignal.timeout(300000),
      });
      if (!result.ok) return result.status === 404 ? 'unsupported' : 'failed';
      if ((await result.json()) !== true) return 'failed';
      const after = await this.request(route + '/message?limit=20');
      if (!after.ok) return 'pending';
      const messages = (await after.json()) as {
        info: {
          sessionID: string;
          id: string;
          role: string;
          summary?: boolean;
          error?: unknown;
          finish?: string;
          parentID?: string;
        };
        parts?: { type: string; auto?: boolean }[];
      }[];
      const manual = messages.filter(
        (m) =>
          m.info.sessionID === session &&
          !rows.some((r) => r.info.id === m.info.id) &&
          m.parts?.some((p) => p.type === 'compaction' && p.auto === false),
      );
      if (manual.length !== 1) return 'pending';
      const answer = messages.find(
        (m) =>
          m.info.sessionID === session &&
          m.info.role === 'assistant' &&
          m.info.summary &&
          m.info.parentID === manual[0].info.id,
      );
      return answer?.info.error ? 'failed' : answer?.info.finish ? 'completed' : 'pending';
    } catch {
      return issued ? 'pending' : 'failed';
    }
  }
  private async request(route: string, init: RequestInit = {}): Promise<Response> {
    return fetch(this.url(route), {
      ...init,
      headers: this.headers(),
      redirect: 'error',
      signal: AbortSignal.any([this.controller.signal, init.signal ?? AbortSignal.timeout(10000)]),
    });
  }
  start(): Promise<void> {
    if (!this.starting)
      this.starting = this.startNow().finally(() => {
        this.starting = undefined;
      });
    return this.starting;
  }
  private async startNow(): Promise<void> {
    if (this.controller.signal.aborted) return;
    if (this.profile.released) {
      // The client released the connection; keep the raw diagnostic for
      // details but surface this as a released fact, not a transport error.
      this.state.state = 'error';
      this.state.error = 'OpenCode is disconnected';
      this.state.released = true;
      this.changed();
      return;
    }
    clearTimeout(this.retry);
    this.retry = undefined;
    this.streamController?.abort();
    await this.streamTask;
    try {
      if (!this.profile.sessionId)
        throw new Error('The OpenCode integration did not provide the current chat');
      const res = await this.request('/session/' + encodeURIComponent(this.profile.sessionId));
      if (!res.ok) throw new Error('OpenCode API v1: session unavailable (' + res.status + ')');
      const body = (await res.json()) as { id?: string };
      if (body.id !== this.profile.sessionId)
        throw new Error('OpenCode returned a different session');
      const stream = (this.streamController = new AbortController());
      await new Promise<void>((resolve, reject) => {
        const timeout = setTimeout(() => {
          stream.abort();
          reject(new Error('The OpenCode event stream did not connect'));
        }, 10000);
        this.streamTask = this.subscribe(stream.signal, (error) => {
          clearTimeout(timeout);
          if (error) reject(error);
          else resolve();
        });
      });
      this.state.state = 'ready';
      this.state.error = null;
      this.state.released = false;
    } catch (e) {
      if (!this.controller.signal.aborted) {
        this.state.state = 'error';
        this.state.error = (e as Error).message;
        this.state.released = false;
        this.reconnect();
      }
    }
    this.changed();
  }
  private async subscribe(signal: AbortSignal, connected: (error?: Error) => void): Promise<void> {
    try {
      const response = await fetch(this.url('/event'), {
        headers: this.headers(),
        redirect: 'error',
        signal: AbortSignal.any([signal, this.controller.signal]),
      });
      if (!response.ok || !response.body)
        throw new Error('The OpenCode event stream is unavailable');
      connected();
      let buffer = '';
      const decoder = new TextDecoder();
      for await (const chunk of response.body) {
        buffer += decoder.decode(chunk, { stream: true });
        if (buffer.length > 1024 * 1024) throw new Error('The OpenCode event frame is too large');
        let end: number;
        let delimiter: RegExpMatchArray | null;
        while ((delimiter = buffer.match(/\r?\n\r?\n/)) !== null) {
          end = delimiter.index!;
          const frame = buffer.slice(0, end);
          buffer = buffer.slice(end + delimiter[0].length);
          const data = frame
            .split(/\r?\n/)
            .filter((l) => l.startsWith('data:'))
            .map((l) => l.slice(5).trim())
            .join('\n');
          if (!data) continue;
          const event = JSON.parse(data) as {
            type?: string;
            properties?: { sessionID?: string; status?: { type?: string } };
          };
          if (
            event.properties?.sessionID === this.profile.sessionId &&
            ((event.type === 'session.status' && event.properties?.status?.type === 'idle') ||
              event.type === 'session.idle')
          )
            this.idle();
        }
      }
      if (!this.controller.signal.aborted && !signal.aborted)
        throw new Error('The OpenCode event stream was closed');
    } catch (e) {
      connected(e as Error);
      if (!this.controller.signal.aborted && !signal.aborted) {
        this.state.state = 'error';
        this.state.error = (e as Error).message;
        this.changed();
        // Reconnect the push stream; no periodic agent polling.
        this.reconnect();
      }
    }
  }
  async deliver(input: EventInput): Promise<Admission> {
    if (this.state.state !== 'ready')
      return { state: 'failed', error: this.state.error ?? 'The adapter is disconnected' };
    try {
      const status = await this.request('/session/status');
      if (!status.ok) return this.failure('failed', 'Could not determine whether OpenCode is busy');
      const states = (await status.json()) as Record<string, { type?: string }>;
      if (states[this.profile.sessionId!]?.type === 'busy') return { state: 'waiting' };
    } catch (e) {
      return this.failure('failed', (e as Error).message);
    }
    if (input.isCurrent && !input.isCurrent()) return { state: 'revoked' };
    try {
      const text = agentMessageText(input);
      const route = '/session/' + encodeURIComponent(this.profile.sessionId!) + '/prompt_async';
      const body = JSON.stringify({ parts: [{ type: 'text', text }] });
      input.beforeRelease?.(body);
      const response = await this.request(route, { method: 'POST', body });
      // A status code alone cannot rule out admission after the POST.
      if ([409, 429].includes(response.status)) return { state: 'uncertain' };
      if (!response.ok)
        return this.failure(
          response.status >= 500 ? 'uncertain' : 'failed',
          'OpenCode rejected the message: ' + response.status,
        );
      return { state: 'admitted' };
    } catch (e) {
      return this.failure('uncertain', (e as Error).message);
    }
  }
  async stop(): Promise<void> {
    clearTimeout(this.retry);
    this.controller.abort();
    this.streamController?.abort();
    await this.starting;
    await this.streamTask;
    this.state.state = 'error';
    this.state.error = 'OpenCode is disconnected';
    this.state.released = this.profile.released === true;
    this.changed();
  }
}

export class AdapterRegistry extends EventEmitter {
  private adapters = new Map<string, AgentAdapter>();
  constructor(
    private readonly aionui?: AionUiSessions,
    private readonly claude?: ClaudeSessions,
    private readonly opencodeV2?: OpenCodeV2Bridges,
    private readonly wakeCodexChat?: WakeCodexChat,
  ) {
    super();
  }
  async configure(profiles: AdapterProfile[]): Promise<void> {
    await this.close();
    await Promise.all(profiles.map((profile) => this.add(profile)));
    this.emit('idle');
  }
  async add(profile: AdapterProfile): Promise<void> {
    await this.adapters.get(profile.id)?.stop();
    const changed = () => {
        this.emit('change');
        if (this.adapters.get(profile.id)?.status().state === 'ready') this.emit('idle');
      },
      idle = () => this.emit('idle');
    const adapter =
      profile.kind === 'manual'
        ? new ManualAdapter(profile)
        : profile.kind === 'codex-desktop'
          ? profile.codexQueue
            ? this.prepareCodexQueue(profile)
            : this.prepareCodexDesktop(profile)
          : profile.kind === 'cursor-hook'
            ? new CursorHookAdapter(profile, changed, idle)
            : profile.kind === 'aionui'
              ? new AionUiAdapter(profile, this.aionui!, changed, idle)
              : profile.kind === 'opencode-v2'
                ? new OpenCodeV2Adapter(profile, this.opencodeV2!, changed, idle)
                : profile.kind === 'claude-code'
                  ? new ClaudeCodeAdapter(profile, this.claude!, changed, idle)
                  : new OpenCodeAdapter(profile, changed, idle);
    this.adapters.set(profile.id, adapter);
    await adapter.start();
  }
  prepareCodexDesktop(profile: AdapterProfile): CodexDesktopAdapter {
    const adapter = new CodexDesktopAdapter(profile, () => {
      if (this.adapters.get(profile.id) !== adapter) return;
      this.emit('change');
      if (adapter.status().state === 'ready') this.emit('idle');
    });
    return adapter;
  }
  prepareCodexQueue(profile: AdapterProfile): CodexQueueAdapter {
    const adapter = CodexQueueAdapter.forDesktop(
      profile,
      () => {
        if (this.adapters.get(profile.id) !== adapter) return;
        this.emit('change');
        if (adapter.status().state === 'ready') this.emit('idle');
      },
      this.wakeCodexChat,
    );
    return adapter;
  }

  assertCurrent(id: string, expected: AgentAdapter | undefined): void {
    if (this.adapters.get(id) !== expected) throw new Error('The saved Codex adapter changed');
  }

  activateCodexAdapter(
    previous: AgentAdapter | undefined,
    prepared: CodexQueueAdapter | CodexDesktopAdapter,
  ): () => void {
    const id = prepared.profile.id;
    this.assertCurrent(id, previous);
    this.adapters.set(id, prepared);
    return () => {
      if (this.adapters.get(id) !== prepared) return;
      if (previous) this.adapters.set(id, previous);
      else this.adapters.delete(id);
    };
  }

  states(): AdapterState[] {
    return [...this.adapters.values()].map((a) => a.status());
  }
  async remove(id: string): Promise<void> {
    const adapter = this.adapters.get(id);
    this.adapters.delete(id);
    await adapter?.stop();
  }
  find(id: string) {
    return this.adapters.get(id);
  }
  matches(id: string, adapter: AgentAdapter) {
    return this.adapters.get(id) === adapter;
  }
  get(id: string): AgentAdapter {
    const adapter = this.adapters.get(id);
    if (!adapter) throw new Error('Adapter not found');
    return adapter;
  }
  async close(): Promise<void> {
    await Promise.all([...this.adapters.values()].map((a) => a.stop()));
    this.adapters.clear();
  }
}
