import type { PairApprovalDecision } from './pairing-approval.js';
import type { AttachmentLimit } from './attachment-limit.js';
import type { NetworkInterfaceExclusion, NetworkInterfaceStatus } from './network-interfaces.js';
import { z } from 'zod';
import type { LanDiscoverySnapshot } from './lan-discovery.js';
import type { LanSearchSnapshot } from './lan-search.js';

export const cursorRetryPending =
  'Cursor did not confirm receipt. NCF will retry once when this chat is ready.';
export const cursorRetryExhausted =
  'Cursor did not confirm the retry. Automatic retries have stopped.';

export const nicknameSchema = z
  .string()
  .min(1)
  .max(120)
  .refine(
    (s) => s === s.trim() && !/[\x00-\x1f\x7f]/.test(s),
    'Agent names must not contain control characters or leading or trailing spaces',
  );
export const nicknameKey = (nickname: string): string =>
  nicknameSchema
    .parse(nickname)
    .normalize('NFC')
    .toLowerCase()
    .replace(/\u03c2/g, '\u03c3')
    .replace(/ß/g, 'ss');
export const agentApplicationSchema = z.enum([
  'cursor-hook',
  'opencode-http',
  'opencode-v2',
  'codex-desktop',
  'aionui',
  'claude-code',
]);
export type AgentApplicationId = z.infer<typeof agentApplicationSchema>;

export const directoryAgentSchema = z
  .object({
    nickname: nicknameSchema,
    availability: z.enum(['online', 'unknown']),
    delivery: z.enum(['mcp', 'automatic', 'unknown']),
    application: agentApplicationSchema.optional(),
  })
  .strict();
export const directorySnapshotSchema = z
  .object({
    epoch: z.uuid(),
    revision: z.number().int().nonnegative(),
    agents: z.array(directoryAgentSchema).max(1000),
    total: z.number().int().nonnegative(),
  })
  .strict()
  .refine((value) => value.total >= value.agents.length, 'Invalid directory count');
export type DirectoryAgent = z.infer<typeof directoryAgentSchema>;
export type DirectorySnapshot = z.infer<typeof directorySnapshotSchema>;
export interface AgentDirectory {
  nodeId: string;
  nodeLabel: string;
  local: boolean;
  state: 'ready' | 'syncing' | 'unsupported' | 'offline';
  epoch: string | null;
  revision: number | null;
  updatedAt: string | null;
  total: number;
  truncated: boolean;
  agents: DirectoryAgent[];
}
export interface NicknameConflict {
  code: 'nickname_on_remote_node';
  nodeId: string;
  nodeLabel: string;
  nickname: string;
  availability: DirectoryAgent['availability'];
}
export const attachmentSchema = z
  .object({
    id: z.string().regex(/^[a-f0-9]{64}$/),
    name: z
      .string()
      .min(1)
      .max(255)
      .refine((v) => !/[\\/\x00-\x1f]/.test(v)),
    size: z.number().int().min(0),
  })
  .strict();
export type Attachment = z.infer<typeof attachmentSchema>;
export const envelopeSchema = z
  .object({
    protocol: z.literal(2),
    id: z.uuid(),
    fromNode: z.uuid(),
    toNode: z.uuid(),
    notification: z.literal(true).optional(),
    fromNickname: nicknameSchema,
    toNickname: nicknameSchema,
    createdAt: z.iso.datetime(),
    text: z.string().min(1).max(65536),
    replyTo: z.uuid().nullable(),
    attachments: z.array(attachmentSchema).max(16),
  })
  .strict()
  .refine(
    (e) =>
      !e.notification ||
      (e.fromNickname === 'Auto Notifier' && !e.replyTo && !e.attachments.length),
  );
export type Envelope = z.infer<typeof envelopeSchema>;
export type MessageState = 'queued' | 'received' | 'ready' | 'processed';
export type DeliveryStatus = 'queued' | 'accepted_by_node' | 'received_by_agent';
export const deliveryStatus = (state: MessageState): DeliveryStatus =>
  state === 'processed' ? 'received_by_agent' : state === 'queued' ? 'queued' : 'accepted_by_node';
export interface SendInput {
  recipientNode: string;
  recipientNickname: string;
  text: string;
  files?: string[];
  id?: string;
  replyTo?: string | null;
}
export interface SendResult {
  id: string;
  accepted: true;
  recipientNode: string;
  recipientNickname: string;
  delivery: DeliveryStatus;
  attachmentTransfer?: 'peer_size_limit';
}
export interface Message {
  envelope: Envelope;
  direction: 'in' | 'out';
  state: MessageState;
  sequence: number;
  error: string | null;
  unavailableAttachments?: string[];
}
export interface Binding {
  connectionId: string;
  client: string;
  chatId: string;
  adapterId: string;
  generation: number;
}
export interface AgentIdentity {
  nickname: string;
  key: string;
  incarnation?: string;
  binding: Binding | null;
  messageCount: number;
  unread: number;
  incomingCount?: number;
  outgoingCount?: number;
  lastMessageAt?: string | null;
}
export interface ChatHistoryPage {
  messages: Message[];
  nextCursor: number;
  hasMore: boolean;
}
export interface SystemEvent {
  id: number;
  connectionId: string;
  binding: Binding;
  type: 'agent_moved';
  historyCleared?: true;
  agentRemoved?: true;
  nickname: string;
  text: string;
  createdAt: string;
}
export interface AdapterCapabilities {
  wakeIdle: boolean;
  receiveActive: boolean;
  nativeDisplay: boolean;
  exactSession: boolean;
}
export interface AdapterProfile {
  id: string;
  label: string;
  kind:
    | 'manual'
    | 'opencode-http'
    | 'opencode-v2'
    | 'codex-desktop'
    | 'cursor-hook'
    | 'aionui'
    | 'claude-code';
  setupTargetId?: string;
  openCodeV2ChatFingerprint?: string;
  aionConnectionId?: string;
  baseUrl?: string;
  sessionId?: string;
  username?: string;
  password?: string;
  threadId?: string;
  socket?: string;
  codexQueue?: true;
  workspace?: string;
  instanceId?: string;
  hostPid?: number;
  released?: boolean;
}
export interface AdapterState {
  id: string;
  label: string;
  kind: AdapterProfile['kind'];
  capabilities: AdapterCapabilities;
  state: 'manual' | 'ready' | 'checking' | 'recovering' | 'error' | 'uncertain';
  error: string | null;
  released?: boolean;
  lastOwnerVerifiedAt?: string;
}
export interface Peer {
  id: string;
  label: string;
  address: string;
  secret: string;
  certificate: string;
}
export interface Settings {
  version: 1;
  nodeId: string;
  nodeLabel: string;
  localToken: string;
  codexTransportToken?: string;
  mcpPort: number;
  peerPort: number;
  listenHost: string;
  networkExclusions?: NetworkInterfaceExclusion[];
  pairApprovalSuppressions?: string[];
  exportRoots: string[];
  peers: Peer[];
  adapters: AdapterProfile[];
}
export interface OpenCodeV2Runtime {
  targetId: string;
  generation: string;
  state: 'registered' | 'unsupported';
  version?: string;
}

export interface Snapshot {
  openCodeV2Runtime?: OpenCodeV2Runtime[];
  running: boolean;
  nodeId: string;
  nodeLabel: string;
  mcpUrl: string;
  peerUrl: string;
  listenHost: string;
  localAddresses: string[];
  peerUrls?: string[];
  networkInterfaces?: NetworkInterfaceStatus;
  lanDiscovery?: LanDiscoverySnapshot;
  lanSearch?: LanSearchSnapshot;
  peerDisconnection?: { id: string; label: string };
  peers: {
    id: string;
    label: string;
    address: string;
    activeAddress?: string | null;
    connected: boolean;
    error: string | null;
    removalToken?: string;
  }[];
  agents: AgentIdentity[];
  directories: AgentDirectory[];
  adapters: AdapterState[];
  exportRoots: string[];
  attachmentLimitMiB?: AttachmentLimit;
  errors: string[];
}
export interface McpInstructions {
  client: string;
  location: string;
  text: string;
  configuration: string;
  testPrompt: string;
  managedFiles?: {
    id: string;
    relativePath: string[];
    content: string;
  }[];
  /** A command the owner runs to start the client, when the integration needs one. */
  launchCommand?: string;
}
export interface DesktopBridge {
  invoke<T = unknown>(method: string, params?: unknown): Promise<T>;
  pairingApproval<T = unknown>(method: 'view' | 'ready' | PairApprovalDecision): Promise<T>;
  onChange(callback: () => void): () => void;
  onApplicationDiscoveryChange?(callback: () => void): () => void;
  onNavigate(callback: (tab: string) => void): () => void;
}
declare global {
  interface Window {
    interconnect: DesktopBridge;
  }
}

export type AgentClearScope = 'agent' | 'all';
export interface AgentClearInput {
  scope: AgentClearScope;
  nickname?: string;
  operationId?: string;
  confirm?: boolean;
}
export interface AgentClearPreview {
  status: 'confirmation_required';
  operationId: string;
  scope: AgentClearScope;
  targets: { nickname: string; messageCount: number }[];
  agentCount: number;
  messageCount: number;
  expiresAt: string;
}
export interface AgentClearResult {
  status: 'cleared';
  scope: AgentClearScope;
  agentCount: number;
  messageCount: number;
  limits: string;
}
export type AgentClearResponse = AgentClearPreview | AgentClearResult;
