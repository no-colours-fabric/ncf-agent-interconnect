import { CursorBackground, cursorWatchRequest } from './cursor-background.js';
import { nodeFailure } from '../integrations/claude-diagnostics.js';
import { errorCode, toolEvent } from '../integrations/diagnostic-codes.js';
import { nativeMessageId, sendInputHash } from '../integrations/send-hash.js';
import { sendInputSchema } from '../shared/send-input.js';
import { changedSender, sendFromChat } from './chat-send.js';
import { agentToolFailure, presentAgentResult, SendChatRequired } from './mcp-agent-guidance.js';
import { randomBytes, randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { NodeService } from './service.js';
import { aionId, aionUrl, aionJson, AionUiError, conversationSchema } from './aionui-api.js';
import { chatRenameSchema } from '../shared/agent-tools.js';
import type { AdapterProfile } from '../shared/contracts.js';
import { CursorHookAdapter } from './adapters.js';

type ChatRename = z.infer<typeof chatRenameSchema>;

const registration = z
  .object({
    workspace: z.string().min(1).max(4000),
    instanceId: z.uuid(),
    hostPid: z.number().int().positive(),
    baseUrl: z.url(),
    password: z.string().regex(/^[a-f0-9]{64}$/),
    sessionId: z
      .string()
      .regex(/^ses_[a-zA-Z0-9_-]+$/)
      .max(200)
      .optional(),
    rename: chatRenameSchema.optional(),
    sendHash: z
      .string()
      .regex(/^[0-9a-f]{64}$/)
      .optional(),
  })
  .strict();
const cursorContext = z
  .object({
    conversationId: z.uuid(),
    workspaceRoots: z.array(z.string().min(1).max(4000)).max(32).default([]),
    toolName: z.string().min(1).max(300),
    rename: chatRenameSchema.optional(),
    sendHash: z
      .string()
      .regex(/^[0-9a-f]{64}$/)
      .optional(),
  })
  .strict();
const cursorSendEvent = z
  .object({
    event: z.enum(['beforeMCPExecution', 'postToolUse']),
    conversationId: z.uuid(),
    callId: z.string().min(1).max(512),
    args: sendInputSchema,
    alias: z.literal(true).optional(),
    witness: z
      .string()
      .regex(/^[A-Za-z0-9_-]{16}$/)
      .optional(),
  })
  .strict();
const cursorHook = z
  .object({
    event: z.enum(['beforeSubmitPrompt', 'stop', 'sessionEnd']),
    conversationId: z.uuid(),
    promptHash: z
      .string()
      .regex(/^[0-9a-f]{64}$/)
      .optional(),
    status: z.enum(['completed', 'aborted', 'error']).optional(),
  })
  .strict();
export interface ClientContext {
  client: string;
  chatId: string;
  adapterId: string;
}

// Credentials and exact session IDs come from the installed host integration,
// never from a user's settings form or from a model guessing a session.
export class ClientContexts {
  readonly background: CursorBackground;
  private tickets = new Map<
    string,
    { context: ClientContext; expires: number; rename?: ChatRename & { profile: AdapterProfile } }
  >();
  private readonly sendTickets = new Map<
    string,
    {
      expires: number;
      hash: string;
      context: Pick<ClientContext, 'client' | 'chatId'>;
      profile?: AdapterProfile;
      connectionId?: string;
      generation?: number;
      incarnation: string;
    }
  >();
  private readonly cursorCalls = new Map<
    string,
    {
      token: string;
      hash: string;
      expires: number;
      alias: boolean;
      witness?: string;
      current?: () => boolean;
      result?: ReturnType<typeof sendFromChat>;
    }
  >();

  private readonly cursorWitnesses = new Map<string, { expires: number; tickets: Set<string> }>();

  // The bridge sees neither the conversation nor the native call ID. Its opaque
  // response can only confirm a call already prepared by the matching native
  // hooks. Never pick an author by argument hash or by order of arrival.
  async cursorSend(raw: unknown) {
    const now = Date.now();
    for (const [key, value] of this.cursorCalls)
      if (value.expires <= now) this.cursorCalls.delete(key);
    for (const [key, value] of this.cursorWitnesses)
      if (value.expires <= now) this.cursorWitnesses.delete(key);
    const bridge = z
      .strictObject({ event: z.literal('bridge'), hash: z.string().regex(/^[0-9a-f]{64}$/) })
      .safeParse(raw);
    if (bridge.success) {
      const tickets = new Set<string>();
      for (const entry of this.cursorCalls.values())
        if (entry.alias && !entry.witness && entry.hash === bridge.data.hash)
          tickets.add(entry.token);
      if (!tickets.size || this.cursorWitnesses.size >= 512) return {};
      const witness = randomBytes(12).toString('base64url');
      this.cursorWitnesses.set(witness, { tickets, expires: now + 60_000 });
      return { witness };
    }
    const input = cursorSendEvent.parse(raw);
    const id = nativeMessageId('cursor-send', input.conversationId, input.callId);
    const hash = sendInputHash(input.args);
    const pending = this.cursorCalls.get(id);
    if (input.event === 'beforeMCPExecution') {
      if (pending && pending.hash === hash && pending.alias === !!input.alias)
        return { prepared: true };
      if (!this.service.integrationsReady || pending || this.cursorCalls.size >= 512)
        throw changedSender();
      const profile = this.service.settings.value.adapters.find(
        (p) => p.kind === 'cursor-hook' && p.sessionId === input.conversationId,
      );
      const ticket = this.issueSend(
        { client: 'Cursor', chatId: input.conversationId },
        profile,
        hash,
      );
      this.cursorCalls.set(id, {
        token: ticket.contextToken,
        hash,
        alias: !!input.alias,
        expires: now + 60_000,
      });
      return { prepared: true };
    }
    if (!pending) return {};
    if (pending.alias) {
      const witness = input.witness;
      if (!witness) return { bridgeMissing: true };
      if (pending.witness !== witness) {
        if (pending.witness || !this.cursorWitnesses.get(witness)?.tickets.has(pending.token))
          return {};
        pending.witness = witness;
      }
    }
    // Also retire a witness returned by an argv-based call racing an alias.
    if (input.witness) this.cursorWitnesses.delete(input.witness);
    try {
      if (pending.hash !== hash) throw changedSender();
      const verify = () => {
        if (pending.expires <= Date.now() || !pending.current?.()) throw changedSender();
      };
      if (!pending.result) {
        const native = this.consumeSend(pending.token, 'Cursor', hash);
        if (!native) throw changedSender();
        pending.current = native.current;
        const profile = this.service.settings.value.adapters.find(
          (p) => p.id === native.context.adapterId,
        );
        const binding = this.service.chatSender('Cursor', input.conversationId, profile);
        pending.result = sendFromChat(
          this.service,
          binding,
          { ...input.args, id: input.args.id ?? id },
          verify,
        );
      }
      const result = await pending.result;
      verify();
      return { result: presentAgentResult('agent_send', result) };
    } catch (error) {
      const result = agentToolFailure('agent_send', error, input.args, true);
      nodeFailure(this.service.directory, toolEvent('agent_send', result.status), errorCode(error));
      return { result, isError: true };
    }
  }
  private setup: Promise<unknown> = Promise.resolve();
  constructor(private readonly service: NodeService) {
    this.background = new CursorBackground(service);
  }
  /** A one-use ticket for context that the node has already verified itself. */
  issue(context: ClientContext, rename?: ChatRename & { profile: AdapterProfile }): string {
    const now = Date.now();
    for (const [key, value] of this.tickets) if (value.expires < now) this.tickets.delete(key);
    if (this.tickets.size >= 512) this.tickets.delete(this.tickets.keys().next().value!);
    const contextToken = randomUUID();
    this.tickets.set(contextToken, { context, expires: now + 60000, rename });
    return contextToken;
  }
  private issueSend(
    context: Pick<ClientContext, 'client' | 'chatId'>,
    profile: AdapterProfile | undefined,
    hash: string,
  ) {
    const now = Date.now();
    for (const [key, stamp] of this.sendTickets)
      if (stamp.expires <= now) this.sendTickets.delete(key);
    if (this.sendTickets.size >= 512) throw new Error('Too many send proofs');
    const binding =
      profile && this.service.store.bindingForChat(context.client, context.chatId, profile.id);
    const token = randomUUID();
    this.sendTickets.set(token, {
      expires: now + 60_000,
      hash,
      context,
      profile,
      connectionId: binding?.connectionId,
      generation: binding?.generation,
      incarnation: this.service.deliveryIncarnation,
    });
    return { contextToken: token };
  }
  consumeSend(token: unknown, client: string, hash: string) {
    if (typeof token !== 'string') return;
    const stamp = this.sendTickets.get(token);
    this.sendTickets.delete(token);
    if (
      !stamp ||
      stamp.expires <= Date.now() ||
      stamp.hash !== hash ||
      (stamp.context.client === 'OpenCode'
        ? !/opencode/i.test(client)
        : stamp.context.client !== client)
    )
      return;
    const profile = stamp.profile;
    if (!profile)
      throw new SendChatRequired(
        'send_chat_unbound',
        'Call agent_connect with the name the owner chose for this chat. If no name was chosen, ask the owner for the name.',
      );
    const current = () => {
      if (
        !this.service.integrationsReady ||
        stamp.incarnation !== this.service.deliveryIncarnation ||
        profile.released ||
        !this.service.settings.value.adapters.includes(profile)
      )
        return false;
      if (profile.kind === 'aionui') this.service.aionui.access(profile.aionConnectionId!);
      const binding = this.service.store.bindingForChat(
        stamp.context.client,
        stamp.context.chatId,
        profile.id,
      );
      return (
        binding?.connectionId === stamp.connectionId && binding?.generation === stamp.generation
      );
    };
    if (current()) return { context: { ...stamp.context, adapterId: profile.id }, current };
  }
  private issueRename(
    client: string,
    chatId: string,
    profile: AdapterProfile,
    rename: ChatRename,
  ): { contextToken: string } {
    const { binding } = this.service.store.assertOwner(rename.connectionId);
    if (binding.client !== client || binding.chatId !== chatId || binding.adapterId !== profile.id)
      throw new Error('The connection belongs to another chat');
    return {
      contextToken: this.issue({ client, chatId, adapterId: profile.id }, { ...rename, profile }),
    };
  }
  private cursorAdapter(profile: AdapterProfile): CursorHookAdapter {
    const adapter = this.service.adapters.get(profile.id);
    if (!(adapter instanceof CursorHookAdapter))
      throw new Error('The Cursor integration is unavailable');
    return adapter;
  }
  async registerCursor(raw: unknown): Promise<{ contextToken: string }> {
    if (!this.service.integrationsReady)
      throw new Error('The node is not ready to accept connections');
    const input = cursorContext.parse(raw);
    if (input.sendHash) throw new Error('Invalid Cursor send context');
    if (input.toolName === 'agent_rename' && input.rename) {
      const profile = this.service.settings.value.adapters.find(
        (candidate) =>
          candidate.kind === 'cursor-hook' && candidate.sessionId === input.conversationId,
      );
      if (!profile) throw new Error('The current Cursor chat is not connected');
      return this.issueRename('Cursor', input.conversationId, profile, input.rename);
    }
    if (
      input.rename ||
      !['agent_connect', 'ncf_agent_interconnect_agent_connect'].includes(input.toolName)
    )
      throw new Error('This Cursor tool has no chat context');
    const work = this.setup.then(async () => {
      if (!this.service.integrationsReady)
        throw new Error('The node is not ready to accept connections');
      const profiles = this.service.settings.value.adapters;
      const profile = profiles.find(
        (candidate) =>
          candidate.kind === 'cursor-hook' && candidate.sessionId === input.conversationId,
      );
      const updated: AdapterProfile = {
        id: profile?.id ?? randomUUID(),
        label: 'Cursor',
        kind: 'cursor-hook',
        sessionId: input.conversationId,
        ...(input.workspaceRoots[0] ? { workspace: input.workspaceRoots[0] } : {}),
      };
      if (!profile || JSON.stringify(profile) !== JSON.stringify(updated))
        await this.service.installAdapter(updated);
      this.cursorAdapter(updated);
      return {
        contextToken: this.issue({
          client: 'Cursor',
          chatId: input.conversationId,
          adapterId: updated.id,
        }),
      };
    });
    this.setup = work.catch(() => {});
    return work;
  }
  async handleCursorHook(raw: unknown, signal: AbortSignal): Promise<Record<string, unknown>> {
    const watch = cursorWatchRequest.safeParse(raw);
    if (watch.success) return this.background.wait(watch.data, signal);
    if (!this.service.integrationsReady) return {};
    const input = cursorHook.parse(raw);
    const profile = this.service.settings.value.adapters.find(
      (candidate) =>
        candidate.kind === 'cursor-hook' && candidate.sessionId === input.conversationId,
    );
    if (!profile) return {};
    const binding = this.service.store.bindingForChat('Cursor', input.conversationId, profile.id);
    if (!binding) return {};
    const adapter = this.cursorAdapter(profile);
    if (input.event === 'beforeSubmitPrompt') {
      if (!adapter.acknowledge(input.promptHash)) {
        adapter.recover();
        if (input.promptHash)
          this.service.acknowledgeLateCursor(binding.connectionId, input.promptHash);
      }
      return {};
    }
    if (input.event === 'sessionEnd') {
      adapter.end();
      return {};
    }
    return adapter.wait(input.status, signal);
  }
  async registerOpenCode(raw: unknown): Promise<unknown> {
    if (!this.service.integrationsReady)
      throw new Error('The node is not ready to accept connections');
    const input = registration.parse(raw),
      url = new URL(input.baseUrl);
    if (
      url.protocol !== 'http:' ||
      url.hostname !== '127.0.0.1' ||
      url.username ||
      url.password ||
      url.search ||
      url.hash ||
      url.pathname !== '/'
    )
      throw new Error('The OpenCode integration must use the loopback interface');
    const inspect = async (
      profile: Pick<AdapterProfile, 'baseUrl' | 'password'>,
      route: string,
    ): Promise<unknown> => {
      const response = await fetch(new URL(route, profile.baseUrl), {
        headers: {
          authorization: 'Basic ' + Buffer.from('opencode:' + profile.password).toString('base64'),
        },
        redirect: 'error',
        signal: AbortSignal.timeout(2000),
      });
      if (!response.ok) throw new Error('The OpenCode integration is unavailable');
      return response.json();
    };
    const identity = (await inspect(input, '/identity')) as {
      instanceId?: string;
      workspace?: string;
    };
    if (identity.instanceId !== input.instanceId || identity.workspace !== input.workspace)
      throw new Error('The OpenCode integration identity could not be verified');
    if (input.rename && !input.sessionId)
      throw new Error('The current OpenCode chat is unavailable');
    if (!input.sessionId)
      return {
        sessions: [
          ...new Set(
            this.service.settings.value.adapters
              .filter((a) => a.kind === 'opencode-http' && a.workspace === input.workspace)
              .map((a) => a.sessionId!),
          ),
        ],
      };
    const session = (await inspect(input, '/session/' + encodeURIComponent(input.sessionId))) as {
      id?: string;
    };
    if (session.id !== input.sessionId)
      throw new Error('The integration returned a different chat');
    if (input.rename || input.sendHash) {
      const profile = this.service.settings.value.adapters.find(
        (a) =>
          a.kind === 'opencode-http' &&
          !a.released &&
          a.sessionId === input.sessionId &&
          a.workspace === input.workspace &&
          a.instanceId === input.instanceId &&
          a.baseUrl === input.baseUrl &&
          a.password === input.password,
      );
      if (!this.service.integrationsReady)
        throw new Error('The node is not ready to accept connections');
      if (input.sendHash && !input.rename)
        return this.issueSend(
          { client: 'OpenCode', chatId: input.sessionId },
          profile,
          input.sendHash,
        );
      if (!profile || !input.rename || input.sendHash)
        throw new Error('The current OpenCode chat is not connected');
      return this.issueRename('OpenCode', input.sessionId, profile, input.rename);
    }
    const work = this.setup.then(async () => {
      if (!this.service.integrationsReady)
        throw new Error('The node is not ready to accept connections');
      const profiles = this.service.settings.value.adapters;
      let profile = profiles.find(
        (a) =>
          a.kind === 'opencode-http' &&
          a.sessionId === input.sessionId &&
          a.workspace === input.workspace &&
          a.instanceId === input.instanceId,
      );
      if (!profile) {
        // Reconnect a stopped host. A second live host is a different binding
        // and must go through normal user-approved nickname transfer.
        for (const candidate of profiles.filter(
          (a) =>
            a.kind === 'opencode-http' &&
            a.sessionId === input.sessionId &&
            a.workspace === input.workspace,
        )) {
          let exited = false;
          if (candidate.hostPid) {
            try {
              process.kill(candidate.hostPid, 0);
            } catch (error) {
              exited = (error as NodeJS.ErrnoException).code === 'ESRCH';
            }
          }
          if (candidate.released || exited) {
            profile = candidate;
            break;
          }
        }
      }
      const updated: AdapterProfile = {
        id: profile?.id ?? randomUUID(),
        label: 'OpenCode',
        kind: 'opencode-http',
        ...input,
        released: false,
      };
      const changed = !profile || JSON.stringify(profile) !== JSON.stringify(updated);
      if (changed) await this.service.installAdapter(updated);
      else if (this.service.adapters.get(profile!.id).status().state === 'error')
        await this.service.installAdapter(updated);
      const context = { client: 'OpenCode', chatId: input.sessionId!, adapterId: updated.id };
      return { contextToken: this.issue(context) };
    });
    this.setup = work.catch(() => {});
    return work;
  }
  async registerAionUi(raw: unknown): Promise<{ contextToken: string }> {
    if (!this.service.integrationsReady)
      throw new AionUiError('The node is not ready to accept connections.');
    const parsed = z
      .object({
        baseUrl: z.string().max(2000),
        userId: aionId,
        sessionId: aionId,
        runtimeToken: z.string().min(1).max(8192),
        rename: chatRenameSchema.optional(),
        sendHash: z
          .string()
          .regex(/^[0-9a-f]{64}$/)
          .optional(),
      })
      .strict()
      .safeParse(raw);
    if (!parsed.success) throw new AionUiError('The AionUi runtime context is invalid.');
    const input = parsed.data;
    aionUrl(input.baseUrl);
    const work = this.setup.then(async () => {
      const connection = this.service.aionui.current();
      await this.service.aionui.verify(connection.id);
      const access = this.service.aionui.access(connection.id);
      if (input.userId !== access.userId)
        throw new AionUiError('This AionUi account has not been paired.');
      const route = '/api/conversations/' + encodeURIComponent(input.sessionId);
      const runtime = await access.http.runtimeProof(route, input, access.signal);
      const native = conversationSchema.safeParse(await aionJson(runtime));
      if (!runtime.ok || !native.success || native.data.data.id !== input.sessionId)
        throw new AionUiError('The AionUi runtime could not be verified.');
      const response = await access.http.request(route, {}, access.signal);
      const chat = conversationSchema.safeParse(await aionJson(response));
      if (!response.ok || !chat.success || chat.data.data.id !== input.sessionId)
        throw new AionUiError('The exact AionUi chat is unavailable.');
      this.service.aionui.access(connection.id);
      if (!this.service.integrationsReady)
        throw new AionUiError('The node is not ready to accept connections.');
      const profile = this.service.settings.value.adapters.find(
        (a) =>
          a.kind === 'aionui' &&
          a.aionConnectionId === connection.id &&
          a.sessionId === input.sessionId,
      );
      if (input.sendHash && !input.rename) {
        return this.issueSend(
          { client: 'AionUi', chatId: input.sessionId },
          profile,
          input.sendHash,
        );
      }
      if (input.rename) {
        if (!profile) throw new AionUiError('The current AionUi chat is not connected.');
        return this.issueRename('AionUi', input.sessionId, profile, input.rename);
      }
      const id = profile?.id ?? randomUUID();
      if (!profile || this.service.adapters.get(id).status().state !== 'ready')
        await this.service.installAdapter({
          id,
          label: 'AionUi',
          kind: 'aionui',
          aionConnectionId: connection.id,
          sessionId: input.sessionId,
        });
      this.service.aionui.access(connection.id);
      if (this.service.adapters.get(id).status().state !== 'ready')
        throw new AionUiError('The AionUi realtime connection is unavailable.');
      return {
        contextToken: this.issue({ client: 'AionUi', chatId: input.sessionId, adapterId: id }),
      };
    });
    this.setup = work.catch(() => {});
    return work;
  }
  consume(token: string, rename?: ChatRename): ClientContext {
    const ticket = this.tickets.get(token);
    this.tickets.delete(token);
    if (!ticket || ticket.expires < Date.now())
      throw new Error('The chat context expired. Reconnect from this chat.');
    if (
      ticket.rename?.connectionId !== rename?.connectionId ||
      ticket.rename?.nickname !== rename?.nickname ||
      (ticket.rename && !this.service.settings.value.adapters.includes(ticket.rename.profile))
    )
      throw new Error('The chat context does not authorize this operation');
    return ticket.context;
  }
  async releaseOpenCode(raw: unknown): Promise<{ released: true }> {
    const { instanceId } = z.object({ instanceId: z.uuid() }).strict().parse(raw);
    const profiles = this.service.settings.value.adapters.filter(
      (a) => a.kind === 'opencode-http' && a.instanceId === instanceId,
    );
    for (const profile of profiles) profile.released = true;
    await this.service.settings.save();
    await Promise.all(profiles.map((profile) => this.service.adapters.get(profile.id).stop()));
    this.service.emit('change');
    return { released: true };
  }
  clear(): void {
    this.background.close();
    this.tickets.clear();
    this.sendTickets.clear();
    this.cursorCalls.clear();
    this.cursorWitnesses.clear();
  }
}
