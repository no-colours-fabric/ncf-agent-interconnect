import { ManualChatChannels } from './manual-chat-channel.js';
import { CodexSends } from './codex-send.js';
import { EventEmitter } from 'node:events';
import { randomUUID, createHash, randomBytes } from 'node:crypto';
import { mkdir, readFile, writeFile, rename, lstat, realpath } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { z } from 'zod';
import {
  envelopeSchema,
  agentApplicationSchema,
  deliveryStatus,
  nicknameKey,
  nicknameSchema,
  type AdapterProfile,
  type Attachment,
  type AgentClearInput,
  type AgentClearResponse,
  type Envelope,
  type Snapshot,
  type SendInput,
  type SendResult,
  type AgentDirectory,
  type NicknameConflict,
  type Message,
  type Binding,
} from '../shared/contracts.js';
import {
  SettingsFile,
  localAddresses,
  adapterSchema,
  atomicJson,
  networkExclusionsSchema,
} from './settings.js';
import { AgentStore, type ConnectInput, type ConnectResult } from './agent-store.js';
import { FileStore } from './files.js';
import { AttachmentProvenance, type ManagedAttachmentFile } from './attachment-provenance.js';
import {
  PeerAttachmentLimitError,
  peerRemovalToken,
  PeerNetwork,
  secretMatches,
  type Frame,
} from './peer.js';
import { attachmentLimitSchema } from '../shared/attachment-limit.js';
import {
  removeReceivedAttachmentsSchema,
  type ReceivedAttachmentCleanupResult,
  type ReceivedAttachmentUsage,
  type RemoveReceivedAttachments,
} from '../shared/attachment-cleanup.js';
import type { LocalLanNode } from './lan-discovery.js';
import { LanSearch, lanSearchLimits, type LanSearchOptions } from './lan-search.js';
import { AdapterRegistry, CursorHookAdapter, type AgentAdapter } from './adapters.js';
import { ClaudeCodeAdapter } from './claude-adapter.js';
import { McpEndpoint } from './mcp-http.js';
import {
  CodexRenameReconnectRequired,
  OwnBindingRecoveryUnavailable,
  SendChatRequired,
  McpHistoryPageFailure,
  McpReadAttachmentFailure,
} from './mcp-agent-guidance.js';
import type { ResponseInvocation } from './mcp-response-handoff.js';
import { contentHash, type DeliveryAttempt } from './delivery-attempt.js';
import { mcpInstructions } from './instructions.js';
import { ClientContexts, type ClientContext } from './client-contexts.js';
import {
  CodexDesktopAdapter,
  discoverCodex,
  codexEndpoints,
  CodexDesktopUnavailable,
} from './codex-adapter.js';
import {
  CodexQueueAdapter,
  CodexConnectFailure,
  type WakeCodexChat,
  codexQueueHome,
  codexQueueLocator,
  type CodexConfirmationOffer,
} from './codex-queue.js';
import { AionUiSessions } from './aionui-sessions.js';
import { ClaudeSessions, helperCallSchema, type ClaudeProofLease } from './claude-sessions.js';
import {
  claudePluginFiles,
  publishClaudePlugin,
  type ClaudePluginRuntime,
} from './claude-plugin.js';
import { WakeClaims, wakePending } from './claude-wake.js';
import { ClaudeNativeIncoming } from './claude-native-incoming.js';
import type { McpSetupClient } from '../shared/mcp-setup.js';
import type { AionUiSetupInstructions } from '../shared/aionui.js';
import { AgentPresence } from './presence.js';
import { cursorIntegration, quote } from './cursor-integration.js';
import { traceClaude } from '../integrations/claude-diagnostics.js';
import {
  defaultMessageDisplayContext,
  formatAgentMessagePresentation,
  type MessageDisplayContext,
  type MessagePresentationFile,
} from './message-presentation.js';
import { OpenCodeV2Auth } from './opencode-v2-auth.js';
import { codexMcpConfigurationMatches, openCodeV2ConfigurationHash } from './mcp-setup-editors.js';
import { McpSetupPaths } from './mcp-setup-paths.js';
import {
  OpenCodeV2Bridges,
  OpenCodeV2Adapter,
  type OpenCodeV2Identity,
} from './opencode-v2-adapter.js';

interface ClaudeDispatchSnapshot {
  connectionId: string;
  bindingGeneration: number;
  adapterId: string;
  adapter: AgentAdapter;
  sessionId: string | undefined;
  lifecycle: string;
  revision: number;
  backlogUntil: number;
  finalCursor: number;
  page: Message[];
  index: number;
  after: number;
}

const messagePresentationLimit = 384 * 1024;
const codexRecoveryLifetime = 5 * 60_000;
const codexRecoveryQueueLifetime = 24 * 60 * 60_000;
const codexRecoveryLimit = 16;

interface McpHost {
  client: string;
  meta?: Record<string, unknown>;
}

interface InboxReadWaiter {
  after: number;
  preferNative: boolean;
  nativeSelected: boolean;
  taking: boolean;
  wake: () => void;
}

interface CodexRecoveryTarget {
  nickname: string;
  threadId: string;
  socket: string;
  profile?: AdapterProfile;
  binding?: Binding;
  nameStamp: ReturnType<AgentStore['sourceStamp']>;
  epoch: string;
}

interface CodexRecoveryChallenge {
  target: CodexRecoveryTarget;
  digest: string;
  issuedAt: number;
  expires: number;
  state: 'pending' | 'retired' | 'used';
  offer?: Extract<CodexConfirmationOffer, { witness: unknown }>;
  observation?: Promise<CodexRecoveryResult>;
  launchWake?: Promise<void>;
  launchObserved?: boolean;
}

const codexRecoveryDescriptions = {
  codex_recovery_pending:
    'The confirmation was dispatched to this chat. Complete it only if it arrives here before expiry.',
  codex_recovery_queued:
    'The confirmation is queued in this chat. Complete it within five minutes of delivery to this chat and before the stated outer deadline.',
  codex_recovery_uncertain:
    'Delivery of the confirmation to this chat could not be verified. No duplicate was sent. This attempt expires at the stated time.',
  codex_recovery_unavailable:
    'This confirmation is unavailable. No additional confirmation was sent.',
  codex_recovery_expired: 'The confirmation expired. No additional confirmation was sent.',
};
type CodexRecoveryResult = {
  status: keyof typeof codexRecoveryDescriptions;
  description: string;
  expiresAt?: string;
  phase?: 'redeeming';
};
type ConnectedResult = ConnectResult & { delivery?: { automatic: boolean; description: string } };
type AutomaticConnectResult = ConnectedResult | CodexRecoveryResult;

interface AutomaticConnectInput {
  nickname: string;
  contextToken?: string;
  codexRecoveryToken?: string;
  recoverOnly?: boolean;
  connectionId?: string;
  transferId?: string;
  confirmTransfer?: boolean;
  resetHistory?: boolean;
}

export function codexThreadId(host: McpHost): string | undefined {
  if (!/codex/i.test(host.client)) return;
  let metadata = host.meta?.['x-codex-turn-metadata'];
  if (typeof metadata === 'string') {
    try {
      metadata = JSON.parse(metadata);
    } catch {
      return;
    }
  }
  const nested =
    metadata && typeof metadata === 'object' ? (metadata as Record<string, unknown>) : {};
  const candidates = [host.meta?.threadId, nested.thread_id, nested.threadId].filter(
    (value) => value !== undefined && value !== null,
  );
  const parsed = z.uuid().safeParse(candidates[0]);
  if (parsed.success && candidates.every((value) => value === parsed.data)) return parsed.data;
}

export class NodeService extends EventEmitter {
  store!: AgentStore;
  files!: FileStore;
  network!: PeerNetwork;
  mcp!: McpEndpoint;
  readonly settings: SettingsFile;
  readonly adapters: AdapterRegistry;
  readonly aionui: AionUiSessions;
  readonly claude: ClaudeSessions;
  readonly opencodeV2: OpenCodeV2Bridges;
  readonly codexHookSecret = randomBytes(32).toString('hex');
  readonly codexSends = new CodexSends(this);
  readonly manualChats = new ManualChatChannels(this);
  readonly openCodeHookSecret = randomBytes(32).toString('hex');
  readonly cursorHookSecret = randomBytes(32).toString('hex');
  readonly contexts = new ClientContexts(this);
  /** One-use claims for wake notices submitted by the installed Claude Code mod. */
  readonly wakeClaims: WakeClaims;
  private readonly nativeIncoming: ClaudeNativeIncoming;
  private claudeContextLeases = new Map<string, { lease: ClaudeProofLease; expires: number }>();
  private readonly presence: AgentPresence;
  private lanSearch?: LanSearch;
  private lanDiscoveryStarting?: Promise<void>;
  private lanSearchRequest = 0;
  running = false;
  private receiving: Promise<void> | null = null;
  private receiveAgain = false;
  deliveryIncarnation = randomUUID();
  private readonly nativeTransports = new WeakMap<AgentAdapter, string>();
  private dispatching = new Set<string>();
  private readonly pendingReads = new Map<string, InboxReadWaiter>();
  private adapterRedrain = new Set<string>();
  private claudeDispatchSnapshots = new Map<string, ClaudeDispatchSnapshot>();
  private jobs = new Set<Promise<void>>();
  private fileJobs = new Set<Promise<unknown>>();
  private attachmentProvenance!: AttachmentProvenance;
  private cleaningFiles: Promise<void> | null = null;
  private cleanFilesAgain = false;
  private async fileOperation<T>(work: () => Promise<T>): Promise<T> {
    const operation = this.files.withLease(work);
    this.fileJobs.add(operation);
    try {
      return await operation;
    } finally {
      this.fileJobs.delete(operation);
      this.drainFileCleanup();
    }
  }
  private drainFileCleanup(): void {
    if (this.closing || !this.store || !this.files) return;
    if (this.cleaningFiles) {
      this.cleanFilesAgain = true;
      return;
    }
    if (!this.store.fileCleanup().length) return;
    this.cleaningFiles = this.files
      .exclusive(async () => {
        for (const task of this.store.fileCleanup()) {
          try {
            await this.files.cleanup(
              task,
              (id) => this.store.attachmentReferenced(id),
              (id) => this.store.attachmentReferenced(id, task.messageId),
            );
            this.store.finishFileCleanup(task.messageId);
          } catch {
            // Keep the durable task for the next operation or restart; never log history or paths.
          }
        }
      })
      .finally(() => {
        this.cleaningFiles = null;
        const again = this.cleanFilesAgain;
        this.cleanFilesAgain = false;
        if (again) this.drainFileCleanup();
      });
  }
  private errors: string[] = [];
  private lifecycle: Promise<void> = Promise.resolve();
  private closing: Promise<void> | null = null;
  private adapterSetup: Promise<void> = Promise.resolve();
  private readonly codexRecovery = new Map<string, CodexRecoveryChallenge>();
  private readonly codexMigrationHead = new WeakMap<AgentAdapter, string>();
  private readonly codexReconnect = new WeakMap<
    AdapterProfile,
    {
      connectionId: string;
      generation: number;
      expires: number;
    }
  >();
  private readonly codexRecoveryAdapters = new Set<CodexQueueAdapter>();
  private readonly restoredCodexProjections = new WeakMap<CodexQueueAdapter, string>();
  private acceptingIntegrations = false;
  private directoryPublish?: NodeJS.Timeout;
  get integrationsReady(): boolean {
    return this.running && this.acceptingIntegrations;
  }
  constructor(
    readonly directory: string,
    private readonly integrationOptions: {
      codexSockets?: () => string[];
      runningCodexConfiguration?: () => Promise<string | undefined>;
      wakeCodexChat?: WakeCodexChat;
      clientLeaseMs?: number;
      lanDiscovery?: Omit<LanSearchOptions, 'local' | 'changed' | 'pairedNodeIds'>;
      presentationNow?: () => number;
      messageDisplayContext?: () => MessageDisplayContext;
    } = {},
  ) {
    super();
    this.settings = new SettingsFile(directory);
    this.aionui = new AionUiSessions(directory);
    this.claude = new ClaudeSessions(directory, {
      sendBinding: (session) => {
        const owner = this.store.bindingForChat('Claude Code', session);
        return owner
          ? JSON.stringify([owner.connectionId, owner.adapterId, owner.generation])
          : null;
      },
    });
    this.opencodeV2 = new OpenCodeV2Bridges(
      new OpenCodeV2Auth(directory, {
        configurationHash: async (filename) => {
          const info = await lstat(filename);
          if (
            !info.isFile() ||
            info.isSymbolicLink() ||
            info.nlink !== 1 ||
            info.size > 1024 * 1024
          )
            throw new Error('V2_TARGET_CONFIGURATION_MISMATCH');
          return openCodeV2ConfigurationHash(await readFile(filename, 'utf8'));
        },
      }),
      () => ({
        id: this.settings.value.nodeId,
        epoch: this.deliveryIncarnation,
        ready: this.integrationsReady,
      }),
      (id) => {
        const profile = this.settings.value.adapters.find(
          (profile) => profile.id === id && profile.kind === 'opencode-v2',
        );
        if (!profile) return;
        profile.released = true;
        if (!this.integrationsReady) return;
        const save = this.settings.save().catch(() => {
          if (this.running) this.problem('The ended OpenCode v2 session could not be saved');
        });
        this.jobs.add(save);
        void save.finally(() => this.jobs.delete(save));
      },
      () => this.emit('change'),
    );
    this.adapters = new AdapterRegistry(
      this.aionui,
      this.claude,
      this.opencodeV2,
      integrationOptions.wakeCodexChat,
    );
    this.wakeClaims = new WakeClaims({
      claude: this.claude,
      profiles: () => this.settings.value.adapters,
      store: {
        list: () => this.store.list(),
        get: (id, direction) => this.store.get(id, direction),
        history: (key, after, limit, unread, unfenced) =>
          this.store.history(key, after, limit, unread, unfenced),
      },
    });
    this.nativeIncoming = new ClaudeNativeIncoming({
      claude: this.claude,
      claims: this.wakeClaims,
      store: () => this.store,
      profiles: () => this.settings.value.adapters,
      ready: () => this.integrationsReady,
      presentationNow: () => this.presentationNow(),
      messageDisplayContext: () => this.messageDisplayContext(),
      materialize: (message) =>
        allFileResults(
          message.envelope.attachments.map(async (file) => ({
            ...file,
            localPath: await this.materializeAttachment(message.envelope.id, file),
          })),
        ),
      committed: (connectionId, ids) => this.nativeClaudeCommitted(connectionId, ids),
      changed: () => this.emit('change'),
      trace: (id, state) => {
        const attempt = this.store.claudeDelivery(id);
        traceClaude(path.join(this.directory, 'Integrations', 'node.json'), 'native.delivery', {
          attempt: id,
          helper: attempt?.helperId,
          session: typeof attempt?.scope.session === 'string' ? attempt.scope.session : undefined,
          epoch: typeof attempt?.scope.epoch === 'string' ? attempt.scope.epoch : undefined,
          outcome: state,
        });
      },
    });
    this.claude.wakeIssuer = (session, sinkId, connectionId) => {
      const native = this.claude.wakeSink(session)?.nativeIncoming === 1;
      const pending = wakePending(
        { claude: this.claude, profiles: () => this.settings.value.adapters, store: this.store },
        session,
        native
          ? {
              limit: 20,
              eligible: () => true,
              select: (key) => this.store.claudeIncomingIds(key),
              connectionId,
            }
          : undefined,
      );
      if (typeof pending === 'string') return;
      try {
        const claim = this.wakeClaims.issue(session, pending, native ? sinkId : undefined);
        return { claim: claim.id, notice: claim.notice };
      } catch {
        return;
      }
    };
    this.claude.wakeQueued = (session, connectionId) =>
      this.nativeIncoming.queued(session, connectionId) ||
      this.wakeClaims.queued(session, connectionId);
    this.claude.on('problem', (message: string) => this.problem(message));
    this.claude.on('helperGone', (helperId: string, epoch: string) => {
      if (this.store && this.store.claudeHelperGone(helperId, epoch)) this.emit('change');
    });
    this.claude.on('change', () => {
      this.nativeIncoming.observe();
      for (const [key, snapshot] of this.claudeDispatchSnapshots)
        if (snapshot.lifecycle !== this.claudeDispatchLifecycle(snapshot.sessionId))
          this.claudeDispatchSnapshots.delete(key);
    });
    this.aionui.on('change', () => this.emit('change'));
    this.presence = new AgentPresence(
      () => this.refreshPresence(),
      integrationOptions.clientLeaseMs,
    );
  }
  private presentationNow(): number {
    return this.integrationOptions.presentationNow?.() ?? Date.now();
  }
  private messageDisplayContext(): MessageDisplayContext {
    return this.integrationOptions.messageDisplayContext?.() ?? defaultMessageDisplayContext();
  }
  private formatMessagePresentation(
    envelope: Envelope,
    files: readonly MessagePresentationFile[],
    replyRef: string,
    deliveredAt: number,
    display = this.messageDisplayContext(),
  ): string {
    const text = formatAgentMessagePresentation({
      fromNickname: envelope.fromNickname,
      sentAt: envelope.createdAt,
      deliveredAt,
      locale: display.locale,
      timeZone: display.timeZone,
      text: envelope.text,
      files,
      replyRef,
    });
    if (text.length > messagePresentationLimit)
      throw new Error('The incoming message presentation is too large');
    return text;
  }
  private presentMessage(
    envelope: Envelope,
    files: readonly MessagePresentationFile[],
    replyRef: string,
  ): () => { text: string; deliveredAt: number } {
    let presentation: { text: string; deliveredAt: number } | undefined;
    return () => {
      if (!presentation) {
        const deliveredAt = this.presentationNow();
        presentation = {
          deliveredAt,
          text: this.formatMessagePresentation(envelope, files, replyRef, deliveredAt),
        };
      }
      return presentation;
    };
  }
  claudeNativePrepare(raw: unknown, signal: AbortSignal) {
    return this.fileOperation(() => this.nativeIncoming.prepare(raw, signal));
  }
  claudeNativeAdmit(raw: unknown) {
    return this.fileOperation(() => this.nativeIncoming.admit(raw));
  }
  claudeNativeReport(raw: unknown) {
    return this.fileOperation(() => this.nativeIncoming.report(raw));
  }
  claudeNativeValidateRelease(raw: unknown): void {
    this.nativeIncoming.validateRelease(raw);
  }
  private async nativeClaudeCommitted(connectionId: string, ids: string[]): Promise<void> {
    await Promise.all(
      ids.map(async (id) => {
        const row = this.store.get(id, 'in');
        if (row && row.envelope.fromNode !== this.settings.value.nodeId)
          await this.network.receipt(row.envelope.fromNode, id, 'processed').catch(() => {});
        else if (row) this.scheduleSourceCleanup(id);
      }),
    );
    try {
      const owner = this.store.assertOwner(connectionId);
      const adapter = this.adapters.get(owner.binding.adapterId);
      if (adapter instanceof ClaudeCodeAdapter)
        adapter.nativeCommitted(
          connectionId,
          ids,
          this.store.claudeIncomingIds(owner.key, 1).length > 0,
        );
    } catch {
      // An owner that changed during the receipt notification has its own lifecycle.
    }
    traceClaude(path.join(this.directory, 'Integrations', 'node.json'), 'native.delivery', {
      outcome: 'committed',
      count: ids.length,
    });
    this.emit('change');
  }
  private get integrationExtension(): string {
    return import.meta.url.endsWith('.ts') ? 'ts' : 'js';
  }
  private get openCodePlugin(): string {
    return path.join(this.directory, 'Integrations', 'opencode.' + this.integrationExtension);
  }
  private async publishIntegration(): Promise<void> {
    await mkdir(path.dirname(this.openCodePlugin), { recursive: true, mode: 0o700 });
    for (const name of ['send-hash', 'opencode']) {
      const file = name + '.' + this.integrationExtension;
      const source = await readFile(new URL('../integrations/' + file, import.meta.url));
      const published = path.join(path.dirname(this.openCodePlugin), file);
      const temporary = published + '.' + randomUUID() + '.tmp';
      await writeFile(temporary, source, { mode: 0o600, flag: 'wx' });
      await rename(temporary, published);
    }
    await atomicJson(
      path.join(this.directory, 'Integrations', 'mcp-generation.json'),
      this.deliveryIncarnation,
    );
    await atomicJson(path.join(this.directory, 'Integrations', 'node.json'), {
      url: this.snapshot().mcpUrl,
      token: this.settings.value.localToken,
    });
    await atomicJson(
      path.join(this.directory, 'Integrations', 'opencode-host.key'),
      this.openCodeHookSecret,
    );
    await atomicJson(
      path.join(this.directory, 'Integrations', 'codex-send.key'),
      this.codexHookSecret,
    );
    await atomicJson(
      path.join(this.directory, 'Integrations', 'cursor-send.key'),
      this.cursorHookSecret,
    );
    await publishClaudePlugin(this.claudePluginRoot, claudePluginFiles(await this.claudeRuntime()));
  }
  get claudePluginRoot(): string {
    return path.join(this.directory, 'Integrations', 'claude-code');
  }
  async claudeRuntime(): Promise<ClaudePluginRuntime> {
    const manifest = JSON.parse(
      await readFile(new URL('../../package.json', import.meta.url), 'utf8'),
    ) as { version: string };
    return {
      execPath: process.execPath,
      // Source checks run the TypeScript entry; packages run plain JavaScript.
      runtimeArgs:
        this.integrationExtension === 'ts' ? ['--import', import.meta.resolve('tsx')] : [],
      script: fileURLToPath(
        new URL('../integrations/claude-code.' + this.integrationExtension, import.meta.url),
      ),
      nodeFile: path.join(this.directory, 'Integrations', 'node.json'),
      platform: process.platform,
      version: manifest.version,
    };
  }
  async open(): Promise<void> {
    await this.settings.load();
    await this.aionui.load();
    await this.claude.load();
    this.store = new AgentStore(this.directory);
    this.attachmentProvenance = new AttachmentProvenance(this.directory);
    this.files = new FileStore(
      this.directory,
      this.settings.value.exportRoots,
      () => this.settings.attachmentLimitMiB,
    );
    await this.files.init();
    this.adapters.on('change', () => {
      this.refreshPresence();
      this.emit('change');
    });
    this.adapters.on('idle', () => this.drainAdapters(true));
    await this.start();
  }
  private transition(work: () => Promise<void>): Promise<void> {
    const operation = this.lifecycle.then(work);
    this.lifecycle = operation.catch(() => {});
    return operation;
  }
  start(): Promise<void> {
    if (this.closing) return Promise.reject(new Error('The app is closing'));
    return this.transition(() => this.startNow());
  }
  private async startNow(): Promise<void> {
    if (this.running) return;
    this.deliveryIncarnation = randomUUID();
    this.network = new PeerNetwork(this.settings);
    this.presence.reset();
    this.mcp = new McpEndpoint(this);
    this.network.onFrame = (id, frame) => this.receive(id, frame);
    this.network.onIdentity = async (id, label, isCurrent) => {
      const current = this.settings.value.peers.find((peer) => peer.id === id);
      if (!current || current.label === label || !isCurrent()) return;
      try {
        await this.settings.savePeers(
          (peers) => peers.map((peer) => (peer.id === id ? { ...peer, label } : peer)),
          () => {
            if (!isCurrent()) throw new Error('The peer authorization changed');
          },
        );
      } catch {
        if (!isCurrent()) return;
        this.problem('The remote node name changed, but the new name could not be saved.');
        return;
      }
      this.emit('change');
      this.mcp.notify({ source: 'application', type: 'directory_changed', nodeId: id });
    };
    this.network.on('change', () => {
      this.lanSearch?.updateLocal(this.localLanNode());
      this.emit('change');
    });
    this.network.on('problem', (e) => this.problem(String(e)));
    this.network.on('authenticated', (id: string) => this.presence.begin(id));
    this.network.on('connected', (id: string) => {
      if (this.network.states().find((state) => state.id === id)?.directorySupported)
        void this.network.directory(id, this.presence.snapshot()).catch(() => {});
      void this.flush(id);
      void this.drainIncoming();
    });
    this.network.on('attachmentLimit', (id: string) => void this.flush(id));
    this.network.on('disconnected', () => {
      this.emit('change');
      this.mcp.notify({ source: 'application', type: 'directory_changed' });
    });
    try {
      await this.network.start();
      await this.mcp.start(this.settings.value.mcpPort);
      this.settings.value.peerPort = this.network.port;
      this.settings.value.mcpPort = this.mcp.port;
      await this.settings.save();
      this.running = true;
      this.refreshPresence();
      await this.adapters.configure(this.settings.value.adapters);
      await this.publishIntegration();
      this.acceptingIntegrations = true;
      this.opencodeV2.start();
      void this.drainIncoming();
      this.drainAdapters();
      this.drainFileCleanup();
      this.scheduleSourceCleanup();
      this.startLanDiscovery();
      this.emit('change');
    } catch (e) {
      this.running = false;
      this.acceptingIntegrations = false;
      if (this.lanSearch) await this.stopLanDiscovery();
      await this.adapters.close();
      await this.network.close();
      await this.mcp.close();
      throw e;
    }
  }
  private localLanNode(): LocalLanNode {
    const endpoints = this.network?.endpoints ?? [];
    const policy = this.network?.networkStatus();
    return {
      nodeId: this.settings.value.nodeId,
      label: this.settings.value.nodeLabel,
      listener: endpoints[0] ?? null,
      listeners: endpoints,
      interfaces: policy?.interfaces
        .filter((entry) => !entry.excluded)
        .flatMap((entry) =>
          entry.addresses
            .filter(
              (address) => !address.internal && policy.listenAddresses.includes(address.address),
            )
            .map(({ address, netmask }) => ({ address, netmask })),
        ),
    };
  }

  private startLanDiscovery(): void {
    const options = this.integrationOptions.lanDiscovery;
    if (!options) return;
    const search = new LanSearch({
      ...options,
      local: this.localLanNode(),
      pairedNodeIds: () => this.settings.value.peers.map((peer) => peer.id),
      observed: (node) => {
        if (this.lanSearch === search && this.running) this.network.observeEndpoint(node);
        options.observed?.(node);
      },
      changed: () => {
        if (this.lanSearch === search) this.emit('change');
      },
    });
    this.lanSearch = search;
    this.lanDiscoveryStarting = search.open();
  }
  private async stopLanDiscovery(): Promise<void> {
    this.lanSearchRequest++;
    const search = this.lanSearch;
    const starting = this.lanDiscoveryStarting;
    search?.close();
    await starting;
    if (this.lanSearch === search && this.lanDiscoveryStarting === starting)
      this.lanDiscoveryStarting = undefined;
  }
  private async startLanSearch(): Promise<boolean> {
    const request = ++this.lanSearchRequest;
    const search = this.lanSearch;
    const current = () =>
      !!search &&
      this.running &&
      !this.closing &&
      this.lanSearch === search &&
      this.lanSearchRequest === request;
    if (!current() || !search) return false;
    await this.lanDiscoveryStarting;
    if (!current()) return false;
    if (search.startSearch()) return true;
    const starting = search.open();
    this.lanDiscoveryStarting = starting;
    try {
      await starting;
    } finally {
      if (this.lanSearch === search && this.lanDiscoveryStarting === starting)
        this.lanDiscoveryStarting = undefined;
    }
    return current() && search.startSearch();
  }
  private problem(message: string): void {
    this.errors = [...this.errors.slice(-19), message];
    this.emit('change');
  }
  snapshot(options: { lanDiscovery?: boolean } = {}): Snapshot {
    const endpoints = this.network?.endpoints ?? [];
    const preferred =
      endpoints.find(
        (entry) =>
          entry.address === this.settings.value.listenHost && entry.address !== '127.0.0.1',
      ) ??
      endpoints.find((entry) => !entry.address.startsWith('127.')) ??
      endpoints[0];
    const peerUrls = endpoints.map(({ address, port }) => `wss://${address}:${port}/peer`);
    return {
      running: this.running,
      ...(options.lanDiscovery ? { openCodeV2Runtime: this.opencodeV2.runtime() } : {}),
      nodeId: this.settings.value.nodeId,
      nodeLabel: this.settings.value.nodeLabel,
      mcpUrl: `http://127.0.0.1:${this.settings.value.mcpPort}/mcp`,
      peerUrl: preferred ? `wss://${preferred.address}:${preferred.port}/peer` : '',
      listenHost: preferred?.address ?? '',
      peerUrls,
      ...(options.lanDiscovery ? { networkInterfaces: this.network?.networkStatus() } : {}),
      localAddresses: localAddresses(),
      ...(options.lanDiscovery && this.lanSearch
        ? {
            lanDiscovery: this.lanSearch.discoverySnapshot(),
            lanSearch: this.lanSearch.snapshot(),
          }
        : {}),
      ...(options.lanDiscovery && this.network?.lastPeerDisconnection
        ? { peerDisconnection: this.network.lastPeerDisconnection }
        : {}),
      peers: this.settings.value.peers.map((p) => ({
        ...(options.lanDiscovery ? { removalToken: peerRemovalToken(p) } : {}),
        id: p.id,
        label: p.label,
        address: p.address,
        activeAddress:
          this.network?.states().find((state) => state.id === p.id)?.activeAddress ?? null,
        connected: this.running && !!this.network.states().find((s) => s.id === p.id)?.connected,
        error: this.network?.states().find((s) => s.id === p.id)?.error ?? null,
      })),
      agents: this.store.list().map((agent) => {
        const kind = this.settings.value.adapters.find(
          (a) => a.id === agent.binding?.adapterId,
        )?.kind;
        if (!agent.binding || (kind !== 'aionui' && kind !== 'claude-code')) return agent;
        return {
          ...agent,
          binding: { ...agent.binding, chatId: '[private]', connectionId: '[private]' },
        };
      }),
      directories: this.agentDirectories(),
      adapters: this.adapters.states(),
      exportRoots: this.settings.value.exportRoots,
      attachmentLimitMiB: this.settings.attachmentLimitMiB,
      errors: [...this.errors],
    };
  }
  connect(args: Partial<ConnectInput> & { nickname: string; client: string }): ConnectResult {
    const input = z
      .object({
        nickname: nicknameSchema,
        client: z.string().min(1).max(120),
        chatId: z.string().min(1).max(200).optional(),
        adapterId: z.uuid().optional(),
        connectionId: z.uuid().optional(),
        transferId: z.uuid().optional(),
        confirmTransfer: z.boolean().optional(),
        resetHistory: z.boolean().optional(),
      })
      .strict()
      .parse(args);
    const adapterId =
      input.adapterId ?? this.settings.value.adapters.find((a) => a.kind === 'manual')!.id;
    const profile = this.settings.value.adapters.find((a) => a.id === adapterId);
    if (
      (['opencode-http', 'opencode-v2', 'cursor-hook', 'aionui', 'claude-code'].includes(
        profile?.kind ?? '',
      ) &&
        input.chatId !== profile?.sessionId) ||
      (profile?.kind === 'codex-desktop' && input.chatId !== profile.threadId)
    )
      throw new Error(
        'The adapter chatId must match its exact session. Use a separate integration for another chat.',
      );
    if (input.resetHistory) {
      const previous = this.store.bindingForNickname(input.nickname);
      const prior = this.settings.value.adapters.find(
        (adapter) => adapter.id === previous?.adapterId,
      );
      if (
        prior &&
        profile &&
        prior.kind === profile.kind &&
        ((profile.kind === 'codex-desktop' && prior.threadId === profile.threadId) ||
          (profile.kind === 'opencode-http' &&
            prior.workspace === profile.workspace &&
            prior.sessionId === profile.sessionId) ||
          (profile.kind === 'opencode-v2' &&
            prior.setupTargetId === profile.setupTargetId &&
            prior.instanceId === profile.instanceId &&
            prior.sessionId === profile.sessionId) ||
          (profile.kind === 'cursor-hook' && prior.sessionId === profile.sessionId) ||
          (profile.kind === 'aionui' &&
            prior.aionConnectionId === profile.aionConnectionId &&
            prior.sessionId === profile.sessionId) ||
          (profile.kind === 'claude-code' && prior.sessionId === profile.sessionId))
      )
        throw new Error('A fresh start requires another exact chat');
    }
    this.adapters.get(adapterId);
    const result = this.store.connect({
      ...input,
      chatId: input.chatId ?? input.connectionId ?? randomUUID(),
      adapterId,
    });
    if (result.status === 'connected') {
      for (const [threadId, challenge] of this.codexRecovery)
        if (
          (nicknameKey(challenge.target.nickname) === nicknameKey(result.nickname) ||
            (profile?.kind === 'codex-desktop' && threadId === result.binding.chatId)) &&
          !(
            challenge.state === 'used' &&
            nicknameKey(challenge.target.nickname) === nicknameKey(result.nickname) &&
            result.binding.client === 'Codex' &&
            threadId === result.binding.chatId
          )
        )
          this.codexRecovery.delete(threadId);
      this.nativeIncoming.observe();
      this.mcp.notify({
        source: 'application',
        type: 'binding_changed',
        nickname: result.nickname,
      });
      this.drainAdapters();
      if (result.historyCleared) this.drainFileCleanup();
    }
    this.emit('change');
    this.refreshPresence();
    const warnings = this.nicknameWarnings(input.nickname);
    return warnings.length ? { ...result, warnings } : result;
  }
  clearAgents(
    args: AgentClearInput,
    requester: { channel: 'interface' | 'mcp'; session: string; connectionId?: string },
  ): AgentClearResponse {
    const input = z
      .object({
        scope: z.enum(['agent', 'all']),
        nickname: nicknameSchema.optional(),
        operationId: z.uuid().optional(),
        confirm: z.boolean().default(false),
      })
      .strict()
      .parse(args);
    const result = this.store.clearAgents(input, requester);
    if (result.status === 'cleared') {
      this.nativeIncoming.observe();
      this.refreshPresence();
      this.mcp.notify({ source: 'application', type: 'agents_cleared', scope: result.scope });
      this.emit('change');
      this.drainAdapters();
      this.drainFileCleanup();
    }
    return result;
  }
  touchClientSession(session: string, connectionId?: string): void {
    if (connectionId) this.store.assertOwner(connectionId);
    this.presence.touch(session, connectionId);
  }
  clientSessionVersion(session: string): number {
    return this.presence.version(session);
  }
  uncertainClientSession(session: string, version: number): boolean {
    return this.presence.uncertain(session, version);
  }
  closeClientSession(session: string): void {
    this.presence.close(session);
  }
  disconnect(connectionId: string): { disconnected: true } {
    const { binding } = this.store.assertOwner(connectionId);
    this.store.disconnect(connectionId);
    if (binding.client === 'Codex') this.codexRecovery.delete(binding.chatId);
    this.nativeIncoming.observe();
    for (const [key, snapshot] of this.claudeDispatchSnapshots)
      if (snapshot.connectionId === connectionId) this.claudeDispatchSnapshots.delete(key);
    this.refreshPresence();
    this.emit('change');
    return { disconnected: true };
  }
  private refreshPresence(): void {
    if (!this.store || !this.network) return;
    const adapters = new Map(this.adapters.states().map((state) => [state.id, state]));
    const changed = this.presence.update(
      this.store.boundMailboxes().map((agent) => {
        const adapter = adapters.get(agent.binding.adapterId);
        const application = agentApplicationSchema.safeParse(adapter?.kind).data;
        const cursor = adapter?.kind === 'cursor-hook';
        const adapterInstance = cursor ? this.adapters.get(agent.binding.adapterId) : undefined;
        const cursorActive =
          adapterInstance instanceof CursorHookAdapter && adapterInstance.hasActiveWait();
        const online =
          this.running &&
          (this.presence.isOnline(agent.binding.connectionId) || cursorActive === true);
        const automatic =
          adapter?.state === 'ready' &&
          adapter.capabilities.wakeIdle &&
          (!cursor || cursorActive === true);
        return {
          nickname: agent.nickname,
          ...(application ? { application } : {}),
          availability: online ? ('online' as const) : ('unknown' as const),
          delivery:
            adapter?.kind === 'claude-code' || !online
              ? ('unknown' as const)
              : automatic
                ? ('automatic' as const)
                : ('mcp' as const),
        };
      }),
    );
    if (!changed) return;
    if (this.running && !this.directoryPublish) {
      this.directoryPublish = setTimeout(() => {
        this.directoryPublish = undefined;
        for (const peer of this.network.states())
          if (this.running && peer.connected && peer.directorySupported)
            void this.network.directory(peer.id, this.presence.snapshot()).catch(() => {});
      }, 25);
      this.directoryPublish.unref();
    }
    this.emit('change');
    this.mcp?.notify({ source: 'application', type: 'directory_changed' });
  }
  agentDirectories(): AgentDirectory[] {
    const local = this.presence.snapshot();
    return [
      {
        nodeId: this.settings.value.nodeId,
        nodeLabel: this.settings.value.nodeLabel,
        local: true,
        state: this.running ? 'ready' : 'offline',
        epoch: local.epoch,
        revision: local.revision,
        updatedAt: null,
        total: local.total,
        truncated: local.total > local.agents.length,
        agents: this.running ? local.agents : [],
      },
      ...this.settings.value.peers.map((peer) => {
        const state = this.network?.states().find((value) => value.id === peer.id);
        return this.presence.remoteDirectory(
          peer.id,
          peer.label,
          this.running && !!state?.connected,
          !!state?.directorySupported,
        );
      }),
    ];
  }
  nicknameWarnings(nickname: string): NicknameConflict[] {
    const key = nicknameKey(nickname);
    return this.agentDirectories()
      .filter((directory) => !directory.local && directory.state === 'ready')
      .flatMap((directory) =>
        directory.agents
          .filter((agent) => nicknameKey(agent.nickname) === key)
          .map((agent) => ({
            code: 'nickname_on_remote_node' as const,
            nodeId: directory.nodeId,
            nodeLabel: directory.nodeLabel,
            nickname: agent.nickname,
            availability: agent.availability,
          })),
      );
  }
  listAgents(
    args: {
      nodeId?: string;
      nickname?: string;
      includeUnavailable?: boolean;
      cursor?: string;
      limit?: number;
    } = {},
  ): unknown {
    const directories = this.agentDirectories().filter(
      (directory) => !args.nodeId || directory.nodeId === args.nodeId.toLowerCase(),
    );
    if (args.nodeId && !directories.length) throw new Error('The node is not configured');
    const snapshotId = createHash('sha256')
      .update(
        JSON.stringify({
          directories,
          nodeId: args.nodeId,
          nickname: args.nickname,
          includeUnavailable: !!args.includeUnavailable,
        }),
      )
      .digest('hex');
    let offset = 0;
    if (args.cursor) {
      let decoded: unknown;
      try {
        decoded = JSON.parse(Buffer.from(args.cursor, 'base64url').toString());
      } catch {
        throw new Error('The directory cursor is invalid');
      }
      const parsed = z
        .object({ snapshotId: z.string(), offset: z.number().int().nonnegative() })
        .strict()
        .safeParse(decoded);
      if (!parsed.success) throw new Error('The directory cursor is invalid');
      const cursor = parsed.data;
      if (cursor.snapshotId !== snapshotId)
        throw new Error('The directory changed; restart pagination without a cursor');
      offset = cursor.offset;
    }
    const agents = directories
      .filter((directory) => directory.state === 'ready')
      .flatMap((directory) =>
        directory.agents
          .filter(
            (agent) =>
              (args.includeUnavailable || agent.availability === 'online') &&
              (!args.nickname || nicknameKey(agent.nickname) === nicknameKey(args.nickname)),
          )
          .map((agent) => ({
            ...agent,
            nodeId: directory.nodeId,
            nodeLabel: directory.nodeLabel,
            local: directory.local,
          })),
      );
    const limit = args.limit ?? 100,
      hasMore = offset + limit < agents.length;
    return {
      snapshotId,
      complete: directories.every(
        (directory) => directory.state === 'ready' && !directory.truncated,
      ),
      nodes: directories.map(({ agents: _agents, ...node }) => node),
      agents: agents.slice(offset, offset + limit),
      hasMore,
      nextCursor: hasMore
        ? Buffer.from(JSON.stringify({ snapshotId, offset: offset + limit })).toString('base64url')
        : null,
    };
  }
  async installAdapter(raw: AdapterProfile): Promise<void> {
    if (!this.running) throw new Error('Node stopped');
    const profile = adapterSchema.parse(raw),
      index = this.settings.value.adapters.findIndex((a) => a.id === profile.id);
    if (index >= 0) this.settings.value.adapters[index] = profile;
    else this.settings.value.adapters.push(profile);
    await this.settings.save();
    await this.adapters.add(profile);
    this.nativeIncoming.observe();
    this.emit('change');
    this.drainAdapters();
  }
  private assertOwnBindingRecovery(
    input: Pick<AutomaticConnectInput, 'nickname' | 'connectionId'>,
    chat: { client: string; chatId: string; adapterId?: string },
    expected?: Binding,
  ): Binding {
    const current = this.store.bindingForNickname(input.nickname);
    if (
      !current ||
      current.client !== chat.client ||
      current.chatId !== chat.chatId ||
      (chat.adapterId !== undefined && current.adapterId !== chat.adapterId) ||
      (input.connectionId !== undefined && current.connectionId !== input.connectionId) ||
      (expected &&
        (current.connectionId !== expected.connectionId ||
          current.generation !== expected.generation ||
          current.adapterId !== expected.adapterId))
    )
      throw new OwnBindingRecoveryUnavailable();
    return current;
  }

  async connectAutomatic(
    args: AutomaticConnectInput & { contextToken: string },
    host: McpHost,
  ): Promise<ConnectedResult>;
  async connectAutomatic(
    args: AutomaticConnectInput,
    host: McpHost,
  ): Promise<AutomaticConnectResult>;
  async connectAutomatic(
    args: AutomaticConnectInput,
    host: McpHost,
  ): Promise<AutomaticConnectResult> {
    const { contextToken, codexRecoveryToken, recoverOnly, ...input } = args;
    if (recoverOnly && (input.transferId || input.confirmTransfer || input.resetHistory))
      throw new OwnBindingRecoveryUnavailable();
    const recoveryToken =
      codexRecoveryToken ?? (/codex/i.test(host.client) ? contextToken : undefined);
    if (recoveryToken) {
      const threadId = codexThreadId(host);
      if (
        !threadId ||
        (codexRecoveryToken && contextToken) ||
        input.connectionId ||
        input.transferId ||
        input.confirmTransfer ||
        input.resetHistory
      )
        throw new Error('The Codex confirmation must be submitted from its exact chat');
      return this.confirmCodexRecovery(input.nickname, threadId, recoveryToken, recoverOnly);
    }
    let context: ClientContext | undefined;
    if (contextToken) {
      context = this.contexts.consume(contextToken);
      if (context.client === 'AionUi') {
        if (host.client !== 'AionUi')
          throw new Error('The AionUi context belongs to another client.');
        const profile = this.settings.value.adapters.find((a) => a.id === context!.adapterId);
        if (!profile?.aionConnectionId) throw new Error('The AionUi connection is unavailable.');
        await this.aionui.verify(profile.aionConnectionId);
        if (this.adapters.get(profile.id).status().state !== 'ready')
          throw new Error('The AionUi realtime connection is unavailable.');
      } else if (context.client === 'Cursor') {
        if (host.client !== 'Cursor')
          throw new Error('The Cursor context belongs to another client.');
      } else if (context.client === 'Claude Code') {
        const proof = this.claudeContextLeases.get(contextToken);
        this.claudeContextLeases.delete(contextToken);
        if (host.client !== 'Claude Code')
          throw new Error('The Claude Code context belongs to another client.');
        if (!proof || proof.expires < Date.now())
          throw new Error('The Claude Code context expired. Reconnect from this chat.');
        await this.claude.validateCurrent(proof.lease);
        if (this.adapters.get(context.adapterId).status().state === 'error')
          throw new Error('This Claude Code chat is not connected through the NCF plugin.');
      }
    } else if (host.client === 'Claude Code') {
      throw new Error(
        'The NCF Claude Code plugin did not confirm this chat. Restart Claude Code after setup.',
      );
    } else if (/codex/i.test(host.client)) {
      const threadId = codexThreadId(host);
      if (!threadId)
        throw new Error(
          'Codex did not provide the current chat context. Automatic binding is not supported by this client version.',
        );
      const chat = { client: 'Codex', chatId: threadId };
      const recoveryBinding = recoverOnly ? this.assertOwnBindingRecovery(input, chat) : undefined;
      const binding = recoveryBinding ?? this.store.bindingForNickname(input.nickname);
      const profile =
        binding && this.settings.value.adapters.find((a) => a.id === binding.adapterId);
      const pending = this.codexRecovery.get(threadId);
      const epoch = this.deliveryIncarnation;
      const assertCurrentRecovery =
        recoveryBinding &&
        (() => {
          if (!this.integrationsReady || this.deliveryIncarnation !== epoch)
            throw new OwnBindingRecoveryUnavailable();
          this.assertOwnBindingRecovery(input, chat, recoveryBinding);
        });
      // Recovering an already active proof must not issue a second one.
      if (recoveryBinding && pending && pending.state !== 'retired') {
        if (
          pending.target.binding?.connectionId !== recoveryBinding.connectionId ||
          pending.target.binding.generation !== recoveryBinding.generation ||
          pending.target.binding.adapterId !== recoveryBinding.adapterId
        )
          throw new OwnBindingRecoveryUnavailable();
        if (pending.expires <= Date.now()) {
          this.codexRecovery.delete(threadId);
          return this.codexRecoveryStatus('codex_recovery_expired');
        }
        if (pending.state === 'used') {
          if (!this.integrationsReady || pending.target.epoch !== this.deliveryIncarnation)
            throw new OwnBindingRecoveryUnavailable();
          return {
            ...this.codexRecoveryStatus('codex_recovery_uncertain', pending.expires),
            phase: 'redeeming',
            description:
              'Confirmation is already being completed in this chat. Wait for that result. Do not send the token again, restart the attempt, or poll.',
          };
        }
        this.assertCodexRecoveryTarget(pending.target);
        return this.codexRecoveryOffered(pending);
      }
      const checkpoint = profile && this.codexReconnect.get(profile);
      const resume =
        checkpoint &&
        (!pending || pending.state === 'used') &&
        binding &&
        input.connectionId === checkpoint.connectionId &&
        binding.connectionId === input.connectionId &&
        binding.generation === checkpoint.generation &&
        binding.chatId === threadId &&
        checkpoint.expires > Date.now() &&
        !input.transferId &&
        !input.confirmTransfer &&
        !input.resetHistory;
      if (!resume) {
        try {
          const result = await this.connectCodex(
            {
              ...input,
              client: 'Codex',
              ...(recoveryBinding && {
                adapterId: recoveryBinding.adapterId,
                connectionId: recoveryBinding.connectionId,
              }),
            },
            { threadId },
            assertCurrentRecovery,
          );
          if (
            result.status === 'connected' &&
            pending &&
            this.codexRecovery.get(threadId) === pending
          )
            this.codexRecovery.delete(threadId);
          return {
            ...result,
            delivery: {
              automatic: true,
              description:
                'Messages with their sender, body and attachment links are delivered automatically to this chat. Automatic delivery is experimental.',
            },
          };
        } catch (error) {
          if (
            !(error instanceof CodexDesktopUnavailable) ||
            !['darwin', 'win32', 'linux'].includes(process.platform)
          )
            throw error;
          if (input.transferId || input.confirmTransfer || input.resetHistory) {
            if (!input.connectionId || !input.transferId || !input.confirmTransfer) throw error;
            return this.confirmCodexQueueTransfer(
              input,
              threadId,
              input.connectionId,
              input.transferId,
            );
          }
        }
      }
      if (!input.connectionId) {
        if (pending && this.codexRecovery.get(threadId) !== pending)
          throw new Error('The Codex confirmation is no longer current');
        assertCurrentRecovery?.();
        return this.requestCodexRecovery(input.nickname, threadId);
      }
      // A saved credential can recover only its current owner and exact chat.
      const owner = this.store.assertOwner(input.connectionId);
      if (
        owner.key !== this.store.keyForNickname(input.nickname) ||
        binding?.connectionId !== input.connectionId ||
        binding.client !== 'Codex' ||
        binding.chatId !== threadId ||
        profile?.kind !== 'codex-desktop' ||
        profile.threadId !== threadId
      )
        throw new CodexDesktopUnavailable();
      try {
        if (!(await this.codexQueueCanRecover(profile)))
          throw new CodexConnectFailure('desktop_owner');
        const result = await this.reconnectCodexQueue(input.nickname, input.connectionId, profile);
        this.codexReconnect.delete(profile);
        return result;
      } catch (error) {
        if (error instanceof CodexConnectFailure) {
          const current = this.store.bindingForNickname(input.nickname);
          if (
            !this.integrationsReady ||
            current?.connectionId !== binding.connectionId ||
            current.generation !== binding.generation ||
            current.adapterId !== binding.adapterId ||
            current.chatId !== threadId
          )
            throw new Error('The saved Codex connection changed');
          error.savedMailbox = true;
          // Resume the verified binding's recovery route within a bounded window.
          // Repeated failures never extend it or skip native identity checks.
          const currentProfile = this.settings.value.adapters.find(
            (a) => a.id === current.adapterId,
          );
          if (currentProfile?.threadId === threadId && error.stage !== 'desktop_owner') {
            this.codexReconnect.set(currentProfile, {
              connectionId: binding.connectionId,
              generation: binding.generation,
              expires: resume ? checkpoint.expires : Date.now() + codexRecoveryLifetime,
            });
          }
        }
        throw error;
      }
    } else if (/aionui/i.test(host.client))
      throw new Error('Connect AionUi using its bundled MCP bridge from Applications.');
    else if (/opencode/i.test(host.client))
      throw new Error(
        'For automatic OpenCode binding, add the bundled plugin using the MCP setup instructions. No session configuration is required.',
      );
    else if (/cursor/i.test(host.client))
      throw new Error(
        'For automatic Cursor binding, apply the Cursor setup in NCF Agent Interconnect and restart Cursor.',
      );
    if (recoverOnly) {
      if (!context) throw new OwnBindingRecoveryUnavailable();
      input.connectionId = this.assertOwnBindingRecovery(input, context).connectionId;
    }
    if (!context && input.connectionId) {
      if (input.transferId)
        context = this.store.transferContext(input.connectionId, input.transferId, input.nickname);
      else {
        const owner = this.store.assertOwner(input.connectionId);
        if (owner.key !== this.store.keyForNickname(input.nickname))
          throw new Error('The connection belongs to another agent');
        context = {
          client: owner.binding.client,
          chatId: owner.binding.chatId,
          adapterId: owner.binding.adapterId,
        };
      }
      if (context.client !== host.client)
        throw new Error('This connection was created by another client');
    }
    context ??= {
      client: host.client.slice(0, 120),
      chatId: randomUUID(),
      adapterId: this.settings.value.adapters.find((a) => a.kind === 'manual')!.id,
    };
    if (contextToken && !input.connectionId) {
      const existing = this.store.bindingForNickname(input.nickname);
      if (
        existing &&
        existing.chatId === context.chatId &&
        existing.adapterId === context.adapterId &&
        existing.client === context.client
      )
        input.connectionId = existing.connectionId;
    }
    const result = this.connect({ ...input, ...context });
    // A Claude wake offer does not establish an automatic-delivery admission.
    if (context.client === 'Claude Code') return result;
    const adapter = this.adapters.get(context.adapterId),
      adapterStatus = adapter.status(),
      cursor =
        this.settings.value.adapters.find((profile) => profile.id === context.adapterId)?.kind ===
        'cursor-hook',
      automatic = cursor
        ? adapterStatus.state === 'ready' && adapterStatus.capabilities.wakeIdle
        : adapterStatus.capabilities.wakeIdle;
    return {
      ...result,
      delivery: {
        automatic,
        description: automatic
          ? 'Incoming messages are delivered to this chat automatically'
          : cursor
            ? 'This exact Cursor chat is saved. Automatic delivery becomes ready when the current Cursor response finishes.'
            : 'This client uses standard MCP. Automatic wake-up is not supported; history is available in the app and through MCP.',
      },
    };
  }
  renameFromChat(
    input: { connectionId: string; nickname: string; contextToken?: string },
    host: McpHost,
    authority: {
      codexSessionBound: boolean;
      claudePermit?: string;
      openCodeV2Identity?: OpenCodeV2Identity;
    },
  ): { status: ReturnType<AgentStore['rename']>; nickname: string } {
    if (!this.integrationsReady) throw new Error('The node is not ready to accept requests');
    const { contextToken, ...rename } = input;
    const owner = this.store.assertOwner(rename.connectionId);
    const { binding } = owner;
    const profile = this.settings.value.adapters.find((a) => a.id === binding.adapterId);
    const identity = authority.openCodeV2Identity;
    let authorized = false;
    if (identity) {
      identity.assertCurrent();
      authorized =
        !contextToken &&
        profile?.kind === 'opencode-v2' &&
        !profile.released &&
        profile.setupTargetId === identity.scope.targetId &&
        profile.instanceId === identity.scope.bootId &&
        profile.sessionId === identity.sessionID &&
        binding.chatId === identity.sessionID;
    } else if (authority.claudePermit) {
      const scope = this.claude.callScope(authority.claudePermit);
      authorized =
        !contextToken &&
        scope.tool === 'agent_rename' &&
        profile?.kind === 'claude-code' &&
        profile.sessionId === scope.lease.session &&
        binding.chatId === scope.lease.session;
    } else if (profile?.kind === 'codex-desktop') {
      const exactChat =
        !contextToken &&
        profile.threadId === binding.chatId &&
        codexThreadId(host) === binding.chatId;
      if (exactChat && !authority.codexSessionBound)
        throw new CodexRenameReconnectRequired(
          'The current chat could not be verified for renaming this agent',
        );
      authorized = exactChat && authority.codexSessionBound;
    } else if (contextToken) {
      const context = this.contexts.consume(contextToken, rename);
      const compatible =
        (profile?.kind === 'cursor-hook' &&
          host.client === 'Cursor' &&
          profile.sessionId === binding.chatId) ||
        (profile?.kind === 'opencode-http' &&
          !profile.released &&
          profile.sessionId === binding.chatId) ||
        (profile?.kind === 'aionui' &&
          host.client === 'AionUi' &&
          profile.sessionId === binding.chatId &&
          !!profile.aionConnectionId);
      authorized =
        compatible &&
        binding.client === context.client &&
        binding.chatId === context.chatId &&
        binding.adapterId === context.adapterId;
      if (authorized && profile?.kind === 'aionui') this.aionui.access(profile.aionConnectionId!);
    }
    if (!authorized)
      throw new Error('The current chat could not be verified for renaming this agent');
    const { incarnation } = this.store.sourceStampByKey(owner.key);
    if (!incarnation) throw new Error('The agent is no longer connected');
    const status = this.renameAgent({
      key: owner.key,
      incarnation,
      currentNickname: owner.nickname,
      nickname: rename.nickname,
    });
    return { status, nickname: status === 'renamed' ? rename.nickname : owner.nickname };
  }

  private renameAgent(
    input: Parameters<AgentStore['rename']>[0],
  ): ReturnType<AgentStore['rename']> {
    const status = this.store.rename(input);
    if (status === 'renamed') {
      this.refreshPresence();
      this.emit('change');
    }
    return status;
  }

  async connectOpenCodeV2(
    args: {
      nickname: string;
      contextToken?: string;
      recoverOnly?: boolean;
      connectionId?: string;
      transferId?: string;
      confirmTransfer?: boolean;
      resetHistory?: boolean;
    },
    identity: OpenCodeV2Identity,
  ): Promise<ConnectResult> {
    identity.assertCurrent();
    const { contextToken: _ignored, recoverOnly, ...input } = args;
    if (recoverOnly && (input.transferId || input.confirmTransfer || input.resetHistory))
      throw new OwnBindingRecoveryUnavailable();
    let profile = this.settings.value.adapters.find(
      (profile) =>
        profile.kind === 'opencode-v2' &&
        !profile.released &&
        profile.setupTargetId === identity.scope.targetId &&
        profile.instanceId === identity.scope.bootId &&
        profile.sessionId === identity.sessionID,
    );
    if (recoverOnly) {
      if (!profile) throw new OwnBindingRecoveryUnavailable();
      input.connectionId = this.assertOwnBindingRecovery(input, {
        client: 'OpenCode v2',
        chatId: identity.sessionID,
        adapterId: profile.id,
      }).connectionId;
    }
    if (!profile) {
      profile = {
        id: randomUUID(),
        label: 'OpenCode v2',
        kind: 'opencode-v2',
        setupTargetId: identity.scope.targetId,
        instanceId: identity.scope.bootId,
        ...(identity.bridge.registration.instanceCredential &&
          identity.sessionFingerprint && {
            openCodeV2ChatFingerprint: identity.sessionFingerprint,
          }),
        workspace: identity.bridge.registration.workspace,
        sessionId: identity.sessionID,
      };
      await this.installAdapter(profile);
      identity.assertCurrent();
    } else {
      await this.rememberOpenCodeV2Chat(profile, identity);
      identity.assertCurrent();
    }
    const previous = this.store.bindingForNickname(input.nickname);
    if (
      !input.connectionId &&
      previous?.adapterId === profile.id &&
      previous.chatId === identity.sessionID
    )
      input.connectionId = previous.connectionId;
    const result = this.connect({
      ...input,
      client: 'OpenCode v2',
      chatId: identity.sessionID,
      adapterId: profile.id,
    });
    if (result.status === 'connected') {
      const agent = this.store.assertOwner(result.binding.connectionId),
        adapter = this.adapters.get(profile.id);
      if (!(adapter instanceof OpenCodeV2Adapter)) throw new Error('V2_ADAPTER_UNAVAILABLE');
      await adapter.bind(identity, {
        agentKey: agent.key,
        incarnation: this.store.sourceStampByKey(agent.key).incarnation!,
        connectionId: agent.binding.connectionId,
        generation: agent.binding.generation,
        adapterId: agent.binding.adapterId,
        chatId: agent.binding.chatId,
      });
      identity.assertCurrent();
    }
    return result;
  }
  /** Verifies a Claude Code helper call before the helper forwards it to MCP. */
  /** The installed mod consumes a wake claim immediately before it submits the notice. */
  async claudeWakeClaim(raw: unknown): Promise<{ consumed: boolean; reason?: string }> {
    const input = z
      .object({ sessionId: z.uuid(), claim: z.string().regex(/^[0-9a-f]{64}$/) })
      .strict()
      .parse(raw);
    const result = await this.wakeClaims.consume(input.sessionId.toLowerCase(), input.claim);
    traceClaude(path.join(this.directory, 'Integrations', 'node.json'), 'wake.claim', {
      session: input.sessionId,
      outcome: result.ok ? 'consumed' : 'rejected',
    });
    return { consumed: result.ok, ...(result.reason ? { reason: result.reason } : {}) };
  }
  /** The installed mod reports that Claude Code dropped its submitted notice. */
  claudeWakeDropped(raw: unknown): { recorded: boolean } {
    const input = z
      .object({ sessionId: z.uuid(), claim: z.string().regex(/^[0-9a-f]{64}$/) })
      .strict()
      .parse(raw);
    const session = input.sessionId.toLowerCase();
    const recorded = this.wakeClaims.dropped(session, input.claim);
    if (recorded) this.claude.wakeDropped(session);
    return { recorded };
  }
  /** The installed gate starts the claim of the exact notice right before its turn. */
  async claudeWakeStart(raw: unknown): Promise<{ started: boolean; reason?: string }> {
    const input = z
      .object({ sessionId: z.uuid(), notice: z.string().regex(/^[0-9a-f]{64}$/) })
      .strict()
      .parse(raw);
    const session = input.sessionId.toLowerCase();
    const result = await this.wakeClaims.start(session, input.notice);
    traceClaude(path.join(this.directory, 'Integrations', 'node.json'), 'wake.gate', {
      session,
      outcome: result.ok ? 'started' : 'rejected',
    });
    return { started: result.ok, ...(result.reason ? { reason: result.reason } : {}) };
  }
  async claudeCall(raw: unknown): Promise<{ contextToken?: string; callToken: string }> {
    if (!this.integrationsReady) throw new Error('The node is not ready to accept connections');
    const input = helperCallSchema.parse(raw);
    const { session, lease } = await this.claude.correlate(input);
    // agent_connect names the occupied binding when the owner approves a transfer;
    // its authority is the transfer issued to this chat, checked by the store.
    if (input.connectionId && input.tool !== 'agent_connect') {
      const agent = this.store
        .list()
        .find((value) => value.binding?.connectionId === input.connectionId);
      const profile = this.settings.value.adapters.find(
        (value) => value.id === agent?.binding?.adapterId,
      );
      if (profile?.kind !== 'claude-code')
        throw new Error('This connection belongs to another Claude Code chat.');
      if (profile?.kind === 'claude-code') {
        if (profile.sessionId !== session)
          throw new Error('This connection belongs to another Claude Code chat.');
      }
    }
    if (input.tool !== 'agent_connect')
      return { callToken: this.claude.issueCall(lease, input.tool, input.inputHash) };
    const work = this.adapterSetup.then(async () => {
      if (!this.integrationsReady) throw new Error('The node is not ready to accept connections');
      await this.claude.validateCurrent(lease);
      let profile = this.settings.value.adapters.find(
        (value) => value.kind === 'claude-code' && value.sessionId === session,
      );
      if (!profile) {
        profile = {
          id: randomUUID(),
          label: 'Claude Code',
          kind: 'claude-code',
          sessionId: session,
        };
        await this.installAdapter(profile);
      }
      await this.claude.validateCurrent(lease);
      if (!this.integrationsReady) throw new Error('The node is not ready to accept connections');
      const contextToken = this.contexts.issue({
        client: 'Claude Code',
        chatId: session,
        adapterId: profile.id,
      });
      const now = Date.now();
      for (const [key, value] of this.claudeContextLeases)
        if (value.expires < now) this.claudeContextLeases.delete(key);
      if (this.claudeContextLeases.size >= 512)
        this.claudeContextLeases.delete(this.claudeContextLeases.keys().next().value!);
      this.claudeContextLeases.set(contextToken, { lease, expires: now + 30000 });
      return contextToken;
    });
    this.adapterSetup = work.then(
      () => {},
      () => {},
    );
    const contextToken = await work;
    return {
      contextToken,
      callToken: this.claude.issueCall(lease, input.tool, input.inputHash, contextToken),
    };
  }
  async connectCodex(
    args: Partial<ConnectInput> & { nickname: string; client: string },
    target: { threadId: string; socket?: string },
    assertRecoveryCurrent?: () => void,
  ): Promise<ConnectResult> {
    const validated = z
      .object({ threadId: z.uuid(), socket: z.string().min(1).max(2000).optional() })
      .strict()
      .parse(target);
    if (args.chatId && args.chatId !== validated.threadId)
      throw new Error('chatId and codexTarget.threadId must refer to the same chat');
    let adapterId = '';
    const assertNoOtherOwner = () => {
      if (this.codexChatOwned(validated.threadId, this.store.keyForNickname(args.nickname)))
        throw new Error('The Codex chat already has an active binding');
    };
    const setup = this.adapterSetup.then(async () => {
      assertRecoveryCurrent?.();
      assertNoOtherOwner();
      const socket =
        validated.socket ??
        (await discoverCodex(
          validated.threadId,
          this.integrationOptions.codexSockets?.() ?? [
            ...codexEndpoints(),
            ...this.settings.value.adapters
              .filter(
                (a) =>
                  a.kind === 'codex-desktop' &&
                  a.socket &&
                  !(process.platform === 'win32' && a.codexQueue),
              )
              .map((a) => a.socket!),
          ],
        ));
      assertRecoveryCurrent?.();
      let profile = this.settings.value.adapters.find(
        (a) => a.kind === 'codex-desktop' && a.threadId === validated.threadId,
      );
      if (args.adapterId && profile?.id !== args.adapterId)
        throw new Error('A different adapter was selected; use the integration for this chat');
      if (!profile) {
        profile = {
          id: randomUUID(),
          label: 'Codex',
          kind: 'codex-desktop',
          threadId: validated.threadId,
          socket,
        };
        this.settings.value.adapters.push(profile);
        await this.settings.save();
        await this.adapters.add(profile);
      } else if (
        profile.codexQueue ||
        profile.socket !== socket ||
        this.adapters.get(profile.id).status().state !== 'ready'
      ) {
        if (assertRecoveryCurrent) {
          const { codexQueue: _queue, ...updated } = { ...profile, socket };
          await this.settings.replaceAdapter(profile, updated, assertRecoveryCurrent);
          profile = updated;
        } else {
          profile.socket = socket;
          delete profile.codexQueue;
          await this.settings.save();
        }
        await this.adapters.add(profile);
      }
      adapterId = profile.id;
      this.emit('change');
      const status = this.adapters.get(adapterId).status();
      if (status.state !== 'ready')
        throw new Error(status.error ?? 'The exact Codex chat is unavailable');
    });
    this.adapterSetup = setup.catch(() => {});
    await setup;
    assertRecoveryCurrent?.();
    assertNoOtherOwner();
    const existing = this.store.bindingForNickname(args.nickname);
    const connectionId =
      args.connectionId ??
      (existing?.chatId === validated.threadId &&
      existing.adapterId === adapterId &&
      existing.client === args.client
        ? existing.connectionId
        : undefined);
    return this.connect({ ...args, connectionId, chatId: validated.threadId, adapterId });
  }
  private async reconnectCodexQueue(
    nickname: string,
    connectionId: string,
    profile: AdapterProfile,
    requestedSocket?: string,
    challenge?: CodexRecoveryChallenge,
  ) {
    const epoch = this.deliveryIncarnation;
    const setup = this.adapterSetup.then(async () => {
      const saved = this.settings.value.adapters.find((a) => a.id === profile.id);
      if (!saved || saved.socket !== profile.socket || saved.threadId !== profile.threadId)
        throw new Error('The saved Codex profile changed');
      const assertSameBinding = (expected = saved) => {
        if (challenge)
          this.assertRedeemingCodexChallenge(
            challenge,
            expected === saved ? challenge.target.profile : expected,
          );
        if (!this.settings.value.adapters.includes(expected))
          throw new Error('The saved Codex profile changed');
        if (!this.integrationsReady || this.deliveryIncarnation !== epoch)
          throw new Error('The Codex connection lifecycle changed');
        const owner = this.store.assertOwner(connectionId);
        if (
          owner.key !== this.store.keyForNickname(nickname) ||
          owner.binding.adapterId !== saved.id ||
          owner.binding.chatId !== saved.threadId ||
          owner.binding.client !== 'Codex'
        )
          throw new Error('The connection belongs to another Codex chat');
      };
      assertSameBinding();
      // Windows legacy pipes contain no profile path. Automatic recovery must
      // resolve the same verified control socket as an explicit reconnect.
      const socket =
        requestedSocket ??
        (process.platform === 'win32' && !saved.codexQueue
          ? await this.configuredCodexQueueSocket()
          : saved.socket);
      if (
        process.platform === 'win32' &&
        !saved.codexQueue &&
        socket !== (await this.configuredCodexQueueSocket())
      )
        throw new Error('The selected Codex profile changed');
      const updated = { ...saved, socket, codexQueue: true as const };
      const migrating = !saved.codexQueue || saved.socket !== socket;
      const previous = this.adapters.get(saved.id);
      const candidate =
        migrating || !(previous instanceof CodexQueueAdapter) || previous.status().state !== 'ready'
          ? this.adapters.prepareCodexQueue(updated)
          : undefined;
      let stopped = false;
      let persisted = false;
      let activated = false;
      try {
        if (candidate) {
          await candidate.start();
          assertSameBinding();
          candidate.requireReady();
          if (
            migrating &&
            process.platform === 'win32' &&
            socket !== (await this.configuredCodexQueueSocket())
          )
            throw new Error('The selected Codex profile changed');
          assertSameBinding();
          if (this.adapters.get(saved.id) !== previous)
            throw new Error('The saved Codex adapter changed');
          stopped = true;
          await previous.stop();
          assertSameBinding();
        }
        if (migrating) {
          await this.settings.replaceAdapter(saved, updated, () => assertSameBinding());
          persisted = true;
        }
        // No await separates the final deadline/owner check, adapter activation and binding.
        assertSameBinding(migrating ? updated : saved);
        if (candidate) {
          candidate.requireReady();
          this.adapters.activateCodexQueue(previous, candidate);
          activated = true;
        }
        const result = this.connect({
          nickname,
          connectionId,
          chatId: saved.threadId,
          adapterId: saved.id,
          client: 'Codex',
        });
        return { ...result, delivery: this.codexQueueDelivery() };
      } catch (error) {
        if (persisted && this.settings.value.adapters.includes(updated))
          await this.settings.replaceAdapter(updated, saved);
        if (
          stopped &&
          this.integrationsReady &&
          this.deliveryIncarnation === epoch &&
          this.settings.value.adapters.includes(saved) &&
          this.adapters.get(saved.id) === (activated ? candidate : previous)
        )
          await this.adapters.add(saved);
        throw error;
      } finally {
        if (candidate && !activated) await candidate.stop();
      }
    });
    this.adapterSetup = setup.then(
      () => {},
      () => {},
    );
    return setup;
  }

  private codexQueueDelivery() {
    return {
      automatic: true,
      description:
        'Full messages and attachment links are queued for this exact chat. Receipt is recorded after the message is saved in the chat.',
    };
  }

  private async confirmCodexQueueTransfer(
    input: AutomaticConnectInput,
    threadId: string,
    connectionId: string,
    transferId: string,
  ): Promise<ConnectedResult> {
    const epoch = this.deliveryIncarnation;
    const setup = this.adapterSetup.then(async () => {
      const context = this.store.transferContext(connectionId, transferId, input.nickname);
      if (context.client !== 'Codex' || context.chatId !== threadId)
        throw new Error('The transfer belongs to another Codex chat');
      const profile = this.settings.value.adapters.find(
        (candidate) => candidate.id === context.adapterId,
      );
      const adapter = this.adapters.get(context.adapterId);
      if (
        profile?.kind !== 'codex-desktop' ||
        !profile.codexQueue ||
        profile.threadId !== threadId ||
        !(adapter instanceof CodexQueueAdapter)
      )
        throw new Error('The Codex transfer destination no longer has a verified queue profile');
      const socket = profile.socket;
      await adapter.start();
      const status = adapter.status();
      if (status.state !== 'ready')
        throw new Error(status.error ?? 'The exact Codex transfer destination is unavailable');
      if (
        !this.integrationsReady ||
        this.deliveryIncarnation !== epoch ||
        !this.settings.value.adapters.includes(profile) ||
        profile.socket !== socket ||
        this.adapters.get(context.adapterId) !== adapter ||
        this.codexChatOwned(threadId)
      )
        throw new Error('The Codex transfer destination changed');
      const result = this.connect({ ...input, ...context });
      return { ...result, delivery: this.codexQueueDelivery() };
    });
    this.adapterSetup = setup.then(
      () => {},
      () => {},
    );
    return setup;
  }

  private async codexQueueCanRecover(profile: AdapterProfile): Promise<boolean> {
    if (!profile.socket) return false;
    if (profile.codexQueue) return true;
    if (process.platform === 'win32') return profile.socket === codexEndpoints()[0];
    if (this.adapters.get(profile.id).status().error === 'Codex IPC: ECONNREFUSED') return true;
    try {
      await lstat(profile.socket);
      return false;
    } catch (error) {
      return (error as NodeJS.ErrnoException).code === 'ENOENT';
    }
  }

  private async configuredCodexQueueSocket(): Promise<string> {
    try {
      const selected = await new McpSetupPaths(this.directory).get('codex');
      const filename =
        selected ??
        (await this.integrationOptions.runningCodexConfiguration?.()) ??
        (process.platform === 'win32' ? path.join(homedir(), '.codex', 'config.toml') : undefined);
      if (!filename || path.basename(filename) !== 'config.toml') throw new Error();
      const socket = codexQueueLocator(path.dirname(filename));
      await codexQueueHome(socket);
      const info = await lstat(filename);
      const canonical = await realpath(filename);
      if (
        !info.isFile() ||
        info.nlink !== 1 ||
        info.size > 1024 * 1024 ||
        (process.platform === 'win32'
          ? path.relative(canonical, filename)
          : canonical !== filename || info.uid !== process.getuid!() || (info.mode & 0o022) !== 0)
      )
        throw new Error();
      const configuration = this.clientInstructions('codex').configuration;
      if (!codexMcpConfigurationMatches(await readFile(filename, 'utf8'), configuration))
        throw new Error();
      return socket;
    } catch {
      throw new CodexConnectFailure('profile');
    }
  }

  private async savedCodexQueueSocket(profile: AdapterProfile): Promise<string> {
    if (!profile.socket) throw new Error('The saved Codex profile has no endpoint');
    if (process.platform !== 'win32' || profile.codexQueue) return profile.socket;
    // The Windows Desktop pipe does not encode the profile directory. Locate
    // the control socket, then require the exact saved chat/transcript there.
    const selected = await new McpSetupPaths(this.directory).get('codex');
    const home = selected ? path.dirname(selected) : path.join(homedir(), '.codex');
    const socket = codexQueueLocator(home);
    await codexQueueHome(socket);
    return socket;
  }

  private codexChatOwned(threadId: string, exceptKey?: string): boolean {
    return this.store
      .list()
      .some(
        ({ key, binding }) =>
          key !== exceptKey && binding?.client === 'Codex' && binding.chatId === threadId,
      );
  }

  private assertCodexRecoveryTarget(
    target: Omit<CodexRecoveryTarget, 'socket'>,
    expected = target.profile,
  ): AdapterProfile | undefined {
    if (!this.integrationsReady || this.deliveryIncarnation !== target.epoch)
      throw new Error('The Codex connection lifecycle changed');
    const key = this.store.keyForNickname(target.nickname);
    const binding = this.store.bindingForNickname(target.nickname);
    const profiles = this.settings.value.adapters.filter(
      (profile) => profile.kind === 'codex-desktop' && profile.threadId === target.threadId,
    );
    const saved = target.binding;
    const sameChat = saved?.chatId === target.threadId;
    if (
      saved &&
      (binding?.connectionId !== saved.connectionId ||
        binding.generation !== saved.generation ||
        binding.adapterId !== saved.adapterId ||
        binding.chatId !== saved.chatId ||
        binding.client !== 'Codex')
    )
      throw new Error('The saved Codex connection changed');
    if (!sameChat) {
      const stamp = this.store.sourceStampByKey(key);
      if (
        (!saved && binding) ||
        this.codexChatOwned(target.threadId) ||
        (expected && this.store.list().some(({ binding }) => binding?.adapterId === expected.id))
      )
        throw new Error('The Codex chat or requested name already has an active binding');
      if (
        stamp.generation !== target.nameStamp.generation ||
        stamp.incarnation !== target.nameStamp.incarnation
      )
        throw new Error('The requested agent name changed during confirmation');
    }
    if (
      profiles.length !== (expected ? 1 : 0) ||
      (expected &&
        (profiles[0]?.id !== expected.id ||
          profiles[0]?.socket !== expected.socket ||
          profiles[0]?.codexQueue !== expected.codexQueue))
    )
      throw new Error('The saved Codex connection changed');
    return profiles[0];
  }

  private async requestCodexRecovery(
    nickname: string,
    threadId: string,
  ): Promise<AutomaticConnectResult> {
    const pending = this.codexRecovery.get(threadId);
    if (pending) return this.resumeCodexConfirmation(nickname, pending);
    const key = this.store.keyForNickname(nickname);
    const epoch = this.deliveryIncarnation;
    const binding = this.store.bindingForNickname(nickname);
    const candidates = this.settings.value.adapters.filter(
      (candidate) => candidate.kind === 'codex-desktop' && candidate.threadId === threadId,
    );
    if (candidates.length > 1) throw new Error('Multiple saved Codex profiles match this chat');
    if (binding && binding.client !== 'Codex')
      throw new Error(
        'The requested name belongs to another client. Connect from a verified Codex Desktop chat to request a transfer.',
      );
    const sameChat = binding?.chatId === threadId;
    const profile = sameChat
      ? this.settings.value.adapters.find((candidate) => candidate.id === binding.adapterId)
      : candidates[0];
    if (
      sameChat &&
      (profile?.kind !== 'codex-desktop' ||
        profile.threadId !== threadId ||
        !(await this.codexQueueCanRecover(profile)))
    )
      throw new CodexConnectFailure('desktop_owner');
    const savedTarget = {
      nickname,
      threadId,
      profile: profile && structuredClone(profile),
      binding,
      nameStamp: this.store.sourceStampByKey(key),
      epoch,
    };
    this.assertCodexRecoveryTarget(savedTarget);
    if (
      !sameChat &&
      process.platform === 'win32' &&
      profile &&
      !(await this.codexQueueCanRecover(profile))
    )
      throw new Error('The saved Codex profile cannot use native recovery');
    const socket = await this.recoverySocket(profile, sameChat);
    const target: CodexRecoveryTarget = { ...savedTarget, socket };
    this.assertCodexRecoveryTarget(target);

    const now = Date.now();
    const current = this.codexRecovery.get(threadId);
    for (const [id, challenge] of this.codexRecovery)
      if (id !== threadId && challenge.expires <= now) this.codexRecovery.delete(id);
    // Another request may have issued a proof while the profile was being verified.
    if (current) return this.resumeCodexConfirmation(nickname, current, socket);
    if (this.codexRecovery.size >= codexRecoveryLimit)
      throw new Error(
        'Too many Codex confirmations are pending. Wait for an existing attempt to finish or expire.',
      );

    const token = randomUUID();
    const challenge: CodexRecoveryChallenge = {
      target,
      digest: contentHash(token),
      issuedAt: now,
      expires: now + codexRecoveryLifetime,
      state: 'pending',
    };
    this.codexRecovery.set(threadId, challenge);
    const adapter = this.codexRecoveryAdapter(target);
    try {
      if (!sameChat && profile && !profile.codexQueue) {
        await adapter.start();
        adapter.requireReady();
      }
      const outcome = await adapter.challenge(token, () => {
        this.assertCodexRecoveryTarget(target);
        return (
          this.codexRecovery.get(threadId) === challenge &&
          challenge.state === 'pending' &&
          challenge.expires > Date.now()
        );
      });
      if (this.codexRecovery.get(threadId) !== challenge)
        throw new Error('The Codex connection lifecycle changed');
      if (challenge.expires <= Date.now()) {
        this.codexRecovery.delete(threadId);
        return this.codexRecoveryStatus('codex_recovery_expired');
      }
      if (outcome.state === 'failed' && outcome.stage) throw new CodexConnectFailure(outcome.stage);
      if (outcome.state === 'failed')
        throw new Error(
          'The exact Codex chat, input queue or transcript could not be verified for confirmation.',
        );
      if (outcome.state === 'blocked') {
        challenge.state = 'retired';
        return this.codexRecoveryStatus('codex_recovery_unavailable');
      }
      if ('witness' in outcome) challenge.offer = outcome;
      if (outcome.state === 'queued' || outcome.state === 'uncertain')
        challenge.expires = now + codexRecoveryQueueLifetime;
      if (challenge.launchObserved) this.wakeCodexConfirmation(challenge);
      return this.codexRecoveryOffered(challenge);
    } catch (error) {
      if (this.codexRecovery.get(threadId) === challenge && challenge.state === 'pending')
        this.codexRecovery.delete(threadId);
      throw error;
    } finally {
      await adapter.stop();
      this.codexRecoveryAdapters.delete(adapter);
    }
  }

  private recoverySocket(profile: AdapterProfile | undefined, sameChat: boolean) {
    return !profile || (sameChat && process.platform === 'win32' && !profile.codexQueue)
      ? this.configuredCodexQueueSocket()
      : this.savedCodexQueueSocket(profile);
  }

  private async resumeCodexConfirmation(
    nickname: string,
    challenge: CodexRecoveryChallenge,
    verifiedSocket?: string,
  ) {
    const { target } = challenge;
    const expired = () => {
      if (this.codexRecovery.get(target.threadId) !== challenge)
        throw new Error('The Codex confirmation is no longer current');
      if (challenge.expires > Date.now()) return false;
      this.codexRecovery.delete(target.threadId);
      return true;
    };
    if (expired()) return this.codexRecoveryStatus('codex_recovery_expired');
    this.assertCodexRecoveryTarget(target);
    if (nicknameKey(target.nickname) !== nicknameKey(nickname) || challenge.state === 'used')
      throw new Error(
        'A different Codex confirmation was already requested for this chat. Wait for it to expire.',
      );
    if (challenge.state === 'retired')
      return this.codexRecoveryStatus('codex_recovery_unavailable');
    const socket =
      verifiedSocket ??
      (await this.recoverySocket(target.profile, target.binding?.chatId === target.threadId));
    if (expired()) return this.codexRecoveryStatus('codex_recovery_expired');
    if (socket !== target.socket) throw new Error('The selected Codex profile changed');
    if (this.codexRecovery.get(target.threadId)?.state !== 'pending')
      throw new Error('The Codex confirmation is no longer current');
    this.assertCodexRecoveryTarget(target);
    return this.checkCodexRecovery(challenge);
  }

  private codexRecoveryAdapter(
    target: Pick<CodexRecoveryTarget, 'threadId' | 'socket' | 'profile'>,
  ): CodexQueueAdapter {
    const adapter = CodexQueueAdapter.forDesktop(
      {
        id: target.profile?.id ?? randomUUID(),
        kind: 'codex-desktop',
        label: 'Codex',
        threadId: target.threadId,
        socket: target.socket,
      },
      () => {},
      this.integrationOptions.wakeCodexChat,
    );
    this.codexRecoveryAdapters.add(adapter);
    return adapter;
  }

  private codexRecoveryStatus(
    status: CodexRecoveryResult['status'],
    expires?: number,
  ): CodexRecoveryResult {
    return {
      status,
      description: codexRecoveryDescriptions[status],
      ...(expires === undefined ? {} : { expiresAt: new Date(expires).toISOString() }),
    };
  }

  private codexRecoveryOffered(challenge: CodexRecoveryChallenge): CodexRecoveryResult {
    const state = challenge.offer?.state;
    if (state === 'dispatched')
      return this.codexRecoveryStatus('codex_recovery_pending', challenge.expires);
    if (state === 'queued')
      return this.codexRecoveryStatus('codex_recovery_queued', challenge.expires);
    return this.codexRecoveryStatus('codex_recovery_uncertain', challenge.expires);
  }

  private checkCodexRecovery(challenge: CodexRecoveryChallenge): Promise<CodexRecoveryResult> {
    return (challenge.observation ??= this.observeCodexRecovery(challenge).finally(() => {
      challenge.observation = undefined;
    }));
  }

  private async observeCodexRecovery(
    challenge: CodexRecoveryChallenge,
  ): Promise<CodexRecoveryResult> {
    const { offer, target, expires } = challenge;
    if (!offer || offer.state === 'dispatched') return this.codexRecoveryOffered(challenge);
    const adapter = this.codexRecoveryAdapter(target);
    try {
      const observed = await adapter.observeConfirmation(offer.witness);
      if (this.codexRecovery.get(target.threadId) !== challenge || challenge.state === 'used')
        throw new Error('The Codex confirmation is no longer current');
      this.assertCodexRecoveryTarget(target);
      if (expires <= Date.now()) {
        this.codexRecovery.delete(target.threadId);
        return this.codexRecoveryStatus('codex_recovery_expired');
      }
      if (challenge.state === 'retired')
        return this.codexRecoveryStatus('codex_recovery_unavailable');
      if (challenge.offer !== offer) return this.codexRecoveryOffered(challenge);
      if (typeof observed === 'object') {
        if (observed.admittedAt < challenge.issuedAt || observed.admittedAt > Date.now())
          return this.codexRecoveryStatus('codex_recovery_uncertain', challenge.expires);
        challenge.expires = Math.min(expires, observed.admittedAt + codexRecoveryLifetime);
        if (challenge.expires <= Date.now()) {
          challenge.state = 'retired';
          return this.codexRecoveryStatus('codex_recovery_expired');
        }
        challenge.offer = { state: 'dispatched', witness: offer.witness };
        return this.codexRecoveryOffered(challenge);
      }
      if (observed === 'queued') {
        challenge.offer = { state: 'queued', witness: offer.witness };
        return this.codexRecoveryOffered(challenge);
      }
      if (observed === 'missing' && offer.state === 'queued') {
        challenge.expires = Math.min(expires, Date.now() + codexRecoveryLifetime);
        challenge.state = 'retired';
        return this.codexRecoveryStatus('codex_recovery_unavailable');
      }
      return this.codexRecoveryStatus('codex_recovery_uncertain', expires);
    } finally {
      await adapter.stop();
      this.codexRecoveryAdapters.delete(adapter);
    }
  }

  private async confirmCodexRecovery(
    nickname: string,
    threadId: string,
    token: string,
    recoverOnly?: boolean,
  ): Promise<ConnectedResult> {
    const challenge = this.codexRecovery.get(threadId);
    if (
      !challenge ||
      challenge.state !== 'pending' ||
      challenge.expires <= Date.now() ||
      nicknameKey(challenge.target.nickname) !== nicknameKey(nickname) ||
      !secretMatches(contentHash(token), challenge.digest)
    )
      throw new Error('The Codex confirmation is invalid or expired');
    if (recoverOnly) {
      if (!challenge.target.binding || challenge.target.binding.chatId !== threadId)
        throw new OwnBindingRecoveryUnavailable();
      this.assertOwnBindingRecovery(
        { nickname },
        { client: 'Codex', chatId: threadId },
        challenge.target.binding,
      );
    }
    // After the original proof window, only a recent ordinary item from the exact
    // transcript can authorize redemption. Merely finding the token in the queue
    // or retrying agent_connect cannot restart the clock.
    if (
      Date.now() >= challenge.issuedAt + codexRecoveryLifetime &&
      challenge.offer?.state !== 'dispatched'
    ) {
      const result = await this.checkCodexRecovery(challenge);
      if (result.status !== 'codex_recovery_pending')
        throw new Error('The Codex confirmation is invalid or expired');
    }
    if (
      this.codexRecovery.get(threadId) !== challenge ||
      challenge.state !== 'pending' ||
      challenge.expires <= Date.now()
    )
      throw new Error('The Codex confirmation is invalid or expired');
    const target = challenge.target;
    const profile = this.assertCodexRecoveryTarget(target);
    // Consume synchronously before any adapter or profile changes.
    challenge.expires = Math.min(challenge.expires, Date.now() + codexRecoveryLifetime);
    challenge.state = 'used';
    try {
      const result = await this.completeCodexBinding(challenge, profile);
      if (this.codexRecovery.get(threadId) === challenge) this.codexRecovery.delete(threadId);
      return result;
    } catch (error) {
      // A failed readiness check precedes binding/transfer. The verified caller
      // may retry with the same proof, within its original lifetime.
      if (error instanceof CodexConnectFailure) {
        if (this.codexRecovery.get(threadId) !== challenge || challenge.expires <= Date.now())
          throw new Error('The Codex confirmation is invalid or expired');
        this.assertCodexRecoveryTarget(target);
        challenge.state = 'pending';
        error.expiresAt = new Date(challenge.expires).toISOString();
      } else if (this.codexRecovery.get(threadId) === challenge) {
        // This redemption ended without a result. Keep its token unusable and
        // do not treat a later recovery check as an in-progress redemption.
        challenge.state = 'retired';
      }
      throw error;
    }
  }

  private assertRedeemingCodexChallenge(
    challenge: CodexRecoveryChallenge,
    expected = challenge.target.profile,
  ) {
    if (
      challenge.state !== 'used' ||
      this.codexRecovery.get(challenge.target.threadId) !== challenge ||
      challenge.expires <= Date.now()
    )
      throw new Error('The Codex confirmation is invalid or expired');
    return this.assertCodexRecoveryTarget(challenge.target, expected);
  }

  private async completeCodexBinding(
    challenge: CodexRecoveryChallenge,
    profile?: AdapterProfile,
  ): Promise<ConnectedResult> {
    const target = challenge.target;
    const { nickname, threadId } = target;
    if (target.binding?.chatId === threadId && profile)
      return this.reconnectCodexQueue(
        nickname,
        target.binding.connectionId,
        profile,
        target.socket,
        challenge,
      );

    const setup = this.adapterSetup.then(async () => {
      const assertCurrent = (expected = target.profile) =>
        this.assertRedeemingCodexChallenge(challenge, expected);
      const previous = assertCurrent();
      if (
        (await (previous
          ? this.savedCodexQueueSocket(previous)
          : this.configuredCodexQueueSocket())) !== target.socket
      )
        throw new Error('The selected Codex profile changed');
      assertCurrent();
      const profile: AdapterProfile = {
        id: previous?.id ?? randomUUID(),
        kind: 'codex-desktop',
        label: 'Codex',
        threadId,
        socket: target.socket,
        codexQueue: true,
      };
      const priorAdapter = previous && this.adapters.get(previous.id);
      const candidate = this.adapters.prepareCodexQueue(profile);
      const guard = () => {
        assertCurrent();
        this.adapters.assertCurrent(profile.id, priorAdapter);
        candidate.requireReady();
      };
      let installed = false;
      try {
        await candidate.start();
        const result = await this.settings.commitAdapter(previous, profile, guard, () => {
          candidate.requireReady();
          const undo = this.adapters.activateCodexQueue(priorAdapter, candidate);
          try {
            assertCurrent(profile);
            return this.connect({
              nickname,
              client: 'Codex',
              chatId: threadId,
              adapterId: profile.id,
            });
          } catch (error) {
            undo();
            throw error;
          }
        });
        installed = true;
        return { ...result, delivery: this.codexQueueDelivery() };
      } finally {
        // A saved, unbound destination keeps its prior adapter throughout staging.
        if (installed) await priorAdapter?.stop();
        else await candidate.stop();
      }
    });
    this.adapterSetup = setup.then(
      () => {},
      () => {},
    );
    return setup;
  }

  assertCodexQueueCall(connectionId: string, host: McpHost, eventsOnly: boolean): void {
    const bindings = eventsOnly
      ? this.store.events(connectionId, 0).map((event) => event.binding)
      : [this.store.assertOwner(connectionId).binding];
    for (const binding of bindings) {
      const profile = this.settings.value.adapters.find(
        (candidate) => candidate.id === binding.adapterId,
      );
      if (
        profile?.codexQueue &&
        (binding.chatId !== profile.threadId || binding.chatId !== codexThreadId(host))
      )
        throw new Error('The connection belongs to another Codex chat');
    }
  }

  /**
   * A fenced incoming message (held by an active or uncertain Claude Code
   * delivery) appears in history without its content, so no path repeats it.
   */
  private withheld(row: Message): Record<string, unknown> {
    const { text: _text, attachments: _files, ...envelope } = row.envelope;
    return {
      direction: row.direction,
      sequence: row.sequence,
      envelope,
      withheld: 'Message delivery is in progress or uncertain; content is not repeated',
    };
  }
  async readOnArrival<T>(
    connectionId: string,
    after: number,
    waitMs: number,
    handoff: ResponseInvocation | undefined,
    receive: (nativeSelected: boolean) => Promise<T>,
    host?: McpHost,
  ): Promise<T> {
    if (!handoff) throw new Error('The MCP response handoff is unavailable');
    handoff.assertCurrent();
    const owner = this.store.assertOwner(connectionId);
    const incarnation = this.store.sourceStampByKey(owner.key).incarnation;
    if (this.pendingReads.has(connectionId))
      throw new Error('A read is already waiting on this connection');
    let wake!: () => void;
    const arrival = new Promise<void>((resolve) => {
      wake = resolve;
    });
    const waiter: InboxReadWaiter = {
      after,
      preferNative:
        host !== undefined &&
        Boolean(owner.binding.chatId) &&
        codexThreadId(host) === owner.binding.chatId &&
        this.adapters.get(owner.binding.adapterId).status().kind === 'codex-desktop',
      nativeSelected: false,
      taking: false,
      wake,
    };
    this.pendingReads.set(connectionId, waiter);
    const signal = handoff.controller.signal;
    signal.addEventListener('abort', waiter.wake, { once: true });
    const timer = setTimeout(waiter.wake, waitMs);
    const release = () => {
      handoff.response.off('finish', release);
      handoff.response.off('close', release);
      signal.removeEventListener('abort', release);
      if (this.pendingReads.get(connectionId) !== waiter) return;
      this.pendingReads.delete(connectionId);
      if (waiter.taking) this.drainAdapters();
    };
    try {
      const hasReady = this.store.history(owner.key, after, 1, true).messages.length > 0;
      if (hasReady && waiter.preferNative) this.drainAdapters();
      if (!hasReady || waiter.nativeSelected) await arrival;
      handoff.assertCurrent();
      const active = this.store.assertOwner(connectionId);
      if (
        active.key !== owner.key ||
        active.binding.generation !== owner.binding.generation ||
        active.binding.adapterId !== owner.binding.adapterId ||
        active.binding.chatId !== owner.binding.chatId ||
        this.store.sourceStampByKey(owner.key).incarnation !== incarnation
      )
        throw new Error('The mailbox changed during the wait');
      waiter.taking = !waiter.nativeSelected;
      const page = await receive(waiter.nativeSelected);
      handoff.assertCurrent();
      // The inbox reservation still belongs to the HTTP response until it finishes or closes.
      handoff.response.once('finish', release);
      handoff.response.once('close', release);
      signal.addEventListener('abort', release, { once: true });
      return page;
    } catch (error) {
      release();
      throw error;
    } finally {
      clearTimeout(timer);
      signal.removeEventListener('abort', waiter.wake);
    }
  }
  private async materializeAttachment(
    messageId: string,
    file: Attachment,
    direction: Message['direction'] = 'in',
  ): Promise<string> {
    if (this.store.attachments.unavailableIds(messageId, direction).includes(file.id))
      throw new Error('The verified attachment is unavailable');
    return this.files.materialize(messageId, file, async (target, created) => {
      if (!this.store.get(messageId, 'in')) return;
      try {
        const name = path.basename(target);
        const { witness } = await this.attachmentProvenance.inspect('Received', messageId, name);
        const original = AttachmentProvenance.witness(created, messageId, name);
        if (
          this.store.get(messageId, 'in') &&
          witness.identity === original.identity &&
          witness.revision === original.revision
        )
          this.store.attachments.recordCopy(messageId, file.id, witness);
      } catch {
        // A file without reliable provenance is never a cleanup candidate.
      }
    });
  }
  async stageAttachment(connectionId: string, name: string): Promise<{ localPath: string }> {
    return this.fileOperation(async () => {
      this.store.assertOwner(connectionId);
      const { localPath, witness } = await this.attachmentProvenance.stage(name);
      this.store.assertOwner(connectionId);
      this.store.attachments.registerSource(connectionId, witness);
      return { localPath };
    });
  }
  private async snapshotAttachment(
    filename: string,
    connectionId: string | null,
    messageId: string,
  ): Promise<{ attachment: Attachment; source?: ManagedAttachmentFile }> {
    const directory = path.basename(path.dirname(filename));
    const staged =
      connectionId && this.store.attachments.source(directory, connectionId, messageId);
    if (
      staged &&
      staged.name === path.basename(filename) &&
      (await this.attachmentProvenance.isSourcePath(filename, directory, staged.name))
    ) {
      const before = await this.attachmentProvenance.inspect(
        'Temporary Attachments',
        directory,
        staged.name,
      );
      if (!path.relative(path.resolve(filename), before.localPath)) {
        const attachment = await this.files.snapshot(filename, before.localPath);
        const { witness } = await this.attachmentProvenance.inspect(
          'Temporary Attachments',
          directory,
          staged.name,
        );
        if (
          before.witness.identity !== witness.identity ||
          before.witness.revision !== witness.revision
        )
          throw new Error('The temporary attachment changed while it was copied');
        return { attachment, ...(witness.identity === staged.identity ? { source: witness } : {}) };
      }
    }
    const cleaned =
      connectionId && this.store.attachments.cleanedSource(directory, connectionId, messageId);
    if (
      cleaned &&
      cleaned.file.name === path.basename(filename) &&
      (await this.attachmentProvenance.isSourcePath(filename, directory, cleaned.file.name))
    ) {
      try {
        await lstat(filename);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
        const file = this.store
          .get(messageId, 'out')
          ?.envelope.attachments.find(
            ({ id, size }) => id === cleaned.attachment.id && size === cleaned.attachment.size,
          );
        if (file) return { attachment: { ...file, name: cleaned.file.name } };
      }
    }
    return { attachment: await this.files.snapshot(filename) };
  }
  private scheduleSourceCleanup(onlyMessageId?: string): void {
    if (this.closing || !this.store.attachments.verifiedSources(onlyMessageId).length) return;
    const work = this.files.exclusive(async () => {
      for (const { messageId, file, attachment } of this.store.attachments.verifiedSources(
        onlyMessageId,
      )) {
        try {
          const result = await this.attachmentProvenance.remove(
            'Temporary Attachments',
            file,
            attachment,
            () => this.store.get(messageId, 'out')?.state === 'processed',
          );
          if (result !== 'preserved') this.store.attachments.finishSource(file.directory);
        } catch {
          // Keep provenance for recovery after an interrupted filesystem operation.
        }
      }
    });
    this.fileJobs.add(work);
    void work.finally(() => this.fileJobs.delete(work)).catch(() => {});
  }
  private withUnavailableAttachments(row: Message): Message {
    const unavailableAttachments = this.store.attachments.unavailableIds(
      row.envelope.id,
      row.direction,
    );
    return unavailableAttachments.length ? { ...row, unavailableAttachments } : row;
  }
  private receivedAttachmentUsage(): Promise<ReceivedAttachmentUsage> {
    return this.fileOperation(async () => {
      const filesByAgent = new Map<string, Map<string, number>>();
      const all = new Map<string, number>();
      const blobSizes = new Map<string, number>();
      for (const {
        agentKey,
        messageId,
        attachment,
        removed,
      } of this.store.attachments.received()) {
        if (removed) continue;
        const files = filesByAgent.get(agentKey) ?? new Map<string, number>();
        filesByAgent.set(agentKey, files);
        const blobSize = blobSizes.get(attachment.id) ?? (await this.files.storedSize(attachment));
        blobSizes.set(attachment.id, blobSize);
        files.set(attachment.id, blobSize);
        all.set(attachment.id, blobSize);
        for (const copy of this.store.attachments.copies(messageId, attachment.id)) {
          const current = await this.attachmentProvenance
            .inspect('Received', messageId, copy.name)
            .catch(() => undefined);
          if (
            current?.witness.identity !== copy.identity ||
            current.witness.revision !== copy.revision
          )
            continue;
          files.set(current.localPath, attachment.size);
          all.set(current.localPath, attachment.size);
        }
      }
      const sum = (files: Map<string, number> | undefined) =>
        files ? [...files.values()].reduce((total, size) => total + size, 0) : 0;
      return {
        agents: this.store
          .list()
          .flatMap(({ key, incarnation, nickname }) =>
            incarnation ? [{ key, incarnation, nickname, bytes: sum(filesByAgent.get(key)) }] : [],
          ),
        totalBytes: sum(all),
      };
    });
  }
  private async removeReceivedAttachments(
    input: RemoveReceivedAttachments,
  ): Promise<ReceivedAttachmentCleanupResult> {
    if (this.closing) throw new Error('The app is closing');
    const cutoff =
      input.olderThanDays === 'all' ? null : Date.now() - input.olderThanDays * 86_400_000;
    const assertScope = () => {
      if (
        input.scope === 'agent' &&
        this.store.sourceStampByKey(input.key).incarnation !== input.incarnation
      )
        throw new Error('The selected agent changed');
    };
    const work = this.files.exclusive(async () => {
      assertScope();
      let removed = 0;
      let preserved = 0;
      for (const candidate of this.store.attachments.received(
        cutoff,
        input.scope === 'agent' ? input.key : undefined,
      )) {
        const { messageId, attachment } = candidate;
        const isCurrent = () =>
          this.store.get(messageId, 'in')?.state === 'processed' &&
          (input.scope === 'all' ||
            this.store.sourceStampByKey(input.key).incarnation === input.incarnation);
        assertScope();
        if (!isCurrent()) continue;
        if (!candidate.removed) {
          // A local sender may use the same materialized path from its outgoing history.
          const outgoingUsesCopy =
            this.store
              .get(messageId, 'out')
              ?.envelope.attachments.some(({ id }) => id === attachment.id) &&
            !this.store.attachments.unavailableIds(messageId, 'out').includes(attachment.id);
          if (!outgoingUsesCopy) {
            const copies = this.store.attachments.copies(messageId, attachment.id);
            const results = await Promise.all(
              copies.map((file) =>
                this.attachmentProvenance.remove('Received', file, attachment, isCurrent),
              ),
            );
            if (results.includes('preserved')) {
              preserved++;
              continue;
            }
          }
          assertScope();
          if (!isCurrent()) continue;
          this.store.attachments.finishReceived(messageId, attachment.id);
          removed++;
        }
        await this.files.cleanup(
          { messageId, files: [attachment] },
          (id) => this.store.attachments.retainedBlob(id),
          () => true,
        );
      }
      return { removed, preserved };
    });
    this.fileJobs.add(work);
    try {
      const result = await work;
      this.emit('change');
      return result;
    } finally {
      this.fileJobs.delete(work);
    }
  }
  private async prepareReadAttachment(
    messageId: string,
    file: Attachment,
    unread: boolean,
    direction: Message['direction'],
  ): Promise<Attachment & MessagePresentationFile> {
    try {
      return { ...file, localPath: await this.materializeAttachment(messageId, file, direction) };
    } catch (error) {
      if (unread) throw new McpReadAttachmentFailure(error);
      return { ...file, status: 'unavailable' };
    }
  }
  private selectReadPage(key: string, after: number, limit: number, unread: boolean) {
    try {
      return this.store.history(key, after, limit, unread);
    } catch (error) {
      throw unread ? error : new McpHistoryPageFailure('unavailable', error);
    }
  }
  private readRowSequence(
    { envelope, direction }: Pick<Message, 'envelope' | 'direction'>,
    unread: boolean,
    expected?: number,
  ): number {
    let saved, cleared;
    try {
      saved = this.store.get(envelope.id, direction);
      if (!saved && !unread) cleared = this.store.clearedState(envelope.id, direction);
    } catch (error) {
      throw unread ? error : new McpHistoryPageFailure('unavailable', error);
    }
    if (saved && (expected === undefined || saved.sequence === expected)) return saved.sequence;
    if (unread) throw new Error('The message was cleared');
    throw new McpHistoryPageFailure(saved ? 'replaced' : cleared ? 'cleared' : 'unavailable');
  }
  private captureReadRows(rows: Message[], unread: boolean) {
    return new Map(
      rows.map((row) => [
        row.envelope.id + '\0' + row.direction,
        this.readRowSequence(row, unread),
      ]),
    );
  }
  async read(
    connectionId: string,
    after = 0,
    limit = 50,
    unread = false,
    handoff?: ResponseInvocation,
  ): Promise<unknown> {
    if (!handoff) throw new Error('The MCP response handoff is unavailable');
    return this.fileOperation(async () => {
      const current = () => {
        handoff.assertCurrent();
        if (!this.running || handoff.service !== this.deliveryIncarnation)
          throw new Error('The delivery service lifecycle changed');
        return this.store.assertOwner(connectionId);
      };
      const owner = current(),
        incarnation = this.store.sourceStampByKey(owner.key).incarnation,
        adapter = unread ? this.adapters.get(owner.binding.adapterId) : undefined;
      adapter?.beforeRead?.(connectionId);
      const page = this.selectReadPage(owner.key, after, limit, unread);
      const pageRows = this.captureReadRows(page.messages, unread);
      const fenced = new Set(
        page.messages
          .filter(
            (row) =>
              row.direction === 'in' &&
              row.state === 'ready' &&
              (this.store.claudeFenced(row.envelope.id) ||
                this.store.deliveryFenced(row.envelope.id)),
          )
          .map((row) => row.envelope.id),
      );
      if (unread && fenced.size)
        throw new Error('Message delivery is in progress or uncertain; content is not repeated');
      const ids = page.messages
        .filter(
          (row) => row.direction === 'in' && row.state === 'ready' && !fenced.has(row.envelope.id),
        )
        .map((row) => row.envelope.id);
      const attempt = ids.length
        ? this.store.reserveDelivery({
            connectionId,
            ids,
            transport: 'mcp-response',
            lifecycle: { service: handoff.service, transport: handoff.transport },
            invocation: { session: handoff.session, nonce: handoff.nonce, requestId: handoff.id },
          })
        : undefined;
      try {
        const prepared = await allFileResults(
          page.messages
            .filter((row) => !fenced.has(row.envelope.id))
            .map(async (row) => ({
              ...row,
              files: await allFileResults(
                row.envelope.attachments.map((file) =>
                  this.prepareReadAttachment(row.envelope.id, file, unread, row.direction),
                ),
              ),
            })),
        );
        const assertPageCurrent = () => {
          const active = current();
          if (
            active.key !== owner.key ||
            active.binding.generation !== owner.binding.generation ||
            active.binding.adapterId !== owner.binding.adapterId ||
            active.binding.chatId !== owner.binding.chatId ||
            this.store.sourceStampByKey(owner.key).incarnation !== incarnation
          )
            throw new Error('The history owner changed');
          for (const row of prepared)
            this.readRowSequence(
              row,
              unread,
              pageRows.get(row.envelope.id + '\0' + row.direction)!,
            );
        };
        assertPageCurrent();
        if (attempt) this.store.assertDeliveryCurrent(attempt.id);
        const released = new Map(prepared.map((row) => [row.envelope.id + row.direction, row]));
        let pageDeliveredAt: number | undefined;
        let pageDisplay: MessageDisplayContext | undefined;
        const result = {
          ...page,
          messages: page.messages.map((row) => {
            const ready = released.get(row.envelope.id + row.direction);
            if (!ready) return this.withheld(row);
            const { state, error: _error, ...message } = ready;
            const replyRef =
              message.direction === 'in'
                ? 'r' + pageRows.get(message.envelope.id + '\0in')!.toString(36)
                : undefined;
            return {
              ...message,
              ...(replyRef
                ? {
                    replyRef,
                    presentation: this.formatMessagePresentation(
                      message.envelope,
                      message.files,
                      replyRef,
                      (pageDeliveredAt ??= this.presentationNow()),
                      (pageDisplay ??= this.messageDisplayContext()),
                    ),
                  }
                : {}),
              delivery: deliveryStatus(ids.includes(row.envelope.id) ? 'processed' : state),
            };
          }),
        };
        handoff.associate({
          release: () => {
            assertPageCurrent();
            if (attempt) {
              if (!handoff.result) throw new Error('The response has not been sealed');
              this.store.sealDelivery(attempt.id, contentHash(JSON.stringify(handoff.result)));
              this.store.issueDelivery(attempt.id);
            }
          },
          complete: () => {
            current();
            if (attempt) {
              const delivered = this.store.completeDelivery(attempt.id, attempt.meta.lifecycle);
              void this.notifyDelivery(connectionId, delivered).catch(() => {});
            }
            adapter?.afterRead?.(
              connectionId,
              this.store.history(owner.key, 0, 1, true, true).messages.length > 0,
            );
          },
          abort: (possibleWrite) => {
            if (!attempt) return;
            try {
              if (possibleWrite) this.store.uncertainDelivery(attempt.id);
              else this.store.cancelDelivery(attempt.id, true);
            } catch {
              /* A cleared/replaced attempt must never be recreated. */
            }
          },
        });
        return result;
      } catch (error) {
        if (attempt) {
          try {
            this.store.cancelDelivery(attempt.id, true);
          } catch {
            /* Cleared or revoked. */
          }
        }
        throw error;
      }
    });
  }
  /**
   * agent_read and agent_history through the exact Claude Code call. The node
   * chooses the page and reserves its ready incoming IDs before any asynchronous
   * preparation, revalidates the call's authority, persists the intent and only
   * then releases content to the helper. Receipt is not recorded here: the
   * helper commits it after it has written the complete response frame to
   * Claude Code, or cancels when it can prove it wrote nothing.
   */
  async readClaude(
    connectionId: string,
    after: number,
    limit: number,
    unread: boolean,
    callToken: string,
  ): Promise<{ result: unknown; delivery?: string }> {
    return this.fileOperation(async () => {
      const scope = this.claude.callScope(callToken);
      const authorized = () => {
        this.claude.assertCall(callToken, scope.tool, scope.sessionKey, scope.requestId);
        this.claude.validateCurrentSync(scope.lease);
      };
      const owner = this.store.assertOwner(connectionId),
        adapter = unread ? this.adapters.get(owner.binding.adapterId) : undefined;
      adapter?.beforeRead?.(connectionId);
      const page = this.selectReadPage(owner.key, after, limit, unread);
      const pageRows = unread ? undefined : this.captureReadRows(page.messages, false);
      if (unread && page.messages.some((row) => this.store.claudeFenced(row.envelope.id)))
        throw new Error('Message delivery is in progress or uncertain; content is not repeated');
      const fenced = new Set(
        page.messages
          .filter((row) => row.direction === 'in' && this.store.claudeFenced(row.envelope.id))
          .map((row) => row.envelope.id),
      );
      const ids = page.messages
        .filter(
          (row) => row.direction === 'in' && row.state === 'ready' && !fenced.has(row.envelope.id),
        )
        .map((row) => row.envelope.id);
      authorized();
      const delivery = ids.length
        ? this.store.reserveClaudeDelivery({
            connectionId,
            ids,
            helperId: scope.lease.helperId,
            scope: {
              helperId: scope.lease.helperId,
              epoch: scope.lease.epoch,
              generation: scope.lease.generation,
              session: scope.lease.session,
              nativeLeaseNonce: scope.lease.nativeLeaseNonce,
              sessionKey: scope.sessionKey,
              requestId: scope.requestId,
              tool: scope.tool,
              permit: scope.permit,
            },
          })
        : undefined;
      try {
        const prepared = await allFileResults(
          page.messages
            .filter((row) => !fenced.has(row.envelope.id))
            .map(async (row) => ({
              ...row,
              files: await allFileResults(
                row.envelope.attachments.map((file) =>
                  this.prepareReadAttachment(row.envelope.id, file, unread, row.direction),
                ),
              ),
            })),
        );
        this.store.assertOwner(connectionId);
        for (const row of prepared)
          this.readRowSequence(row, unread, pageRows?.get(row.envelope.id + '\0' + row.direction));
        // The last check before content may leave the node; no await follows.
        authorized();
        if (delivery) this.store.issueClaudeDelivery(delivery);
        const released = new Map(prepared.map((row) => [row.envelope.id + row.direction, row]));
        let pageDeliveredAt: number | undefined;
        let pageDisplay: MessageDisplayContext | undefined;
        const messages = page.messages.map((row) => {
          const ready = released.get(row.envelope.id + row.direction);
          if (!ready) return this.withheld(row);
          const { state, error: _error, ...message } = ready;
          const replyRef =
            message.direction === 'in'
              ? 'r' +
                (
                  pageRows?.get(message.envelope.id + '\0in') ??
                  this.store.get(message.envelope.id, 'in')!.sequence
                ).toString(36)
              : undefined;
          return {
            ...message,
            ...(replyRef
              ? {
                  replyRef,
                  presentation: this.formatMessagePresentation(
                    message.envelope,
                    message.files,
                    replyRef,
                    (pageDeliveredAt ??= this.presentationNow()),
                    (pageDisplay ??= this.messageDisplayContext()),
                  ),
                }
              : {}),
            delivery: deliveryStatus(
              this.store.get(message.envelope.id, message.direction)?.state ?? state,
            ),
          };
        });
        // With a delivery, the adapter learns the outcome when the helper reports it.
        if (!delivery)
          adapter?.afterRead?.(
            connectionId,
            this.store.history(owner.key, 0, 1, true, true).messages.length > 0,
          );
        return { result: { ...page, messages }, ...(delivery ? { delivery } : {}) };
      } catch (error) {
        // Nothing was released: the reservation ends without receipt.
        if (delivery && this.store.claudeDelivery(delivery)?.state === 'reserved')
          this.store.cancelClaudeDelivery(delivery, (error as Error).message);
        throw error;
      }
    });
  }
  /**
   * The helper's report for one delivery attempt it received: commit after a
   * complete frame write, cancel when no write started, uncertain otherwise.
   * Only the helper the attempt was issued to can report, with its secret.
   */
  async claudeDelivery(raw: unknown): Promise<{ state: string }> {
    const input = z
      .object({
        helperId: z.uuid(),
        secret: z.string().regex(/^[a-f0-9]{64}$/),
        delivery: z.uuid(),
        phase: z.enum(['validate', 'commit', 'cancel', 'uncertain']),
      })
      .strict()
      .parse(raw);
    const helper = this.claude.authenticateHelper(input.helperId, input.secret);
    const attempt = this.store.claudeDelivery(input.delivery);
    const trace = (outcome: string) =>
      traceClaude(path.join(this.directory, 'Integrations', 'node.json'), 'delivery.report', {
        helper: input.helperId,
        attempt: input.delivery,
        phase: input.phase,
        outcome,
      });
    if (!attempt || attempt.helperId !== helper.id || attempt.scope.epoch !== helper.epoch)
      throw new Error('The delivery does not belong to this Claude Code helper');
    if (attempt.scope.transport === 'native-prompt-v1')
      throw new Error('A native content admission cannot be reported as an MCP frame');
    if (input.phase === 'validate' || (input.phase === 'commit' && attempt.state === 'issued')) {
      try {
        this.store.assertClaudeDeliveryCurrent(input.delivery);
        await this.claude.assertCapturedCall(attempt.scope);
        this.store.assertClaudeDeliveryCurrent(input.delivery);
      } catch (error) {
        if (input.phase === 'commit')
          this.store.uncertainClaudeDelivery(
            input.delivery,
            'Authority changed before the complete response write could be confirmed',
          );
        trace('rejected');
        throw error;
      }
      if (input.phase === 'validate') {
        if (attempt.state !== 'issued') throw new Error('The Claude Code delivery is not writable');
        trace('validated');
        return { state: 'issued' };
      }
    }
    if (input.phase === 'cancel')
      this.store.cancelClaudeDelivery(input.delivery, 'The helper wrote nothing');
    else if (input.phase === 'uncertain')
      this.store.uncertainClaudeDelivery(input.delivery, 'The response write failed');
    else {
      const delivered = this.store.commitClaudeDelivery(input.delivery);
      if (delivered.length) {
        for (const [key, snapshot] of this.claudeDispatchSnapshots)
          if (snapshot.connectionId === attempt.connectionId)
            this.claudeDispatchSnapshots.delete(key);
        await Promise.all(
          delivered.map(async (id) => {
            const row = this.store.get(id, 'in')!;
            if (row.envelope.fromNode !== this.settings.value.nodeId)
              await this.network.receipt(row.envelope.fromNode, id, 'processed').catch(() => {});
            else this.scheduleSourceCleanup(id);
          }),
        );
      }
    }
    // As after any read: remaining unread messages are offered again, event driven.
    try {
      const owner = this.store.assertOwner(attempt.connectionId);
      this.adapters
        .get(owner.binding.adapterId)
        .afterRead?.(
          attempt.connectionId,
          this.store.history(owner.key, 0, 1, true, true).messages.length > 0,
        );
    } catch {
      // The binding moved on; its new owner is offered by its own lifecycle.
    }
    this.emit('change');
    trace(this.store.claudeDelivery(input.delivery)?.state ?? 'unknown');
    return { state: this.store.claudeDelivery(input.delivery)?.state ?? 'unknown' };
  }
  private async notifyDelivery(connectionId: string, delivered: Set<string>): Promise<Set<string>> {
    if (delivered.size)
      for (const [key, snapshot] of this.claudeDispatchSnapshots)
        if (snapshot.connectionId === connectionId) this.claudeDispatchSnapshots.delete(key);
    await Promise.all(
      [...delivered].map(async (id) => {
        const row = this.store.get(id, 'in')!;
        if (row.envelope.fromNode !== this.settings.value.nodeId)
          await this.network.receipt(row.envelope.fromNode, id, 'processed').catch(() => {});
        else this.scheduleSourceCleanup(id);
      }),
    );
    if (delivered.size) this.emit('change');
    return delivered;
  }
  async rememberOpenCodeV2Chat(profile: AdapterProfile, identity: OpenCodeV2Identity) {
    const fingerprint = identity.sessionFingerprint;
    if (
      !fingerprint ||
      !identity.bridge.registration.instanceCredential ||
      profile.instanceId !== identity.scope.bootId
    )
      return;
    identity.assertCurrent();
    if (profile.openCodeV2ChatFingerprint) {
      if (profile.openCodeV2ChatFingerprint !== fingerprint)
        throw new SendChatRequired(
          'send_chat_changed',
          'Reopen the previously connected OpenCode chat.',
        );
      return;
    }
    profile.openCodeV2ChatFingerprint = fingerprint;
    try {
      await this.settings.save();
    } catch (error) {
      if (profile.openCodeV2ChatFingerprint === fingerprint)
        delete profile.openCodeV2ChatFingerprint;
      throw error;
    }
  }
  openCodeV2SendOwner(identity: OpenCodeV2Identity) {
    identity.assertCurrent();
    // A restarted plugin can prove the original session independently of its process.
    // An older binding without that witness is usable only on its original boot.
    const candidates = this.settings.value.adapters.filter(
      (p) =>
        p.kind === 'opencode-v2' &&
        !p.released &&
        p.setupTargetId === identity.scope.targetId &&
        p.workspace === identity.bridge.registration.workspace &&
        p.sessionId === identity.sessionID &&
        this.store.bindingForChat('OpenCode v2', identity.sessionID, p.id),
    );
    if (candidates.length === 0)
      throw new SendChatRequired(
        'send_chat_unbound',
        'Connect this chat with the name chosen by its owner.',
      );
    const owners = candidates.filter((p) =>
      p.openCodeV2ChatFingerprint
        ? p.openCodeV2ChatFingerprint === identity.sessionFingerprint
        : p.instanceId === identity.scope.bootId,
    );
    if (owners.length !== 1)
      throw new SendChatRequired(
        'send_chat_unverified',
        'Connect this chat in its originally configured OpenCode instance to verify its saved binding.',
      );
    const profile = owners[0];
    if (
      profile.instanceId !== identity.scope.bootId &&
      !this.opencodeV2.isSoleRuntimeForLocation(identity)
    )
      throw new SendChatRequired(
        'send_chat_unverified',
        'Close the other OpenCode instance using this same workspace before restoring this chat.',
      );
    return { profile, binding: this.chatSender('OpenCode v2', identity.sessionID, profile) };
  }
  chatSender(client: string, chatId: string, profile: AdapterProfile | undefined) {
    const binding =
      profile && !profile.released && this.store.bindingForChat(client, chatId, profile.id);
    if (!binding)
      throw new SendChatRequired(
        'send_chat_unbound',
        'Call agent_connect with the name the owner chose for this chat. If no name was chosen, ask the owner for the name.',
      );
    return binding;
  }
  resolveReplyAddress(
    connectionId: string,
    address: {
      replyRef?: string;
      recipientNode?: string;
      recipientNickname?: string;
      replyTo?: string | null;
    },
  ): Pick<SendInput, 'recipientNode' | 'recipientNickname' | 'replyTo'> {
    const owner = this.store.assertOwner(connectionId);
    if (address.replyRef !== undefined) {
      if (
        address.recipientNode !== undefined ||
        address.recipientNickname !== undefined ||
        address.replyTo !== undefined
      )
        throw new Error('Use either replyRef or a full explicit reply address, not both');
      const ref = address.replyRef;
      if (!/^r[1-9a-z][0-9a-z]{0,10}$/.test(ref)) throw new Error('Invalid replyRef');
      const sequence = Number.parseInt(ref.slice(1), 36);
      if (!Number.isSafeInteger(sequence) || 'r' + sequence.toString(36) !== ref)
        throw new Error('Invalid replyRef');
      const original = this.store.incomingBySequence(owner.key, sequence)?.envelope;
      if (!original || original.toNode !== this.settings.value.nodeId)
        throw new Error('replyRef does not identify an incoming message for this agent');
      return {
        recipientNode: original.fromNode,
        recipientNickname: original.fromNickname,
        replyTo: original.id,
      };
    }
    if (!address.recipientNode || !address.recipientNickname)
      throw new Error('recipientNode and recipientNickname are required without replyRef');
    return {
      recipientNode: address.recipientNode,
      recipientNickname: address.recipientNickname,
      replyTo: address.replyTo,
    };
  }
  async send(
    args: SendInput & { connectionId: string },
    current?: () => void,
    onWriteAttempt?: (envelope: Envelope) => void,
  ): Promise<SendResult> {
    const before = this.store.assertOwner(args.connectionId);
    return this.sendFrom(
      before.nickname,
      args,
      () => {
        current?.();
        this.store.assertOwner(args.connectionId);
      },
      onWriteAttempt,
    );
  }
  private async sendFrom(
    nickname: string,
    args: SendInput,
    stillOwner: () => void = () => {},
    onWriteAttempt?: (envelope: Envelope) => void,
  ): Promise<SendResult> {
    if (!args.recipientNode)
      throw new Error('recipientNode is required; select an explicit node UUID from node_peers');
    const recipientNode = z.uuid().parse(args.recipientNode).toLowerCase(),
      local = recipientNode === this.settings.value.nodeId,
      replyTo = args.replyTo ? z.uuid().parse(args.replyTo) : null;
    if (!local && !this.settings.value.peers.some((p) => p.id === recipientNode))
      throw new Error('The remote node has not been configured by the user');
    const sourceKey = replyTo ? this.store.keyForNickname(nickname) : this.store.ensure(nickname);
    const checkReply = () => {
      if (replyTo) {
        const original = this.store.get(replyTo, 'in')?.envelope;
        if (
          !original ||
          original.toNode !== this.settings.value.nodeId ||
          this.store.messageOwnerKey(replyTo, 'in') !== sourceKey ||
          original.fromNode !== recipientNode ||
          nicknameKey(original.fromNickname) !== nicknameKey(args.recipientNickname)
        )
          throw new Error(
            'The reply address must match the sender of an incoming message for this agent',
          );
      }
    };
    checkReply();
    if (sourceKey === undefined) throw new Error('The source agent does not exist');
    const sourceStamp = this.store.sourceStampByKey(sourceKey);
    const recipientKey = local ? this.store.keyForNickname(args.recipientNickname) : undefined;
    const recipientIncarnation = this.store.sourceStampByKey(recipientKey).incarnation;
    const checkSource = () => {
      stillOwner();
      if (sourceStamp.connectionId) this.store.assertOwner(sourceStamp.connectionId);
      const current = this.store.sourceStampByKey(sourceKey);
      if (
        current.incarnation !== sourceStamp.incarnation ||
        current.generation !== sourceStamp.generation ||
        current.connectionId !== sourceStamp.connectionId
      )
        throw new Error('The source agent binding changed; this pending send was cancelled');
    };

    const id = args.id ? z.uuid().parse(args.id) : randomUUID();
    const envelope = await this.fileOperation(async () => {
      checkSource();
      if (this.store.clearedState(id, 'out'))
        throw new Error('This message ID belongs to cleared history. Use a new message ID');
      const snapshots = await Promise.allSettled(
        (args.files ?? []).map((file) =>
          this.snapshotAttachment(file, sourceStamp.connectionId, id),
        ),
      );
      const prepared = snapshots.flatMap((result) =>
        result.status === 'fulfilled' ? [result.value] : [],
      );
      const attachments = prepared.map(({ attachment }) => attachment);
      try {
        const failed = snapshots.find((result) => result.status === 'rejected');
        if (failed?.status === 'rejected') throw failed.reason;
        checkSource();
        checkReply();
        const existing = this.store.get(id, 'out');
        if (existing && this.store.messageOwnerKey(id, 'out') !== sourceKey)
          throw new Error('Duplicate ID with different content');
        if (
          !existing &&
          !replyTo &&
          recipientKey !== undefined &&
          this.store.sourceStampByKey(recipientKey).incarnation !== recipientIncarnation
        )
          throw new Error('The selected recipient agent changed');
        const envelope = envelopeSchema.parse({
          protocol: 2,
          id,
          fromNode: this.settings.value.nodeId,
          toNode: recipientNode,
          fromNickname: existing?.envelope.fromNickname ?? this.store.nicknameForKey(sourceKey),
          toNickname: args.recipientNickname,
          createdAt: existing?.envelope.createdAt ?? new Date().toISOString(),
          text: args.text,
          replyTo,
          attachments,
        });
        const sources = prepared.flatMap(({ source, attachment }) =>
          source ? [{ file: source, attachment }] : [],
        );
        const ordinaryIds = new Set(
          prepared.filter(({ source }) => !source).map(({ attachment }) => attachment.id),
        );
        const temporaryIds = [...new Set(sources.map(({ attachment }) => attachment.id))].filter(
          (fileId) => !ordinaryIds.has(fileId),
        );
        const saveProvenance = (direction: Message['direction']) => {
          if (direction === 'out' && sourceStamp.connectionId)
            this.store.attachments.bindSources(sourceStamp.connectionId, id, sources);
          this.store.attachments.recordRefs(id, direction, temporaryIds);
        };
        if (local) {
          const previous = this.store.get(id, 'in');
          onWriteAttempt?.(envelope);
          this.store.insertLocal(envelope, this.running, recipientKey, saveProvenance);
          if (
            this.running &&
            this.store.get(id, 'in')?.state === 'ready' &&
            (!previous || previous.state === 'received')
          )
            this.messageReady(envelope);
        } else {
          onWriteAttempt?.(envelope);
          this.store.insert(envelope, 'out', saveProvenance);
        }
        return envelope;
      } catch (error) {
        this.store.queueFileCleanup(randomUUID(), attachments);
        throw error;
      }
    });
    checkSource();
    if (!this.store.get(id, 'out')) throw new Error('The outgoing message was cleared');
    let peerSizeLimit = false;
    if (!local && this.running && this.store.get(id, 'out')?.state !== 'processed') {
      try {
        await this.network.message(envelope, this.store.attachments.temporaryIds(id, 'out'));
      } catch (error) {
        peerSizeLimit = error instanceof PeerAttachmentLimitError;
      }
    }
    checkSource();
    const current = this.store.get(id, 'out');
    if (!current) throw new Error('The outgoing message was cleared');
    this.emit('change');
    return {
      id,
      accepted: true,
      recipientNode,
      recipientNickname: envelope.toNickname,
      delivery: deliveryStatus(current.state),
      ...(peerSizeLimit && current.state === 'queued'
        ? { attachmentTransfer: 'peer_size_limit' as const }
        : {}),
    };
  }
  async receiveFile(connectionId: string, messageId: string, fileId: string): Promise<unknown> {
    return this.fileOperation(async () => {
      const owner = this.store.assertOwner(connectionId);
      const direction = (['in', 'out'] as const).find(
        (candidate) => this.store.messageOwnerKey(messageId, candidate) === owner.key,
      );
      const row = direction && this.store.get(messageId, direction);
      if (!row || row.state === 'received')
        throw new Error('The attachment does not belong to this agent or is not ready');
      if (
        row.direction === 'in' &&
        (this.store.claudeFenced(messageId) || this.store.deliveryFenced(messageId))
      )
        throw new Error('Delivery of this message to Claude Code is in progress or uncertain');
      const file = row.envelope.attachments.find((f) => f.id === fileId);
      if (!file) throw new Error('Attachment not found');
      const localPath = await this.materializeAttachment(messageId, file, row.direction);
      this.store.assertOwner(connectionId);
      if (
        row.direction === 'in' &&
        (this.store.claudeFenced(messageId) || this.store.deliveryFenced(messageId))
      )
        throw new Error('Delivery of this message to Claude Code is in progress or uncertain');
      if (this.store.get(messageId, row.direction)?.sequence !== row.sequence)
        throw new Error('The message was cleared');
      return { ...file, localPath };
    });
  }
  async withUserAttachment<T>(
    messageId: string,
    fileId: string,
    work: (file: Attachment, localPath: string, assertCurrent: () => void) => Promise<T>,
    direction?: Message['direction'],
  ): Promise<T> {
    return this.fileOperation(async () => {
      const row = this.store.get(messageId, direction),
        file = row?.envelope.attachments.find((file) => file.id === fileId);
      if (!row || row.state === 'received' || !file)
        throw new Error('Verified attachment not found');
      const assertCurrent = () => {
        if (this.store.get(messageId, row.direction)?.sequence !== row.sequence)
          throw new Error(
            'The attachment message was cleared. An already opened or copied external file cannot be recalled',
          );
      };
      const localPath = await this.materializeAttachment(messageId, file, row.direction);
      assertCurrent();
      const result = await work(file, localPath, assertCurrent);
      assertCurrent();
      return result;
    });
  }
  private async receive(peerId: string, frame: Frame): Promise<void> {
    if (frame.type === 'directory') {
      const link = this.network.states().find((state) => state.id === peerId);
      if (!link?.connected || !link.directorySupported)
        throw new Error('The directory does not belong to a negotiated peer connection');
      if (this.presence.receive(peerId, frame.snapshot)) {
        this.emit('change');
        this.mcp.notify({ source: 'application', type: 'directory_changed', nodeId: peerId });
      }
    } else if (frame.type === 'message') {
      await this.fileOperation(async () => {
        const envelope = frame.envelope;
        if (envelope.fromNode !== peerId || envelope.toNode !== this.settings.value.nodeId)
          throw new Error('The message route does not match the connection');
        this.store.insert(envelope, 'in', () =>
          this.store.attachments.recordRefs(envelope.id, 'in', frame.temporaryFileIds ?? []),
        );
        const state =
          this.store.get(envelope.id, 'in')?.state ?? this.store.clearedState(envelope.id, 'in');
        if (state === 'ready' || state === 'processed')
          await this.network.receipt(peerId, envelope.id, state);
      });
      void this.drainIncoming();
      this.emit('change');
    } else if (frame.type === 'receipt') {
      if (this.store.clearedState(frame.id, 'out')) return;
      const outgoing = this.store.get(frame.id, 'out');
      if (outgoing?.envelope.toNode !== peerId)
        throw new Error('The receipt does not belong to this sender');
      if (frame.state === 'received' && outgoing.envelope.attachments.length) return;
      this.store.receipt(frame.id, frame.state);
      if (frame.state === 'processed' && outgoing.state !== 'processed')
        this.scheduleSourceCleanup(frame.id);
      this.emit('change');
    } else if (frame.type === 'blob/read') {
      try {
        const row = this.store.get(frame.messageId, 'out'),
          file = row?.envelope.attachments.find((f) => f.id === frame.fileId);
        if (row?.direction !== 'out' || row.envelope.toNode !== peerId || !file)
          throw new Error('Invalid file request');
        const data = await this.fileOperation(async () => {
          if (!this.store.get(frame.messageId, 'out')) throw new Error('The message was cleared');
          const data = await this.files.chunk(file, frame.offset, frame.length);
          if (!this.store.get(frame.messageId, 'out')) throw new Error('The message was cleared');
          return data;
        });
        if (!this.store.get(frame.messageId, 'out')) throw new Error('The message was cleared');
        await this.network.send(peerId, { type: 'blob/result', requestId: frame.requestId, data });
      } catch {
        await this.network
          .send(peerId, {
            type: 'blob/error',
            requestId: frame.requestId,
            error: 'The attachment is unavailable',
          })
          .catch(() => {});
      }
    }
  }
  private async flush(peerId: string): Promise<void> {
    for (const row of this.store.pending('out'))
      if (row.envelope.toNode === peerId && this.store.get(row.envelope.id, 'out')) {
        try {
          await this.network.message(
            row.envelope,
            this.store.attachments.temporaryIds(row.envelope.id, 'out'),
          );
        } catch (error) {
          if (error instanceof PeerAttachmentLimitError) continue;
          break;
        }
      }
  }
  private drainIncoming(): Promise<void> {
    if (this.receiving) {
      this.receiveAgain = true;
      return this.receiving;
    }
    this.receiving = (async () => {
      do {
        this.receiveAgain = false;
        for (const row of this.store.pending('in')) {
          try {
            await this.fileOperation(async () => {
              if (!this.store.get(row.envelope.id, 'in')) return;
              const local = row.envelope.fromNode === this.settings.value.nodeId;
              for (const file of row.envelope.attachments) {
                if (local) {
                  if (!(await this.files.exists(file)))
                    throw new Error('The local attachment is damaged or unavailable');
                } else
                  await this.files.receive(file, (offset, length) =>
                    this.network.chunk(
                      row.envelope.fromNode,
                      row.envelope.id,
                      file.id,
                      offset,
                      length,
                    ),
                  );
              }
              if (!this.store.get(row.envelope.id, 'in')) return;
              this.store.ready(row.envelope.id);
              if (!local)
                await this.network
                  .receipt(row.envelope.fromNode, row.envelope.id, 'ready')
                  .catch(() => {});
              if (this.store.get(row.envelope.id, 'in')) this.messageReady(row.envelope);
            });
          } catch (e) {
            this.store.error(row.envelope.id, (e as Error).message);
            this.emit('change');
          }
        }
      } while (this.receiveAgain && this.running);
    })().finally(() => {
      this.receiving = null;
    });
    return this.receiving;
  }
  private messageReady(envelope: Envelope): void {
    let readAfterNative: InboxReadWaiter | undefined;
    const key = this.store.messageOwnerKey(envelope.id, 'in');
    const incoming = this.store.get(envelope.id, 'in');
    if (
      incoming?.state === 'ready' &&
      incoming.envelope.toNode === this.settings.value.nodeId &&
      key !== undefined
    ) {
      this.claudeDispatchSnapshots.delete(key);
      const binding = this.store.list().find((identity) => identity.key === key)?.binding;
      if (binding) {
        const waiter = this.pendingReads.get(binding.connectionId);
        if (waiter?.preferNative) {
          // A mailbox cursor follows ready order, which can differ from insertion order.
          if (!waiter.taking && this.store.history(key, waiter.after, 1, true).messages.length)
            readAfterNative = waiter;
        } else if (waiter && incoming.sequence > waiter.after) {
          waiter.taking = true;
          waiter.wake();
        }
        const adapter = this.adapters.get(binding.adapterId);
        if (adapter instanceof ClaudeCodeAdapter) adapter.messageReady(binding.connectionId);
      }
    }
    this.mcp.notify({
      source: 'application',
      type: 'message_ready',
      nickname: key === undefined ? envelope.toNickname : this.store.nicknameForKey(key),
      messageId: envelope.id,
    });
    this.emit('change');
    this.drainAdapters();
    if (readAfterNative && !readAfterNative.nativeSelected) {
      readAfterNative.taking = true;
      readAfterNative.wake();
    }
  }
  private claudeDispatchLifecycle(sessionId: string | undefined): string {
    const helper = sessionId ? this.claude.route(sessionId).helper : undefined;
    return JSON.stringify([
      sessionId,
      helper?.id,
      helper?.epoch,
      helper?.generation,
      helper?.nativeLeaseNonce,
      this.claude.wakeSink(sessionId)?.id,
    ]);
  }
  private claudeDispatchCandidate(
    key: string,
    binding: Binding,
    adapter: AgentAdapter,
    sessionId: string | undefined,
    eligible: (message: Message) => boolean,
  ): { row: Message; backlogUntil: number } | undefined {
    const lifecycle = this.claudeDispatchLifecycle(sessionId);
    const revision = adapter instanceof ClaudeCodeAdapter ? adapter.offerRevision : 0;
    let snapshot = this.claudeDispatchSnapshots.get(key);
    if (
      !snapshot ||
      snapshot.connectionId !== binding.connectionId ||
      snapshot.bindingGeneration !== binding.generation ||
      snapshot.adapterId !== binding.adapterId ||
      snapshot.adapter !== adapter ||
      snapshot.lifecycle !== lifecycle
    ) {
      let page = this.store.history(key, 0, 200, true);
      if (!page.messages.length) {
        this.claudeDispatchSnapshots.delete(key);
        return;
      }
      snapshot = {
        connectionId: binding.connectionId,
        bindingGeneration: binding.generation,
        adapterId: binding.adapterId,
        adapter,
        sessionId,
        lifecycle,
        revision,
        backlogUntil: 0,
        finalCursor: 0,
        page: [],
        index: 0,
        after: 0,
      };
      let selected = false;
      // Census the backlog once. Retain only the first eligible page for the
      // dispatch sweep; later coalesced offers reuse the same maximum.
      for (;;) {
        for (const [index, message] of page.messages.entries()) {
          const current = this.store.get(message.envelope.id, 'in');
          if (current?.state !== 'ready') continue;
          snapshot.backlogUntil = Math.max(snapshot.backlogUntil, current.sequence);
          if (!selected && eligible(message)) {
            selected = true;
            snapshot.page = page.messages;
            snapshot.index = index;
            snapshot.after = page.nextCursor;
          }
        }
        snapshot.finalCursor = page.nextCursor;
        if (!page.hasMore) break;
        page = this.store.history(key, page.nextCursor, 200, true);
      }
      if (!selected) snapshot.after = snapshot.finalCursor;
      this.claudeDispatchSnapshots.set(key, snapshot);
    } else if (snapshot.revision !== revision) {
      snapshot.revision = revision;
      snapshot.page = [];
      snapshot.index = 0;
      snapshot.after = 0;
    }
    for (;;) {
      while (snapshot.index < snapshot.page.length) {
        const row = snapshot.page[snapshot.index];
        if (this.store.get(row.envelope.id, 'in')?.state === 'ready' && eligible(row))
          return { row, backlogUntil: snapshot.backlogUntil };
        snapshot.index++;
      }
      if (snapshot.after >= snapshot.finalCursor) return;
      const page = this.store.history(key, snapshot.after, 200, true);
      snapshot.page = page.messages.filter((message) => message.sequence <= snapshot.finalCursor);
      snapshot.index = 0;
      if (page.nextCursor <= snapshot.after) {
        snapshot.after = snapshot.finalCursor;
        return;
      }
      snapshot.after = Math.min(page.nextCursor, snapshot.finalCursor);
    }
  }
  private observeCodexProjection(adapter: CodexQueueAdapter, attempt: DeliveryAttempt): void {
    const owner = attempt.meta.owner;
    const serviceEpoch = this.deliveryIncarnation;
    adapter.observeDelivery(
      attempt,
      () => {
        try {
          if (
            !this.running ||
            this.deliveryIncarnation !== serviceEpoch ||
            this.adapters.get(owner.adapterId) !== adapter
          )
            return false;
          this.store.assertDeliveryCurrent(attempt.id);
          return true;
        } catch {
          return false;
        }
      },
      () => {
        const delivered = this.store.completeCodexQueueDelivery(attempt);
        void this.notifyDelivery(owner.connectionId, delivered)
          .then(() => {
            this.emit('change');
            this.drainAdapters();
          })
          .catch(() => {});
      },
    );
  }

  private wakeCodexConfirmation(challenge: CodexRecoveryChallenge): void {
    if (
      !this.integrationOptions.wakeCodexChat ||
      challenge.state !== 'pending' ||
      challenge.expires <= Date.now()
    )
      return;
    // A desktop launch can race the queue acknowledgement. Recheck that same row once
    // its witness is available, without submitting the challenge again.
    challenge.launchObserved = true;
    const offer = challenge.offer;
    if (!offer || offer.state === 'dispatched' || challenge.launchWake) return;
    const { target } = challenge;
    const current = () => {
      if (
        !this.integrationsReady ||
        this.codexRecovery.get(target.threadId) !== challenge ||
        challenge.state !== 'pending' ||
        challenge.expires <= Date.now()
      )
        return false;
      this.assertCodexRecoveryTarget(target);
      return true;
    };
    const adapter = this.codexRecoveryAdapter(target);
    challenge.launchWake = adapter
      .observeConfirmation(offer.witness, current)
      .then(() => {})
      .finally(async () => {
        await adapter.stop();
        this.codexRecoveryAdapters.delete(adapter);
        challenge.launchWake = undefined;
      });
  }

  desktopChatGptLaunched(): void {
    if (!this.integrationsReady) return;
    for (const challenge of this.codexRecovery.values()) this.wakeCodexConfirmation(challenge);
    for (const profile of this.settings.value.adapters) {
      if (profile.kind !== 'codex-desktop') continue;
      const adapter = this.adapters.get(profile.id);
      this.codexMigrationHead.delete(adapter);
      if (adapter instanceof CodexQueueAdapter) adapter.desktopLaunched();
    }
    this.drainAdapters();
  }

  private drainAdapters(adapterWake = false): void {
    if (!this.running) return;
    for (const event of this.store.pendingSystemEvents()) {
      const key = 'system:' + event.id;
      const adapter = this.adapters.get(event.binding.adapterId);
      if (this.dispatching.has(key) || !adapter.status().capabilities.wakeIdle) continue;
      this.dispatching.add(key);
      const job = (async () => {
        const replaySafe = adapter.wakeOnly;
        this.store.systemDispatch(event.id, replaySafe ? 'offering' : 'dispatching');
        try {
          const result = await adapter.deliver({
            nickname: event.nickname,
            binding: event.binding,
            messageId: 'system:' + event.id,
            systemEvent: event,
          });
          this.store.systemDispatch(event.id, result.state, result.error ?? null);
        } catch (e) {
          this.store.systemDispatch(
            event.id,
            replaySafe ? 'failed' : 'uncertain',
            (e as Error).message,
          );
        } finally {
          this.dispatching.delete(key);
          this.emit('change');
        }
      })();
      this.jobs.add(job);
      void job.finally(() => this.jobs.delete(job));
    }
    const identities = this.store.boundMailboxes();
    const active = new Map(identities.map((identity) => [identity.key, identity.binding]));
    for (const [key, snapshot] of this.claudeDispatchSnapshots) {
      const binding = active.get(key);
      if (
        !binding ||
        binding.connectionId !== snapshot.connectionId ||
        binding.generation !== snapshot.bindingGeneration ||
        binding.adapterId !== snapshot.adapterId ||
        this.settings.value.adapters.find((profile) => profile.id === binding.adapterId)?.kind !==
          'claude-code' ||
        this.adapters.get(binding.adapterId) !== snapshot.adapter
      )
        this.claudeDispatchSnapshots.delete(key);
    }
    for (const identity of identities) {
      const binding = identity.binding,
        dispatchKey = identity.key + ':' + identity.binding.connectionId,
        adapter = this.adapters.get(binding.adapterId);
      const waiter = this.pendingReads.get(binding.connectionId);
      if (waiter?.taking) continue;
      if (this.dispatching.has(dispatchKey)) {
        if (adapterWake) this.adapterRedrain.add(dispatchKey);
        continue;
      }
      const status = adapter.status();
      if (!status.capabilities.wakeIdle) {
        // An old Desktop binding may still point at the retired IPC endpoint.
        // Probe the same saved chat on demand, with all transfer/receipt guards.
        if (
          this.integrationOptions.wakeCodexChat &&
          this.integrationsReady &&
          identity.unread &&
          binding.client === 'Codex' &&
          !(adapter instanceof CodexQueueAdapter) &&
          status.state === 'error'
        ) {
          const profile = this.settings.value.adapters.find(
            (item) => item.id === binding.adapterId,
          );
          const head = this.store.history(identity.key, 0, 1, true, true).messages[0]?.envelope.id;
          if (
            profile?.kind === 'codex-desktop' &&
            profile.threadId === binding.chatId &&
            head &&
            this.codexMigrationHead.get(adapter) !== head
          ) {
            this.codexMigrationHead.set(adapter, head);
            const job = this.codexQueueCanRecover(profile)
              .then(async (available) => {
                if (available)
                  await this.reconnectCodexQueue(identity.nickname, binding.connectionId, profile);
              })
              .catch(() => {});
            this.jobs.add(job);
            void job.finally(() => this.jobs.delete(job));
          }
        }
        continue;
      }
      if (
        adapter instanceof CodexQueueAdapter &&
        this.restoredCodexProjections.get(adapter) !== binding.connectionId
      ) {
        this.restoredCodexProjections.set(adapter, binding.connectionId);
        for (const attempt of this.store.pendingCodexQueueDeliveries(binding.connectionId))
          this.observeCodexProjection(adapter, attempt);
      }
      if (!identity.unread && !(adapter instanceof ClaudeCodeAdapter)) continue;
      if (adapter instanceof ClaudeCodeAdapter && !adapter.nativeIncomingAvailable) {
        // No content stream can take this mailbox. A bounded private lookup
        // records waiting without materializing files or censusing the backlog.
        const id = this.store.claudeIncomingIds(identity.key, 1)[0];
        if (id)
          this.store.dispatch(
            id,
            binding.connectionId,
            'waiting',
            'The native incoming-message mod is unavailable; reconnect NCF in this exact chat',
          );
        continue;
      }
      const eligible = (message: Message) => {
        // Content held by a Claude Code delivery is never admitted elsewhere.
        if (this.store.claudeFenced(message.envelope.id)) return false;
        const previous = this.store.dispatchState(message.envelope.id);
        // Possible content admission belongs to the message, not the current
        // connection. A transfer cannot erase that uncertainty or overtake an
        // old release. If it is still running, revisit after its real outcome.
        if (previous && ['dispatching', 'uncertain'].includes(previous.state)) {
          const priorKey = identity.key + ':' + previous.connectionId;
          if (this.dispatching.has(priorKey)) this.adapterRedrain.add(priorKey);
          return false;
        }
        return (
          !previous ||
          previous.connectionId !== binding.connectionId ||
          ['waiting', 'failed', 'admitted'].includes(previous.state) ||
          (previous.state === 'offered' && !adapter.offerCurrent?.(message.envelope.id))
        );
      };
      let ready: Message[] = [];
      let selected: Message | undefined;
      let claudeBacklogUntil: number | undefined;
      if (status.kind === 'claude-code') {
        const candidate = this.claudeDispatchCandidate(
          identity.key,
          binding,
          adapter,
          this.settings.value.adapters.find((profile) => profile.id === binding.adapterId)
            ?.sessionId,
          eligible,
        );
        selected = candidate?.row;
        claudeBacklogUntil = candidate?.backlogUntil;
      } else {
        this.claudeDispatchSnapshots.delete(identity.key);
        ready = this.store.history(identity.key, 0, 200, true).messages;
        selected = ready.find(eligible);
      }
      const row = selected;
      if (!row) continue;
      const snapshot = this.claudeDispatchSnapshots.get(identity.key);
      this.dispatching.add(dispatchKey);
      const job = (async () => {
        let admitted = false,
          offered = false,
          submitting = false;
        let attempt: DeliveryAttempt | undefined;
        let nativeRead: InboxReadWaiter | undefined;
        const serviceEpoch = this.deliveryIncarnation;
        let transportEpoch = this.nativeTransports.get(adapter);
        if (!transportEpoch) {
          transportEpoch = randomUUID();
          this.nativeTransports.set(adapter, transportEpoch);
        }
        const currentDelivery = () => {
          if (
            !this.running ||
            serviceEpoch !== this.deliveryIncarnation ||
            this.adapters.get(binding.adapterId) !== adapter
          )
            throw new Error('The native delivery lifecycle changed');
          if (attempt) this.store.assertDeliveryCurrent(attempt.id);
          else this.store.assertOwner(binding.connectionId);
        };
        try {
          this.store.assertOwner(binding.connectionId);
          if (adapter.wakeOnly)
            this.store.dispatch(row.envelope.id, binding.connectionId, 'offering');
          else
            attempt = this.store.reserveDelivery({
              connectionId: binding.connectionId,
              ids: [row.envelope.id],
              transport: 'native',
              lifecycle: { service: serviceEpoch, transport: transportEpoch! },
            });
          // Native ownership starts at reservation, before preparing attachments.
          if (
            attempt &&
            status.kind === 'codex-desktop' &&
            waiter?.preferNative &&
            !waiter.nativeSelected &&
            row.sequence > waiter.after
          ) {
            waiter.nativeSelected = true;
            nativeRead = waiter;
          }
          const files = await this.fileOperation(() =>
            allFileResults(
              row.envelope.attachments.map(async (file) => ({
                ...file,
                localPath: await this.materializeAttachment(row.envelope.id, file),
              })),
            ),
          );
          this.store.assertOwner(binding.connectionId);
          if (this.store.claudeFenced(row.envelope.id))
            throw new Error(
              'Message delivery is in progress or uncertain; content is not repeated',
            );
          if (!this.store.get(row.envelope.id, 'in')) throw new Error('The message was cleared');
          currentDelivery();
          if (attempt && !(adapter as AgentAdapter).contentGate) {
            // An uninstrumented legacy adapter has no proved release boundary.
            this.store.sealDelivery(attempt.id, null);
            this.store.issueDelivery(attempt.id);
            submitting = true;
          }
          const currentRow = this.store.get(row.envelope.id, 'in')!;
          const replyRef = 'r' + currentRow.sequence.toString(36);
          const result = await adapter.deliver({
            deliveryAttempt: attempt,
            onHostAccepted:
              attempt && adapter instanceof OpenCodeV2Adapter
                ? () => {
                    currentDelivery();
                    const saved = this.store.deliveryAttempt(attempt!.id);
                    if (!saved.meta.host || !saved.meta.payloadHash)
                      throw new Error('V2_HOST_WITNESS_UNAVAILABLE');
                    this.store.acceptOpenCodeV2Delivery(
                      saved.id,
                      saved.meta.host,
                      saved.meta.payloadHash,
                    );
                  }
                : undefined,
            onNativeProjected:
              attempt && adapter instanceof OpenCodeV2Adapter
                ? (witness) => {
                    currentDelivery();
                    const delivered = this.store.completeOpenCodeV2Delivery(
                      attempt!.id,
                      attempt!.meta.lifecycle,
                      witness.host,
                      witness.payloadHash,
                    );
                    void this.notifyDelivery(binding.connectionId, delivered)
                      .then(() => {
                        this.emit('change');
                        this.drainAdapters();
                      })
                      .catch(() => {});
                  }
                : undefined,
            beforeRelease: attempt
              ? (representation, host) => {
                  currentDelivery();
                  if (submitting) throw new Error('The native body was already released');
                  this.store.sealDelivery(attempt!.id, contentHash(representation), host);
                  this.store.issueDelivery(attempt!.id);
                  submitting = true;
                }
              : undefined,
            nickname: identity.nickname,
            binding,
            messageId: row.envelope.id,
            replyRef,
            sequence: currentRow.sequence,
            backlogUntil:
              claudeBacklogUntil ??
              Math.max(
                ...ready.map((message) => this.store.get(message.envelope.id, 'in')?.sequence ?? 0),
              ),
            message: {
              fromNode: row.envelope.fromNode,
              fromNickname: row.envelope.fromNickname,
              text: row.envelope.text,
              files,
            },
            presentMessage: this.presentMessage(row.envelope, files, replyRef),
            isCurrent: () => {
              try {
                currentDelivery();
                return (
                  !this.store.claudeFenced(row.envelope.id) &&
                  this.store.get(row.envelope.id, 'in')?.state === 'ready'
                );
              } catch {
                return false;
              }
            },
          });
          // Some native adapters observe revocation only after the host has
          // admitted the body. Losing the old owner cannot prove no release.
          if (result.state === 'revoked' && !adapter.wakeOnly)
            this.store.assertOwner(binding.connectionId);
          if (
            snapshot &&
            this.claudeDispatchSnapshots.get(identity.key) !== snapshot &&
            adapter instanceof ClaudeCodeAdapter &&
            // Native admission captures a fresh bounded node-owned page. Its
            // commit resets coverage before offering remaining IDs; an older
            // offer snapshot must not fabricate another ready arrival.
            this.claude.wakeSink(adapter.profile.sessionId)?.nativeIncoming !== 1
          ) {
            const current = this.store
              .list()
              .find((candidate) => candidate.key === identity.key)?.binding;
            if (
              current?.connectionId === binding.connectionId &&
              current.generation === binding.generation &&
              current.adapterId === binding.adapterId
            )
              adapter.messageReady(binding.connectionId);
          }
          if (result.state === 'admitted' && adapter.wakeOnly)
            throw new Error('A wake-only adapter cannot record message receipt');
          if (result.state === 'admitted') {
            if (!attempt || !submitting) {
              if (attempt) this.store.uncertainDelivery(attempt.id);
              throw new Error('The adapter did not establish its content release gate');
            }
            currentDelivery();
            const delivered = this.store.completeDelivery(attempt.id, attempt.meta.lifecycle);
            await this.notifyDelivery(binding.connectionId, delivered);
            admitted = true;
          } else {
            if (attempt) {
              if (!submitting) this.store.cancelDelivery(attempt.id);
              else if (adapter instanceof OpenCodeV2Adapter && result.definiteNoBody)
                this.store.cancelDelivery(attempt.id, true);
              else if (!(adapter instanceof CodexQueueAdapter && result.state === 'queued'))
                this.store.uncertainDelivery(attempt.id);
            }
            // Wake-only offers may coexist with a completed explicit read.
            if (adapter.wakeOnly && this.store.get(row.envelope.id, 'in')?.state === 'ready')
              this.store.dispatch(
                row.envelope.id,
                binding.connectionId,
                result.state,
                result.error ?? null,
              );
            offered = result.state === 'offered';
          }
        } catch (e) {
          if (attempt) {
            try {
              const phase = this.store.deliveryAttempt(attempt.id).meta.phase;
              if (!['committed', 'cancelled', 'uncertain'].includes(phase)) {
                if (submitting) this.store.uncertainDelivery(attempt.id);
                else this.store.cancelDelivery(attempt.id);
              }
            } catch {
              /* Exact CAS never recreates a cleared/replaced attempt. */
            }
          } else if (this.store.claudeFenced(row.envelope.id))
            this.store.error(
              row.envelope.id,
              'Message delivery is in progress or uncertain; content is not repeated',
            );
          else
            this.store.dispatch(
              row.envelope.id,
              binding.connectionId,
              submitting && !adapter.wakeOnly ? 'uncertain' : 'failed',
              (e as Error).message,
            );
        } finally {
          if (submitting && attempt && adapter instanceof CodexQueueAdapter) {
            try {
              const saved = this.store.deliveryAttempt(attempt.id);
              if (saved.meta.phase === 'issued' || saved.meta.phase === 'uncertain')
                this.observeCodexProjection(adapter, saved);
            } catch {
              // A concurrent clear or replacement can remove the attempt.
            }
          }
          if (nativeRead && this.pendingReads.get(binding.connectionId) === nativeRead) {
            // A queued submission may project only after the tool call returns.
            // Only a failure before release can hand its content back to MCP.
            nativeRead.nativeSelected = submitting;
            nativeRead.taking = !submitting;
            nativeRead.wake();
          }
          this.dispatching.delete(dispatchKey);
          const redrain = this.adapterRedrain.delete(dispatchKey);
          this.emit('change');
          if (admitted || offered || redrain) this.drainAdapters();
        }
      })();
      this.jobs.add(job);
      void job.finally(() => this.jobs.delete(job));
    }
  }
  codexSendCommand() {
    const script = fileURLToPath(
      new URL('../integrations/codex-send-hook.' + this.integrationExtension, import.meta.url),
    );
    const runtimeArgs =
      this.integrationExtension === 'ts' ? ['--import', import.meta.resolve('tsx')] : [];
    const args = [
      process.execPath,
      ...runtimeArgs,
      script,
      path.join(this.directory, 'Integrations'),
    ];
    if (process.platform === 'win32') {
      const command =
        "$env:ELECTRON_RUN_AS_NODE='1'; $OutputEncoding=[System.Text.UTF8Encoding]::new($false); [Console]::OutputEncoding=$OutputEncoding; [Console]::InputEncoding=$OutputEncoding; [Console]::In.ReadToEnd() | & " +
        args.map((s) => quote(s, 'win32')).join(' ') +
        '; exit $LASTEXITCODE';
      return (
        'powershell.exe -NoProfile -NonInteractive -EncodedCommand ' +
        Buffer.from(command, 'utf16le').toString('base64')
      );
    }
    return 'ELECTRON_RUN_AS_NODE=1 ' + args.map((s) => quote(s, process.platform)).join(' ');
  }
  clientInstructions(client: McpSetupClient) {
    const nodeFile = path.join(this.directory, 'Integrations', 'node.json');
    const cursorBridge = fileURLToPath(
      new URL('../integrations/cursor.' + this.integrationExtension, import.meta.url),
    );
    const cursorHook = fileURLToPath(
      new URL('../integrations/cursor-hook.' + this.integrationExtension, import.meta.url),
    );
    const cursorPlugin = cursorIntegration({
      executable: process.execPath,
      bridge: cursorBridge,
      hook: cursorHook,
      nodeFile,
      platform: process.platform,
    });
    const commonCursorConfiguration = JSON.parse(cursorPlugin.configuration) as {
      mcpServers: { ncf_agent_interconnect: { env: Record<string, string> } };
    };
    Object.assign(commonCursorConfiguration.mcpServers.ncf_agent_interconnect.env, {
      AIONUI_BASE_URL: '${env:AIONUI_BASE_URL}',
      AIONUI_USER_ID: '${env:AIONUI_USER_ID}',
      AIONUI_CONVERSATION_ID: '${env:AIONUI_CONVERSATION_ID}',
      AIONUI_RUNTIME_TOKEN: '${env:AIONUI_RUNTIME_TOKEN}',
    });
    const commonConfiguration = JSON.stringify(commonCursorConfiguration, null, 2);
    return mcpInstructions(
      this.snapshot().mcpUrl,
      this.settings.value.localToken,
      client,
      pathToFileURL(this.openCodePlugin).href,
      commonConfiguration,
      { ...cursorPlugin, configuration: commonConfiguration },
      this.claudePluginRoot,
      this.codexSendCommand(),
      this.settings.value.codexTransportToken,
      client === 'codex' ? this.messageDisplayContext().locale : undefined,
    );
  }
  async userCall(
    method: string,
    raw: unknown = {},
    context: { requesterSession?: string } = {},
  ): Promise<unknown> {
    if (method === 'aionUiStatus') {
      const status = this.aionui.status();
      const current = status.state === 'paired' ? this.aionui.current().id : undefined;
      const bridgeConnected =
        !!current &&
        this.store.list().some((agent) => {
          const binding = agent.binding;
          const profile = this.settings.value.adapters.find((a) => a.id === binding?.adapterId);
          return (
            !!binding &&
            profile?.kind === 'aionui' &&
            profile.aionConnectionId === current &&
            this.adapters
              .states()
              .some((adapter) => adapter.id === profile.id && adapter.state === 'ready') &&
            this.presence.isOnline(binding.connectionId)
          );
        });
      return { ...status, bridgeConnected };
    }
    if (method === 'aionUiPair') return this.aionui.pair(raw);
    if (method === 'aionUiCancelPair') {
      this.aionui.cancelPair();
      return { cancelled: true };
    }
    if (method === 'aionUiDisconnect') return this.aionui.disconnect();
    if (method === 'aionUiInstructions') {
      const result: AionUiSetupInstructions = {
        testPrompt: 'Connect as agent <a name you choose>.',
      };
      return result;
    }
    if (method === 'snapshot') return this.snapshot({ lanDiscovery: true });
    if (method === 'startLanSearch') {
      z.object({}).strict().parse(raw);
      return { started: await this.startLanSearch() };
    }
    if (method === 'stopLanSearch') {
      z.object({}).strict().parse(raw);
      this.lanSearchRequest++;
      this.lanSearch?.stopSearch();
      return { stopped: true };
    }
    if (method === 'ackLanSearch') {
      const { keys } = z
        .object({
          keys: z.array(z.string().min(1).max(128)).max(lanSearchLimits.entries),
        })
        .strict()
        .parse(raw);
      this.lanSearch?.acknowledge(keys);
      return { acknowledged: true };
    }
    if (method === 'clearAgents')
      return this.clearAgents(raw as AgentClearInput, {
        channel: 'interface',
        session: context.requesterSession ?? 'local-interface',
      });
    if (method === 'saveAttachmentLimit') {
      const { limitMiB } = z.object({ limitMiB: attachmentLimitSchema }).strict().parse(raw);
      await this.transition(async () => {
        await this.settings.saveAttachmentLimit(limitMiB);
        this.emit('change');
      });
      return { saved: true };
    }
    if (method === 'receivedAttachmentUsage') {
      z.strictObject({}).parse(raw);
      return this.receivedAttachmentUsage();
    }
    if (method === 'removeReceivedAttachments')
      return this.removeReceivedAttachments(removeReceivedAttachmentsSchema.parse(raw));
    if (method === 'chatHistory') {
      const { nickname, incarnation, before, limit, attachmentsOnly } = z
        .object({
          nickname: nicknameSchema,
          incarnation: z.uuid().optional(),
          before: z.number().int().positive().optional(),
          attachmentsOnly: z.boolean().optional(),
          limit: z.number().int().min(1).max(200).default(100),
        })
        .strict()
        .parse(raw);
      const key = this.store.keyForNickname(nickname);
      if (incarnation && this.store.sourceStampByKey(key).incarnation !== incarnation)
        throw new Error('The selected agent changed');
      const page = this.store.chatHistory(key ?? '', before, limit, attachmentsOnly);
      return {
        ...page,
        messages: page.messages.map((row) => this.withUnavailableAttachments(row)),
      };
    }
    if (method === 'history') {
      const { nickname, after, limit, incarnation } = z
        .object({
          nickname: nicknameSchema,
          incarnation: z.uuid().optional(),
          after: z.number().int().min(0).default(0),
          limit: z.number().int().min(1).max(200).default(100),
        })
        .parse(raw);
      const key = this.store.keyForNickname(nickname);
      if (incarnation && this.store.sourceStampByKey(key).incarnation !== incarnation)
        throw new Error('The selected agent changed');
      const page = this.store.history(key ?? '', after, limit);
      return {
        ...page,
        messages: page.messages.map((row) => this.withUnavailableAttachments(row)),
      };
    }
    if (method === 'instructions') {
      const { client } = z.object({ client: z.enum(['cursor', 'opencode', 'codex']) }).parse(raw);
      return mcpInstructions(
        this.snapshot().mcpUrl,
        this.settings.value.localToken,
        client,
        pathToFileURL(this.openCodePlugin).href,
      );
    }
    if (method === 'accessCode') {
      if (!this.running) throw new Error('Start the node first');
      return this.network.accessCode();
    }
    if (method === 'requestPeerApproval') {
      const { id, address, expectedNodeId } = z
        .object({
          id: z.uuid(),
          address: z.string().min(1).max(1000),
          expectedNodeId: z.uuid().optional(),
        })
        .strict()
        .parse(raw);
      if (!this.running) throw new Error('Start the node first');
      return this.network.requestApproval(id, address, expectedNodeId);
    }
    if (method === 'peerApprovalProgress' || method === 'cancelPeerApproval') {
      const { id } = z.object({ id: z.uuid() }).strict().parse(raw);
      if (method === 'cancelPeerApproval') return { canceled: this.network.cancelApproval(id) };
      return this.network.approvalProgress(id);
    }
    if (method === 'removePeer') {
      const { nodeId, token } = z
        .object({ nodeId: z.uuid(), token: z.string().regex(/^[a-f0-9]{64}$/) })
        .strict()
        .parse(raw);
      await this.transition(() => this.network.removePeer(nodeId, token));
      return { removed: true };
    }
    if (method === 'connectPeer') {
      const args = z
        .object({
          address: z.string().min(1).max(1000),
          code: z.string().max(30000),
          expectedNodeId: z.uuid().optional(),
        })
        .strict()
        .parse(raw);
      const peer = await this.network.join(args.address, args.code, args.expectedNodeId);
      return { id: peer.id, label: peer.label };
    }
    if (method === 'renameAgent') {
      const input = z
        .object({
          key: z.string().min(1).max(512),
          incarnation: z.uuid(),
          currentNickname: nicknameSchema,
          nickname: nicknameSchema,
        })
        .strict()
        .parse(raw);
      return { status: this.renameAgent(input) };
    }
    if (method === 'registerAgent') {
      const { nickname } = z.object({ nickname: nicknameSchema }).parse(raw);
      const key = this.store.ensure(nickname);
      const identity = this.store.list().find((c) => c.key === key)!;
      this.emit('change');
      return { nickname: identity.nickname };
    }
    if (method === 'saveNode') {
      const input = z
        .object({
          nodeLabel: z.string().min(1).max(120),
          listenHost: z.string().optional(),
          networkExclusions: networkExclusionsSchema.optional(),
        })
        .strict()
        .parse(raw);
      await this.transition(async () => {
        if (input.listenHost !== undefined && !localAddresses().includes(input.listenHost))
          throw new Error('Choose a local IP address');
        const renamed = input.nodeLabel !== this.settings.value.nodeLabel;
        const previous = {
          nodeLabel: this.settings.value.nodeLabel,
          listenHost: this.settings.value.listenHost,
          networkExclusions: this.settings.value.networkExclusions,
        };
        Object.assign(this.settings.value, input);
        try {
          await this.settings.save();
        } catch (error) {
          Object.assign(this.settings.value, previous);
          throw error;
        }
        await this.network.refreshInterfaces();
        if (renamed) await this.network.publishIdentity(input.nodeLabel);
        this.lanSearch?.updateLocal(this.localLanNode());
        if (renamed)
          this.mcp.notify({
            source: 'application',
            type: 'directory_changed',
            nodeId: this.settings.value.nodeId,
          });
        this.emit('change');
      });
      return { saved: true };
    }
    if (method === 'stop') {
      await this.stop();
      return { running: false };
    }
    if (method === 'start') {
      await this.start();
      return { running: true };
    }
    if (method === 'send') {
      const args = z
        .object({
          nickname: nicknameSchema,
          sourceIncarnation: z.uuid().optional(),
          recipientNode: z.uuid(),
          recipientNickname: nicknameSchema,
          text: z.string().min(1).max(65536),
          files: z.array(z.string()).max(16).default([]),
        })
        .strict()
        .parse(raw);
      if (
        args.sourceIncarnation &&
        this.store.sourceStamp(args.nickname).incarnation !== args.sourceIncarnation
      )
        throw new Error('The selected source agent changed');
      return this.sendFrom(args.nickname, args);
    }
    if (method === 'exportRoots') {
      const folder = z.string().min(1);
      const folders = z.array(folder).max(32);
      const edit = z
        .union([
          z.object({ roots: folders }).strict(),
          z.object({ add: folders }).strict(),
          z.object({ remove: folder }).strict(),
        ])
        .parse(raw);
      await this.transition(async () => {
        const previous = this.settings.value.exportRoots;
        let roots: string[];
        if ('remove' in edit) {
          roots = previous.filter((root) => root !== edit.remove);
          if (roots.length === previous.length) return;
        } else {
          const selected = 'add' in edit ? edit.add : edit.roots;
          roots =
            'add' in edit ? folders.parse([...new Set([...previous, ...selected])]) : selected;
          for (const root of selected) await mkdir(root, { recursive: true, mode: 0o700 });
        }
        await this.settings.saveExportRoots(roots);
        this.files.exportRoots = this.settings.value.exportRoots;
        this.emit('change');
      });
      return { saved: true };
    }
    throw new Error('Unknown interface operation');
  }
  stop(): Promise<void> {
    return this.transition(() => this.stopNow());
  }
  private async stopNow(): Promise<void> {
    if (!this.running) return;
    this.running = false;
    this.deliveryIncarnation = randomUUID();
    this.mcp.invalidate();
    this.nativeIncoming.observe();
    this.claudeDispatchSnapshots.clear();
    clearTimeout(this.directoryPublish);
    this.directoryPublish = undefined;
    this.acceptingIntegrations = false;
    this.opencodeV2.close();
    this.contexts.clear();
    this.codexSends.clear();
    this.claudeContextLeases.clear();
    this.codexRecovery.clear();
    await Promise.allSettled([...this.codexRecoveryAdapters].map((adapter) => adapter.stop()));
    await this.adapterSetup;
    this.store.invalidateClearRequests();
    if (this.lanSearch) await this.stopLanDiscovery();
    await this.adapters.close();
    await this.network.close();
    await this.receiving;
    await Promise.all([...this.jobs]);
    this.adapterRedrain.clear();
    await this.claude.close();
    await this.mcp.close();
    this.emit('change');
  }
  close(): Promise<void> {
    if (!this.closing)
      this.closing = (async () => {
        await this.stop();
        await Promise.allSettled([...this.fileJobs]);
        await this.cleaningFiles;
        await this.aionui.close();
        this.store.close();
      })();
    return this.closing;
  }
}

// A failed file must not release its lease while sibling operations still write copies.
async function allFileResults<T>(operations: Promise<T>[]): Promise<T[]> {
  const results = await Promise.allSettled(operations);
  const failed = results.find((result) => result.status === 'rejected');
  if (failed?.status === 'rejected') throw failed.reason;
  return results.map((result) => (result as PromiseFulfilledResult<T>).value);
}
