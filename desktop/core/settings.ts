import {
  attachmentLimitSchema,
  defaultAttachmentLimitMiB,
  type AttachmentLimit,
} from '../shared/attachment-limit.js';
import { readFile, writeFile, mkdir, rename, unlink } from 'node:fs/promises';
import { randomUUID, randomBytes } from 'node:crypto';
import { networkInterfaces, hostname } from 'node:os';
import path from 'node:path';
import { isIP } from 'node:net';
import { z } from 'zod';
import { normalizeInterfaceExclusions } from './network-interfaces.js';
import type { AdapterProfile, Peer, Settings } from '../shared/contracts.js';

export const adapterSchema = z
  .object({
    id: z.uuid(),
    label: z.string().min(1).max(120),
    kind: z.enum([
      'manual',
      'opencode-http',
      'opencode-v2',
      'codex-desktop',
      'cursor-hook',
      'aionui',
      'claude-code',
    ]),
    aionConnectionId: z.uuid().optional(),
    baseUrl: z.url().optional(),
    sessionId: z.string().max(200).optional(),
    username: z.string().max(200).optional(),
    password: z.string().max(2000).optional(),
    threadId: z.uuid().optional(),
    socket: z.string().min(1).max(2000).optional(),
    codexQueue: z.literal(true).optional(),
    workspace: z.string().max(4000).optional(),
    instanceId: z.uuid().optional(),
    hostPid: z.number().int().positive().optional(),
    released: z.boolean().optional(),
    setupTargetId: z.uuid().optional(),
    openCodeV2ChatFingerprint: z
      .string()
      .regex(/^[a-f0-9]{64}$/)
      .optional(),
  })
  .strict()
  .superRefine((profile, ctx) => {
    if (
      profile.kind === 'opencode-v2' &&
      (!profile.setupTargetId ||
        !profile.instanceId ||
        !profile.workspace ||
        !profile.sessionId?.startsWith('ses'))
    )
      ctx.addIssue({
        code: 'custom',
        message: 'The OpenCode v2 integration did not provide its exact target and chat',
      });
    if (profile.kind === 'aionui' && (!profile.aionConnectionId || !profile.sessionId))
      ctx.addIssue({
        code: 'custom',
        message: 'The AionUi integration did not provide the current chat',
      });
    if (profile.kind === 'claude-code' && !z.uuid().safeParse(profile.sessionId).success)
      ctx.addIssue({
        code: 'custom',
        message: 'The Claude Code integration did not provide the current chat',
        path: ['sessionId'],
      });
    if (profile.kind === 'codex-desktop' && !profile.threadId)
      ctx.addIssue({
        code: 'custom',
        message: 'The Codex integration did not provide the current chat',
        path: ['threadId'],
      });
    if (profile.codexQueue && (profile.kind !== 'codex-desktop' || !profile.socket))
      ctx.addIssue({
        code: 'custom',
        message: 'The Codex queue must use the saved chat profile',
        path: ['socket'],
      });
    if (profile.kind === 'cursor-hook' && !profile.sessionId)
      ctx.addIssue({
        code: 'custom',
        message: 'The Cursor integration did not provide the current chat',
        path: ['sessionId'],
      });
    if (profile.kind === 'opencode-http' && (!profile.baseUrl || !profile.sessionId))
      ctx.addIssue({
        code: 'custom',
        message: 'The OpenCode integration did not provide the chat context',
      });
  });
const peerSchema = z
  .object({
    id: z.uuid(),
    label: z.string().max(120),
    address: z.string(),
    secret: z.string().regex(/^[a-f0-9]{64}$/),
    certificate: z.string().max(20000),
  })
  .strict();
export const networkExclusionsSchema = z
  .array(z.object({ name: z.string().min(1), mac: z.string().optional() }).strict())
  .transform((value) => normalizeInterfaceExclusions(value));
const approvalSuppression = z.string().regex(/^[a-f0-9-]{36}:[a-f0-9]{64}$/);
export const settingsSchema = z
  .object({
    version: z.literal(1),
    nodeId: z.uuid(),
    nodeLabel: z.string().min(1).max(120),
    localToken: z.string().regex(/^[a-f0-9]{64}$/),
    codexTransportToken: z
      .string()
      .regex(/^[a-f0-9]{64}$/)
      .optional(),
    mcpPort: z.number().int().min(0).max(65535),
    peerPort: z.number().int().min(0).max(65535),
    listenHost: z.string().min(1).max(255),
    networkExclusions: networkExclusionsSchema.default([]),
    pairApprovalSuppressions: z.array(approvalSuppression).optional(),
    exportRoots: z.array(z.string()),
    peers: z.array(peerSchema),
    adapters: z.array(adapterSchema).min(1),
  })
  .strict();
export async function atomicJson(
  filename: string,
  data: unknown,
  beforeWrite?: () => void,
  commitGuard?: () => void,
): Promise<void> {
  await mkdir(path.dirname(filename), { recursive: true, mode: 0o700 });
  const temporary = filename + '.' + randomUUID() + '.tmp';
  try {
    beforeWrite?.();
    await writeFile(temporary, JSON.stringify(data, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
    // Keep this pure synchronous guard adjacent to rename issuance, without an intervening await.
    // The separate early callback may advance one-use authorization and must not be repeated.
    commitGuard?.();
    await rename(temporary, filename);
  } catch (error) {
    await unlink(temporary).catch(() => {});
    throw error;
  }
}
export function localAddresses(): string[] {
  return [
    ...new Set(
      Object.values(networkInterfaces())
        .flatMap((v) => v ?? [])
        .filter((v) => v.family === 'IPv4')
        .map((v) => v.address),
    ),
  ];
}
export function normalizePeerAddress(value: string): string {
  const raw = value.trim();
  const implicit = isIP(raw) === 6 ? `[${raw}]:7336` : !raw.includes(':') ? raw + ':7336' : raw;
  const url = new URL(raw.includes('://') ? raw : 'wss://' + implicit);
  if (
    !['wss:', 'https:'].includes(url.protocol) ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    !['/', '/peer'].includes(url.pathname)
  )
    throw new Error(
      'Enter IP:port or a wss://host:port URL. Credentials and URL parameters are not allowed.',
    );
  url.protocol = 'wss:';
  url.pathname = '/peer';
  return url.toString();
}
export class SettingsFile {
  value!: Settings;
  private saving: Promise<void> = Promise.resolve();
  private transferLimit: AttachmentLimit = defaultAttachmentLimitMiB;
  constructor(public readonly directory: string) {}
  get filename(): string {
    return path.join(this.directory, 'settings.json');
  }
  get attachmentLimitMiB(): AttachmentLimit {
    return this.transferLimit;
  }
  private get attachmentSettingsFile(): string {
    return path.join(this.directory, 'attachment-settings.json');
  }
  async load(): Promise<Settings> {
    await mkdir(this.directory, { recursive: true, mode: 0o700 });
    try {
      this.transferLimit = z
        .object({ limitMiB: attachmentLimitSchema })
        .strict()
        .parse(JSON.parse(await readFile(this.attachmentSettingsFile, 'utf8'))).limitMiB;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      this.transferLimit = defaultAttachmentLimitMiB;
    }
    try {
      this.value = settingsSchema.parse(JSON.parse(await readFile(this.filename, 'utf8')));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      const files = path.join(this.directory, 'Files');
      await mkdir(files, { recursive: true, mode: 0o700 });
      this.value = {
        version: 1,
        nodeId: randomUUID(),
        nodeLabel: hostname(),
        codexTransportToken: randomBytes(32).toString('hex'),
        localToken: randomBytes(32).toString('hex'),
        mcpPort: 0,
        peerPort: 7336,
        listenHost: '127.0.0.1',
        networkExclusions: [],
        exportRoots: [files],
        peers: [],
        adapters: [
          { id: randomUUID(), kind: 'manual', label: 'Standard MCP — receive through tools' },
        ],
      };
      await this.save();
    }
    if (!this.value.codexTransportToken) {
      this.value.codexTransportToken = randomBytes(32).toString('hex');
      await this.save();
    }
    return this.value;
  }
  async save(): Promise<void> {
    const operation = this.saving.then(async () => {
      settingsSchema.parse(this.value);
      await atomicJson(this.filename, this.value);
    });
    this.saving = operation.catch(() => {});
    await operation;
  }
  replaceAdapter(
    previous: AdapterProfile,
    replacement: AdapterProfile,
    guard?: () => void,
  ): Promise<void> {
    return this.commitAdapter(previous, replacement, guard, () => {});
  }

  // Publish the live entry and its synchronous consumer within the same settings write.
  // A queued save can see only the previous state or the completed installation.
  commitAdapter<T>(
    previous: AdapterProfile | undefined,
    replacement: AdapterProfile,
    guard: (() => void) | undefined,
    publish: () => T,
  ): Promise<T> {
    const operation = this.saving.then(async () => {
      const assertCurrent = () => {
        guard?.();
        if (
          this.value.adapters.find((entry) => entry.id === replacement.id) !== previous ||
          (previous && previous.id !== replacement.id)
        )
          throw new Error('The saved adapter changed');
      };
      assertCurrent();
      const adapters = [...this.value.adapters];
      if (previous) adapters[adapters.indexOf(previous)] = replacement;
      else adapters.push(replacement);
      const candidate = { ...this.value, adapters };
      settingsSchema.parse(candidate);
      await atomicJson(this.filename, candidate, assertCurrent, assertCurrent);
      try {
        // The proof can expire even while an authorized rename completes.
        assertCurrent();
        if (previous) this.value.adapters[this.value.adapters.indexOf(previous)] = replacement;
        else this.value.adapters.push(replacement);
        return publish();
      } catch (error) {
        const slot = this.value.adapters.indexOf(replacement);
        if (slot !== -1) {
          if (previous) this.value.adapters[slot] = previous;
          else this.value.adapters.splice(slot, 1);
        }
        // Preserve independent owner edits. No other settings writer can commit
        // between our rename and this correction.
        await atomicJson(this.filename, this.value);
        throw error;
      }
    });
    this.saving = operation.then(
      () => {},
      () => {},
    );
    return operation;
  }
  async saveAttachmentLimit(limitMiB: AttachmentLimit): Promise<void> {
    const operation = this.saving.then(async () => {
      const limit = attachmentLimitSchema.parse(limitMiB);
      await atomicJson(this.attachmentSettingsFile, { limitMiB: limit });
      this.transferLimit = limit;
    });
    this.saving = operation.catch(() => {});
    await operation;
  }
  async saveExportRoots(exportRoots: string[]): Promise<void> {
    const operation = this.saving.then(async () => {
      const candidate = settingsSchema.parse({ ...this.value, exportRoots });
      await atomicJson(this.filename, candidate);
      this.value.exportRoots = candidate.exportRoots;
    });
    this.saving = operation.catch(() => {});
    await operation;
  }
  async suppressPairApproval(key: string): Promise<void> {
    const operation = this.saving.then(async () => {
      const existing = this.value.pairApprovalSuppressions ?? [];
      if (existing.includes(key)) return;
      const candidate = settingsSchema.parse({
        ...this.value,
        pairApprovalSuppressions: [...existing, key],
      });
      await atomicJson(this.filename, candidate);
      this.value.pairApprovalSuppressions = candidate.pairApprovalSuppressions;
    });
    this.saving = operation.catch(() => {});
    await operation;
  }
  async savePeers(
    update: (current: readonly Peer[]) => Peer[],
    beforeWrite?: () => void,
    commitGuard?: () => void,
    clearPairApprovalSuppression?: string,
  ): Promise<void> {
    const operation = this.saving.then(async () => {
      const remaining = this.value.pairApprovalSuppressions?.filter(
        (key) => key !== clearPairApprovalSuppression,
      );
      const candidate = settingsSchema.parse({
        ...this.value,
        ...(remaining !== undefined
          ? { pairApprovalSuppressions: remaining.length ? remaining : undefined }
          : {}),
        peers: update(structuredClone(this.value.peers)),
      });
      await atomicJson(this.filename, candidate, beforeWrite, commitGuard);
      this.value.peers = candidate.peers;
      if (candidate.pairApprovalSuppressions)
        this.value.pairApprovalSuppressions = candidate.pairApprovalSuppressions;
      else delete this.value.pairApprovalSuppressions;
    });
    this.saving = operation.catch(() => {});
    await operation;
  }
}
