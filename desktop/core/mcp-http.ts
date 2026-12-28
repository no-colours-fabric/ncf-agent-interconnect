import { toolCatalog, argumentFailure, knownTool, toolHelp } from '../shared/tool-contracts.js';
import { notifierInfo } from './notifier.js';
import { ClaudeCodeAdapter } from './claude-adapter.js';
import { nodeFailure } from '../integrations/claude-diagnostics.js';
import { errorCode, toolEvent } from '../integrations/diagnostic-codes.js';
import { CodexConnectFailure } from './codex-queue.js';
import { agentInstructions, agentTools, type AgentToolName } from '../shared/agent-tools.js';
import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import { randomUUID } from 'node:crypto';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
  isInitializeRequest,
  EmptyResultSchema,
  type CallToolResult,
} from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import { secretMatches } from './peer.js';
import { agentToolFailure, presentAgentResult } from './mcp-agent-guidance.js';
import type { NodeService } from './service.js';
import { changedSender as changed, sendFromChat } from './chat-send.js';
import { CodexConnectUnverified, SendChatRequired } from './mcp-agent-guidance.js';
import { sendInputHash } from '../integrations/send-hash.js';
import type { Binding } from '../shared/contracts.js';
import { codexThreadId } from './service.js';
import { McpResponseHandoff, type ResponseInvocation } from './mcp-response-handoff.js';
import { helperHelloSchema, type ClaudeHelper, type WakeSink } from './claude-sessions.js';
import {
  canonicalInputHash,
  claudeCallMetaKey,
  claudeDeliveryMetaKey,
} from '../integrations/claude-code.js';
import type { OpenCodeV2Identity } from './opencode-v2-adapter.js';

/** A read result released to a Claude Code helper under one delivery attempt. */
class ClaudeRelease {
  constructor(
    readonly result: unknown,
    readonly delivery?: string,
  ) {}
}

interface IncomingReadPage {
  messages: { presentation?: string; envelope?: { id?: string } }[];
  hasMore: boolean;
  nextCursor: number;
}

function incomingReadText(result: unknown): string {
  const page = result as IncomingReadPage;
  if (
    !Array.isArray(page?.messages) ||
    !page.messages.length ||
    !page.messages.every(
      (row) => typeof row.presentation === 'string' && typeof row.envelope?.id === 'string',
    )
  )
    return JSON.stringify(result);
  const text = page.messages
    .map((row) => row.presentation + '\nMessage ID: ' + row.envelope!.id)
    .join('\n\n');
  return text + '\n\nNext cursor: ' + page.nextCursor + '\nHas more: ' + Boolean(page.hasMore);
}

interface OpenCodeV2Endpoint {
  targetId: string;
  generation: string;
  bootId?: string;
  admissionId?: string;
}

export function createAgentMcp(
  service: NodeService,
  sessionKey = randomUUID(),
  isActive: () => boolean = () => true,
  handoffs?: McpResponseHandoff,
  openCodeV2?: OpenCodeV2Endpoint,
  codexClient = false,
): McpServer {
  // Codex turn metadata identifies a chat within the session that connected it.
  const codexConnections = new Set<string>();
  const touch = (connectionId?: string) => {
    if (isActive()) service.touchClientSession(sessionKey, connectionId);
  };
  const mcp = new McpServer(
    { name: 'ncf-agent-interconnect', version: '0.11.1' },
    {
      capabilities: { logging: {}, tools: { listChanged: true } },
      instructions: agentInstructions,
    },
  );
  if (process.platform === 'win32' || process.platform === 'linux') {
    mcp.server.oninitialized = () => {
      if (isActive() && /codex/i.test(mcp.server.getClientVersion()?.name ?? ''))
        service.desktopChatGptLaunched();
    };
  }
  type Shape<K extends AgentToolName> = (typeof agentTools)[K]['shape'];
  // Validate before admission so clients that hide the schema get the same
  // corrective example in both text and structured MCP results.
  type Extra = { _meta?: Record<string, unknown>; requestId?: string | number };
  const handlers = new Map<
    string,
    (input: Record<string, unknown>, extra: Extra) => Promise<CallToolResult>
  >();
  mcp.server.setRequestHandler(ListToolsRequestSchema, () => ({ tools: toolCatalog(codexClient) }));
  mcp.server.setRequestHandler(CallToolRequestSchema, async (request, extra) => {
    const { name, arguments: input = {} } = request.params;
    const failure = argumentFailure(name, input, codexClient);
    if (failure) {
      if (knownTool(name)) nodeFailure(service.directory, toolEvent(name, 'invalid_arguments'));
      const scope = handoffs?.context.getStore();
      return scope ? handoffs!.seal(scope, failure) : failure;
    }
    return handlers.get(name)!(input, extra);
  });
  function register<K extends AgentToolName>(
    name: K,
    handler: (
      args: z.infer<z.ZodObject<Shape<K>>>,
      extra: {
        _meta?: Record<string, unknown>;
        requestId?: string | number;
        /** The admitted Claude Code call permit, when this is one. */
        claudePermit?: string;
        assertCurrent: () => void;
        handoff?: ResponseInvocation;
        openCodeV2Identity?: OpenCodeV2Identity;
      },
    ) => unknown | Promise<unknown>,
  ): void {
    const callback = async (
      args: z.infer<z.ZodObject<Shape<K>>>,
      extra: { _meta?: Record<string, unknown>; requestId?: string | number },
    ): Promise<CallToolResult> => {
      let delivery: string | undefined;
      let invoked = false;
      const handoff = handoffs?.context.getStore();
      try {
        const connectionId = (args as Record<string, unknown>).connectionId;
        if (name !== 'agent_connect' && typeof connectionId === 'string')
          service.assertCodexQueueCall(
            connectionId,
            { client: mcp.server.getClientVersion()?.name ?? 'MCP', meta: extra._meta },
            name === 'connection_events',
          );
        let nativeIdentity: OpenCodeV2Identity | undefined;
        if (openCodeV2) {
          if (name === 'agent_compact' && (!openCodeV2.bootId || !openCodeV2.admissionId))
            throw changed();
          if (name === 'agent_send' && (!openCodeV2.bootId || !openCodeV2.admissionId))
            throw new SendChatRequired(
              'send_chat_unverified',
              'Open this chat through the current NCF plugin for OpenCode v2 so its running instance can confirm the sender.',
            );
          if (
            name === 'node_status' &&
            !openCodeV2.bootId &&
            !service.opencodeV2.hasLegacy(openCodeV2.targetId, openCodeV2.generation)
          ) {
            const status = { node: 'ready', openCodeV2: 'instance-route-required' };
            const response: CallToolResult = {
              structuredContent: status,
              content: [{ type: 'text', text: JSON.stringify(status) }],
            };
            return handoff ? handoffs!.seal(handoff, response) : response;
          }
          const qualified = extra._meta?.['ai.opencode/sessionID'];
          const legacy = extra._meta?.sessionID;
          const sessionID = qualified ?? legacy;
          if (
            typeof sessionID !== 'string' ||
            (qualified !== undefined && legacy !== undefined && qualified !== legacy)
          )
            throw new Error('OpenCode v2 did not provide the native session context');
          nativeIdentity = await service.opencodeV2.identity(
            openCodeV2.targetId,
            openCodeV2.generation,
            sessionID,
            openCodeV2.bootId,
            openCodeV2.admissionId,
            name === 'agent_connect' || name === 'agent_send' || name === 'agent_compact',
          );
          if (handoff) {
            const detach = nativeIdentity.onRevoke(() => handoff.controller.abort());
            handoff.response.once('finish', detach);
            handoff.response.once('close', detach);
            nativeIdentity.assertCurrent();
          }
          if (
            name !== 'agent_connect' &&
            name !== 'connection_events' &&
            typeof connectionId === 'string'
          ) {
            const owner = service.store.assertOwner(connectionId),
              profile = service.settings.value.adapters.find(
                (profile) => profile.id === owner.binding.adapterId,
              );
            if (
              profile?.kind !== 'opencode-v2' ||
              profile.setupTargetId !== openCodeV2.targetId ||
              profile.instanceId !== nativeIdentity.scope.bootId ||
              owner.binding.chatId !== sessionID
            )
              throw new Error('The connection belongs to another OpenCode v2 chat');
          }
          if (name === 'connection_events' && typeof connectionId === 'string') {
            const events = service.store.events(connectionId, 0);
            if (
              events.some((event) => {
                const profile = service.settings.value.adapters.find(
                  (p) => p.id === event.binding.adapterId,
                );
                return (
                  event.binding.chatId !== sessionID ||
                  profile?.kind !== 'opencode-v2' ||
                  profile.setupTargetId !== openCodeV2.targetId ||
                  profile.instanceId !== nativeIdentity!.scope.bootId
                );
              })
            )
              throw new Error('The connection belongs to another OpenCode v2 chat');
          }
        }
        const currentCall = () => {
          nativeIdentity?.assertCurrent();
          const client = mcp.server.getClientVersion()?.name;
          const permit = extra._meta?.[claudeCallMetaKey];
          if (client !== 'Claude Code' && permit === undefined) return;
          if (
            client !== 'Claude Code' ||
            typeof permit !== 'string' ||
            extra.requestId === undefined
          )
            throw new Error('The Claude Code call admission is unavailable.');
          service.claude.assertCall(
            permit,
            name,
            sessionKey,
            extra.requestId,
            (args as Record<string, unknown>).contextToken,
          );
        };
        // This synchronous check is the final admission boundary. No await
        // separates it from handler invocation or the result-release check.
        currentCall();
        const permit = extra._meta?.[claudeCallMetaKey];
        invoked = true;
        const output = await handler(args as z.infer<z.ZodObject<Shape<K>>>, {
          ...extra,
          assertCurrent: currentCall,
          ...(handoff ? { handoff } : {}),
          ...(nativeIdentity ? { openCodeV2Identity: nativeIdentity } : {}),
          ...(typeof permit === 'string' && mcp.server.getClientVersion()?.name === 'Claude Code'
            ? { claudePermit: permit }
            : {}),
        });
        const result = presentAgentResult(
          name,
          output instanceof ClaudeRelease ? output.result : output,
        );
        delivery = output instanceof ClaudeRelease ? output.delivery : undefined;
        currentCall();
        touch();
        // Preserve the readable text block and expose a structured page with
        // the same body once, since Codex uses structuredContent for model input.
        const displayIncoming =
          name === 'agent_read' &&
          Boolean((args as { waitMs?: number }).waitMs) &&
          /codex/i.test(mcp.server.getClientVersion()?.name ?? '') &&
          !(output instanceof ClaudeRelease);
        const page = result as IncomingReadPage;
        const structuredContent = displayIncoming
          ? {
              ...page,
              messages: page.messages.map(({ presentation: _presentation, ...row }) => row),
            }
          : (result as Record<string, unknown>);
        const response: CallToolResult = {
          content: [
            {
              type: 'text' as const,
              text: displayIncoming ? incomingReadText(result) : JSON.stringify(result),
            },
          ],
          structuredContent,
          ...(delivery ? { _meta: { [claudeDeliveryMetaKey]: delivery } } : {}),
        };
        return handoff ? handoffs!.seal(handoff, response) : response;
      } catch (e) {
        // The error result carries no content, so the attempt ends without receipt.
        if (delivery) service.store.cancelClaudeDelivery(delivery, 'The call lost its authority');
        handoff?.discardDelivery();
        const recovery = agentToolFailure(name, e, args as Record<string, unknown>, invoked);
        nodeFailure(service.directory, toolEvent(name, recovery.status), errorCode(e));
        if (e instanceof CodexConnectFailure)
          nodeFailure(service.directory, 'codex.' + e.stage + '.' + (e.reason ?? 'failed'));
        const response: CallToolResult = {
          isError: true,
          content: [{ type: 'text', text: recovery.description }],
          structuredContent: recovery,
        };
        return handoff ? handoffs!.seal(handoff, response) : response;
      }
    };
    const definition = agentTools[name];
    const publishedShape: Shape<K> = { ...definition.shape };
    if (codexClient) Reflect.deleteProperty(publishedShape, 'contextToken');
    const schema = z.strictObject(publishedShape);
    handlers.set(name, (input, extra) => callback(schema.parse(input), extra));
  }
  register('node_status', (args) => {
    if (args.tool && knownTool(args.tool)) return toolHelp(args.tool);
    const snapshot = service.snapshot();
    return {
      ...snapshot,
      cli: notifierInfo(service.directory),
      agents: snapshot.agents.map((c) => ({
        ...c,
        binding: c.binding
          ? {
              client: c.binding.client,
              generation: c.binding.generation,
              adapterId: c.binding.adapterId,
            }
          : null,
      })),
    };
  });
  register('node_peers', () => {
    const snapshot = service.snapshot();
    return {
      localNode: { id: snapshot.nodeId, label: snapshot.nodeLabel, available: snapshot.running },
      peers: snapshot.peers,
    };
  });
  register('agent_connect', async (args, extra) => {
    const { nickname, ...options } = args;
    const input = { ...options, nickname };
    const host = { client: mcp.server.getClientVersion()?.name ?? 'MCP', meta: extra._meta };
    if (
      !extra.openCodeV2Identity &&
      (extra.handoff?.codexTransport || /codex/i.test(host.client))
    ) {
      const thread = codexThreadId(host, extra.handoff?.codexTransport === true);
      const handoff = extra.handoff;
      if (!thread || !handoff?.codexTransport || args.contextToken) {
        if (handoff && !handoff.codexTransport)
          service.codexSends.recordFailure('connect.' + handoff.transportIssue);
        service.codexSends.recordFailure(
          !thread
            ? 'connect.no-thread'
            : !handoff?.codexTransport
              ? 'connect.unverified-transport'
              : 'connect.legacy-confirmation',
        );
        throw new CodexConnectUnverified();
      }
      const current = service.codexSends.authorizeConnect(thread, host.meta, input, () => {
        if (!isActive()) throw new CodexConnectUnverified();
        handoff.assertCurrent();
      });
      const result = await service.connectVerifiedCodex(input, thread, current);
      if (result.status === 'connected' && isActive()) {
        touch(result.binding.connectionId);
        codexConnections.add(result.binding.connectionId);
      }
      return result;
    }
    const result = extra.openCodeV2Identity
      ? await service.connectOpenCodeV2(input, extra.openCodeV2Identity)
      : await service.connectAutomatic(input, host);
    if (result.status === 'connected' && isActive()) {
      touch(result.binding.connectionId);
      if (args.contextToken && host.client === 'Cursor' && result.binding.client === 'Cursor') {
        const backgroundTask = service.contexts.background.instruction(result.binding);
        if (backgroundTask) return { ...result, backgroundTask };
      }
    }
    return result;
  });
  register('agent_rename', (args, extra) => {
    if (!isActive()) throw new Error('The MCP session is no longer active');
    if (handoffs && !extra.handoff) throw new Error('The MCP request is unavailable');
    extra.handoff?.assertCurrent();
    return service.renameFromChat(
      args,
      { client: mcp.server.getClientVersion()?.name ?? 'MCP', meta: extra._meta },
      {
        codexSessionBound: codexConnections.has(args.connectionId),
        claudePermit: extra.claudePermit,
        openCodeV2Identity: extra.openCodeV2Identity,
      },
    );
  });
  register('agent_clear_history', (args) =>
    service.clearAgents(
      { scope: args.scope, operationId: args.operationId, confirm: args.confirm },
      { channel: 'mcp', session: sessionKey, connectionId: args.connectionId },
    ),
  );
  register('agent_read', async (args, extra) => {
    touch(args.connectionId);
    const limit = args.limit ?? (args.waitMs ? 1 : 50);
    const receive = async (nativeSelected = false) => {
      if (nativeSelected) return { messages: [], nextCursor: args.after, hasMore: false };
      if (!extra.claudePermit)
        return service.read(args.connectionId, args.after, limit, true, extra.handoff);
      const released = await service.readClaude(
        args.connectionId,
        args.after,
        limit,
        true,
        extra.claudePermit,
      );
      return new ClaudeRelease(released.result, released.delivery);
    };
    if (!args.waitMs) return receive();
    return service.readOnArrival(
      args.connectionId,
      args.after,
      args.waitMs,
      extra.handoff,
      receive,
      { client: mcp.server.getClientVersion()?.name ?? 'MCP', meta: extra._meta },
    );
  });
  register('agent_history', async (args, extra) => {
    touch(args.connectionId);
    if (!extra.claudePermit)
      return service.read(args.connectionId, args.after, args.limit, false, extra.handoff);
    const released = await service.readClaude(
      args.connectionId,
      args.after,
      args.limit,
      false,
      extra.claudePermit,
    );
    return new ClaudeRelease(released.result, released.delivery);
  });
  register('agent_compact', (args, extra) => {
    let binding: Binding | undefined;
    const thread = codexThreadId(
      { client: mcp.server.getClientVersion()?.name ?? '', meta: extra._meta },
      extra.handoff?.codexTransport === true,
    );
    if (extra.openCodeV2Identity)
      binding = service.openCodeV2SendOwner(extra.openCodeV2Identity).binding;
    else if (extra.claudePermit)
      binding = service.store.bindingForChat(
        'Claude Code',
        service.claude.callScope(extra.claudePermit).lease.session,
      );
    else if (thread && extra.handoff?.codexTransport)
      binding = service.store.bindingForChat('Codex', thread);
    else if (args.connectionId && !extra.handoff?.codexTransport) {
      const candidate = service.store.assertOwner(args.connectionId).binding;
      const kind = service.adapters.find(candidate.adapterId)?.status().kind;
      if (kind && !['codex-desktop', 'claude-code', 'opencode-v2'].includes(kind))
        binding = candidate;
    }
    if (!binding || (args.connectionId && binding.connectionId !== args.connectionId))
      return { status: 'failed' };
    extra.assertCurrent();
    touch(binding.connectionId);
    return service.compactions.request(binding, args);
  });
  register('agent_send', async (args, extra) => {
    const host = { client: mcp.server.getClientVersion()?.name ?? '', meta: extra._meta };
    const profiles = service.settings.value.adapters;
    const identity = extra.openCodeV2Identity;
    const hash = sendInputHash(args);
    let binding: Binding;
    let verify = () => {};
    if (extra.handoff?.manualSender === 'unverified')
      throw new SendChatRequired(
        'send_chat_unverified',
        'No message was sent. Restore the dedicated signing channel for this chat in its host.',
      );
    if (extra.handoff?.manualSender) {
      binding = extra.handoff.manualSender.binding;
      verify = extra.handoff.manualSender.current;
    } else if (identity) {
      const owner = service.openCodeV2SendOwner(identity);
      binding = owner.binding;
      await service.rememberOpenCodeV2Chat(owner.profile, identity);
      verify = () => {
        if (service.openCodeV2SendOwner(identity).binding.connectionId !== binding.connectionId)
          throw changed();
      };
    } else if (extra.claudePermit) {
      const scope = service.claude.callScope(extra.claudePermit);
      if (scope.tool !== 'agent_send') throw changed();
      const profile = profiles.find(
        (p) => p.kind === 'claude-code' && p.sessionId === scope.lease.session,
      );
      binding = service.chatSender('Claude Code', scope.lease.session, profile);
      verify = () => {
        extra.assertCurrent();
        if (!profile || !service.settings.value.adapters.includes(profile)) throw changed();
      };
    } else {
      const native = service.contexts.consumeSend(
        extra._meta?.['ncf/sendProof'],
        host.client,
        hash,
      );
      if (!native) {
        const thread = codexThreadId(host, extra.handoff?.codexTransport === true);
        if (thread && extra.handoff?.codexTransport)
          return service.codexSends.send(thread, extra._meta, args, () => {
            if (!isActive()) throw changed();
            extra.handoff!.assertCurrent();
          });
        if (thread || extra.handoff?.codexTransport || /codex/i.test(host.client))
          service.codexSends.recordFailure(
            !thread
              ? 'send.no-thread'
              : 'send.' + (extra.handoff?.transportIssue ?? 'unverified-transport'),
          );
        if (thread)
          throw new SendChatRequired(
            'send_chat_unverified',
            'Apply the NCF integration to the ChatGPT profile used by this chat.',
          );
        throw new SendChatRequired(
          'send_chat_unverified',
          'No message was sent. Use the exact chat through its configured NCF client integration. A shared MCP connection cannot identify the sending chat.',
        );
      }
      const context = native.context;
      binding = service.chatSender(
        context.client,
        context.chatId,
        profiles.find((p) => p.id === context.adapterId),
      );
      verify = () => {
        if (!native.current()) throw changed();
      };
    }
    touch(binding.connectionId);
    return sendFromChat(service, binding, args, () => {
      if (!isActive()) throw changed();
      extra.handoff?.assertCurrent();
      verify();
    });
  });
  register('agents_list', (args) => service.listAgents(args));
  register('agent_disconnect', (args) => {
    const result = service.disconnect(args.connectionId);
    codexConnections.delete(args.connectionId);
    return result;
  });
  register('attachment_stage', (args) => {
    touch(args.connectionId);
    return service.stageAttachment(args.connectionId, args.name);
  });
  register('attachment_receive', (args) => {
    touch(args.connectionId);
    return service.receiveFile(args.connectionId, args.messageId, args.fileId);
  });
  register('connection_events', (args) => ({
    events: service.store.events(args.connectionId, args.after),
  }));
  return mcp;
}

export class McpEndpoint {
  private server?: http.Server;
  private sessions = new Map<
    string,
    {
      transport: StreamableHTTPServerTransport;
      mcp: McpServer;
      key: string;
      openCodeV2?: OpenCodeV2Endpoint;
      probing?: boolean;
      lastActivity: number;
    }
  >();
  private heartbeat?: NodeJS.Timeout;
  private readonly responses: McpResponseHandoff;
  port = 0;
  constructor(readonly service: NodeService) {
    this.responses = new McpResponseHandoff(service.deliveryIncarnation);
  }
  async start(port: number): Promise<void> {
    this.server = http.createServer((req, res) => {
      void this.handle(req, res).catch((e) => {
        if (!res.headersSent) {
          res.writeHead(400, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: (e as Error).message }));
        } else res.end();
      });
    });
    await new Promise<void>((resolve, reject) => {
      this.server!.once('error', reject);
      this.server!.listen(port, '127.0.0.1', () => {
        this.server!.off('error', reject);
        resolve();
      });
    });
    this.port = (this.server.address() as { port: number }).port;
    // Protocol pings check transport liveness; they never read agent inboxes or start work.
    this.heartbeat = setInterval(() => {
      void this.checkLiveness();
    }, 15000);
    this.heartbeat.unref();
  }
  async checkLiveness(timeout = 5000, expiry = 300000): Promise<void> {
    await Promise.all(
      [...this.sessions.entries()].map(async ([id, session]) => {
        if (session.probing) return;
        session.probing = true;
        const version = this.service.clientSessionVersion(session.key);
        try {
          await session.mcp.server.request({ method: 'ping' }, EmptyResultSchema, { timeout });
          if (this.sessions.get(id) === session) {
            this.service.touchClientSession(session.key);
            session.lastActivity = Date.now();
          }
        } catch {
          if (
            this.sessions.get(id) === session &&
            this.service.uncertainClientSession(session.key, version) &&
            Date.now() - session.lastActivity >= expiry
          ) {
            this.sessions.delete(id);
            this.service.closeClientSession(session.key);
            await session.mcp.close();
            await session.transport.close();
          }
        } finally {
          session.probing = false;
        }
      }),
    );
  }
  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    // An unauthenticated request must not write to the node's private storage.
    let authenticated = false;
    const reject = (status: number, error: string) => {
      if (authenticated && this.service.running)
        nodeFailure(this.service.directory, 'http.reject.' + status);
      res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
      res.end(JSON.stringify({ error }));
    };
    const host = req.headers.host?.split(':')[0];
    if (
      (req.url === '/integrations/notify' || req.url === '/integrations/compact') &&
      req.method === 'POST'
    ) {
      if (
        host !== '127.0.0.1' ||
        Object.hasOwn(req.headers, 'origin') ||
        !/^Bearer [a-f0-9]{64}$/.test(req.headers.authorization ?? '')
      ) {
        reject(401, 'Unauthorized');
        return;
      }
      let size = 0;
      const chunks: Buffer[] = [];
      for await (const chunk of req) {
        size += chunk.length;
        if (size > 512 * 1024) {
          reject(413, 'Request too large');
          return;
        }
        chunks.push(chunk);
      }
      const input = JSON.parse(Buffer.concat(chunks).toString());
      const result =
        req.url === '/integrations/compact'
          ? await this.service.compactAutomation(input, req.headers.authorization)
          : await this.service.notifyAutomation(input, req.headers.authorization);
      res.writeHead(result.status === 'rejected' ? 403 : 200, {
        'content-type': 'application/json',
        'cache-control': 'no-store',
      });
      res.end(JSON.stringify(result));
      return;
    }
    const v2Match =
      /^\/integrations\/opencode-v2\/([a-f0-9-]{36})\/([a-f0-9-]{36})(?:\/([a-f0-9-]{36}))?\/mcp$/.exec(
        req.url ?? '',
      );
    const v2Target: OpenCodeV2Endpoint | undefined = v2Match
      ? { targetId: v2Match[1], generation: v2Match[2], bootId: v2Match[3] }
      : undefined;
    if (req.url === '/integrations/opencode-v2/register' && req.method === 'POST') {
      if (
        !['127.0.0.1', 'localhost'].includes(host ?? '') ||
        Object.hasOwn(req.headers, 'origin')
      ) {
        reject(401, 'Unauthorized');
        return;
      }
      const credential = /^Bearer ([a-f0-9]{64})$/.exec(req.headers.authorization ?? '')?.[1];
      if (!credential) {
        reject(401, 'Unauthorized');
        return;
      }
      const chunks: Buffer[] = [];
      let bytes = 0;
      for await (const chunk of req) {
        bytes += chunk.length;
        if (bytes > 16384) {
          reject(413, 'Request too large');
          return;
        }
        chunks.push(Buffer.from(chunk));
      }
      try {
        const input = JSON.parse(
          new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)),
        );
        if (['wake-stream', 'wake-result', 'wake-check'].includes(input?.kind)) {
          await this.service.opencodeV2.locationStream(input, credential, res);
          if (input.kind === 'wake-result' && !input.directory)
            nodeFailure(this.service.directory, 'opencode-v2.wake.location-unavailable');
          return;
        }
        const result =
          input?.kind === 'unsupported-host'
            ? await this.service.opencodeV2.reportUnsupported(input, credential)
            : await this.service.opencodeV2.register(input, credential);
        if (res.destroyed) return;
        res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
        res.end(JSON.stringify(result));
      } catch (error) {
        if (!res.destroyed) {
          if (
            error instanceof Error &&
            [
              'V2_NODE_UNAVAILABLE',
              'V2_BRIDGE_REGISTERING',
              'V2_BRIDGE_UNAVAILABLE',
              'V2_BRIDGE_CAPACITY',
            ].includes(error.message)
          )
            reject(503, 'The OpenCode v2 integration is temporarily unavailable');
          else reject(401, 'The OpenCode v2 integration could not be verified');
        }
      }
      return;
    }
    if (
      !['127.0.0.1', 'localhost'].includes(host ?? '') ||
      req.headers.origin ||
      (!v2Target &&
        !secretMatches(
          req.headers.authorization,
          'Bearer ' + this.service.settings.value.localToken,
        ))
    ) {
      reject(401, 'Unauthorized');
      return;
    }
    if (v2Target) {
      if (Object.hasOwn(req.headers, 'origin')) {
        reject(401, 'Unauthorized');
        return;
      }
      const credential = /^Bearer ([a-f0-9]{64})$/.exec(req.headers.authorization ?? '')?.[1];
      if (!credential) {
        reject(401, 'Unauthorized');
        return;
      }
      try {
        await this.service.opencodeV2.authenticate(
          v2Target.targetId,
          v2Target.generation,
          credential,
        );
        if (v2Target.bootId)
          v2Target.admissionId = this.service.opencodeV2.verifyRoute(
            v2Target.targetId,
            v2Target.generation,
            v2Target.bootId,
            req.headers['x-ncf-opencode-instance'],
          );
      } catch {
        reject(401, 'Unauthorized');
        return;
      }
    }
    authenticated = true;
    if (req.url === '/integrations/claude/helper' && req.method === 'POST') {
      await this.claudeHelper(req, res, reject);
      return;
    }
    if (req.url === '/integrations/claude/wake/stream' && req.method === 'POST') {
      await this.claudeWakeStream(req, res, reject);
      return;
    }
    if (
      [
        '/integrations/claude/compact',
        '/integrations/claude/hook',
        '/integrations/claude/call',
        '/integrations/claude/call/validate',
        '/integrations/claude/wake/claim',
        '/integrations/claude/wake/start',
        '/integrations/claude/wake/dropped',
        '/integrations/claude/delivery',
        '/integrations/claude/native/prepare',
        '/integrations/claude/native/admit',
        '/integrations/claude/native/report',
        '/integrations/opencode',
        '/integrations/opencode/release',
        '/integrations/aionui/context',
        '/integrations/codex/send',
        '/integrations/codex/connect',
        '/integrations/cursor/context',
        '/integrations/cursor/send',
        '/integrations/cursor/hook',
      ].includes(req.url ?? '') &&
      req.method === 'POST'
    ) {
      let size = 0;
      const chunks: Buffer[] = [];
      for await (const chunk of req) {
        size += (chunk as Buffer).length;
        if (
          size >
          (req.url === '/integrations/codex/send' || req.url === '/integrations/cursor/send'
            ? 1024 * 1024
            : 16384)
        ) {
          reject(413, 'Request too large');
          return;
        }
        chunks.push(Buffer.from(chunk));
      }
      const body: unknown = JSON.parse(Buffer.concat(chunks).toString());
      if (req.url === '/integrations/claude/compact') {
        const { sessionId, ticket, phase } = z
          .object({
            sessionId: z.uuid(),
            ticket: z.string().regex(/^[a-f0-9]{64}$/),
            phase: z.enum(['claim', 'failed', 'completed', 'unsupported']),
          })
          .strict()
          .parse(body);
        const binding = this.service.store.bindingForChat('Claude Code', sessionId);
        const adapter = binding && this.service.adapters.get(binding.adapterId);
        const ok =
          adapter instanceof ClaudeCodeAdapter && adapter.reportCompact(sessionId, ticket, phase);
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok }));
        return;
      }
      if (req.url === '/integrations/codex/send' || req.url === '/integrations/codex/connect') {
        if (!secretMatches(req.headers['x-ncf-codex-hook'], this.service.codexHookSecret)) {
          reject(403, 'The installed ChatGPT hook is required.');
          return;
        }
        if (req.url === '/integrations/codex/connect') this.service.codexSends.prepareConnect(body);
        else this.service.codexSends.prepare(body);
        res.writeHead(204, { 'cache-control': 'no-store' });
        res.end();
        return;
      }
      if (
        (req.url === '/integrations/opencode' || req.url === '/integrations/opencode/release') &&
        !secretMatches(req.headers['x-ncf-opencode-host'], this.service.openCodeHookSecret)
      ) {
        reject(403, 'The installed OpenCode host is required.');
        return;
      }
      if (
        (req.url === '/integrations/cursor/context' ||
          req.url === '/integrations/cursor/send' ||
          req.url === '/integrations/cursor/hook') &&
        !secretMatches(req.headers['x-ncf-cursor-hook'], this.service.cursorHookSecret)
      ) {
        reject(403, 'The installed Cursor hook is required.');
        return;
      }
      if (req.url === '/integrations/cursor/send') {
        const result = await this.service.contexts.cursorSend(body);
        res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
        res.end(JSON.stringify(result));
        return;
      }
      if (req.url!.startsWith('/integrations/claude/') && !this.service.integrationsReady) {
        reject(503, 'The node is not ready to accept connections');
        return;
      }
      const abort = new AbortController();
      res.on('close', () => {
        if (!res.writableEnded) abort.abort();
      });
      const result =
        req.url === '/integrations/claude/native/prepare'
          ? await this.service.claudeNativePrepare(body, abort.signal)
          : req.url === '/integrations/claude/native/admit'
            ? await this.service.claudeNativeAdmit(body)
            : req.url === '/integrations/claude/native/report'
              ? await this.service.claudeNativeReport(body)
              : req.url === '/integrations/claude/hook'
                ? await this.service.claude.hook(body)
                : req.url === '/integrations/claude/call'
                  ? await this.service.claudeCall(body)
                  : req.url === '/integrations/claude/call/validate'
                    ? await this.service.claude.validateCall(body)
                    : req.url === '/integrations/claude/wake/claim'
                      ? await this.service.claudeWakeClaim(body)
                      : req.url === '/integrations/claude/wake/start'
                        ? await this.service.claudeWakeStart(body)
                        : req.url === '/integrations/claude/wake/dropped'
                          ? this.service.claudeWakeDropped(body)
                          : req.url === '/integrations/claude/delivery'
                            ? await this.service.claudeDelivery(body)
                            : req.url === '/integrations/aionui/context'
                              ? await this.service.contexts.registerAionUi(body)
                              : req.url === '/integrations/cursor/context'
                                ? await this.service.contexts.registerCursor(body)
                                : req.url === '/integrations/cursor/hook'
                                  ? await this.service.contexts.handleCursorHook(body, abort.signal)
                                  : req.url!.endsWith('/release')
                                    ? await this.service.contexts.releaseOpenCode(body)
                                    : await this.service.contexts.registerOpenCode(body);
      if (res.destroyed) return;
      if (req.url === '/integrations/claude/native/admit')
        this.service.claudeNativeValidateRelease(body);
      res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
      res.end(JSON.stringify(result));
      return;
    }
    if (req.url !== '/mcp' && !v2Target) {
      reject(404, 'Not found');
      return;
    }
    const sessionId =
      typeof req.headers['mcp-session-id'] === 'string' ? req.headers['mcp-session-id'] : undefined;
    if (req.method === 'POST') {
      let size = 0;
      const chunks: Buffer[] = [];
      for await (const chunk of req) {
        size += (chunk as Buffer).length;
        if (size > 1024 * 1024) {
          reject(413, 'Request too large');
          return;
        }
        chunks.push(Buffer.from(chunk));
      }
      const body: unknown = JSON.parse(Buffer.concat(chunks).toString());
      let session = sessionId ? this.sessions.get(sessionId) : undefined;
      if (session && JSON.stringify(session.openCodeV2) !== JSON.stringify(v2Target)) {
        reject(404, 'MCP session expired; initialize a new session');
        return;
      }
      if (!session) {
        if (sessionId) {
          reject(404, 'MCP session expired; initialize a new session');
          return;
        }
        if (!isInitializeRequest(body) || this.sessions.size >= 128) {
          reject(400, 'Initialize a new MCP session');
          return;
        }
        const key = randomUUID(),
          mcp = createAgentMcp(
            this.service,
            key,
            () => this.sessions.get(transport.sessionId ?? '')?.key === key,
            this.responses,
            v2Target,
            !v2Target && /codex/i.test(body.params.clientInfo.name),
          );
        const transport = new StreamableHTTPServerTransport({
          sessionIdGenerator: randomUUID,
          onsessioninitialized: (id) => {
            this.sessions.set(id, {
              transport,
              mcp,
              key,
              lastActivity: Date.now(),
              ...(v2Target ? { openCodeV2: v2Target } : {}),
            });
          },
          onsessionclosed: (id) => {
            this.sessions.delete(id);
            this.responses.closeSession(key);
            this.service.closeClientSession(key);
          },
        });
        transport.onclose = () => {
          if (transport.sessionId) this.sessions.delete(transport.sessionId);
          this.responses.closeSession(key);
          this.service.closeClientSession(key);
        };
        this.responses.wrap(transport, key);
        await mcp.connect(transport);
        session = {
          transport,
          mcp,
          key,
          lastActivity: Date.now(),
          ...(v2Target ? { openCodeV2: v2Target } : {}),
        };
      }
      if (sessionId) {
        session.lastActivity = Date.now();
        this.service.touchClientSession(session.key);
      }
      const call = body as {
        method?: unknown;
        id?: unknown;
        params?: { name?: unknown; arguments?: unknown; _meta?: Record<string, unknown> };
      };
      if (Array.isArray(body) && session.mcp.server.getClientVersion()?.name === 'Claude Code')
        throw new Error('Claude Code calls require individual request admission.');
      if (
        call?.method === 'tools/call' &&
        call.params?.name === 'agent_send' &&
        call.params.arguments &&
        typeof call.params.arguments === 'object'
      ) {
        const args = call.params.arguments as Record<string, unknown>;
        if (Object.hasOwn(args, 'ncfSendProof')) {
          call.params._meta = { ...call.params._meta, 'ncf/sendProof': args.ncfSendProof };
          delete args.ncfSendProof;
        }
      }
      if (call?.method === 'tools/call') {
        const client = session.mcp.server.getClientVersion()?.name;
        const permit = call.params?._meta?.[claudeCallMetaKey];
        if (client === 'Claude Code' || permit !== undefined) {
          if (
            client !== 'Claude Code' ||
            typeof permit !== 'string' ||
            typeof call.params?.name !== 'string' ||
            (typeof call.id !== 'string' && typeof call.id !== 'number')
          )
            throw new Error('The Claude Code call admission is unavailable.');
          // Hash the actual wire arguments before the SDK supplies Zod defaults.
          // The admission binds server-owned request/session identity; _meta
          // contributes only the opaque capability, never a claimed identity.
          this.service.claude.admitCall(
            permit,
            call.params.name,
            canonicalInputHash(call.params.arguments ?? {}),
            session.key,
            call.id,
            call.params.arguments && typeof call.params.arguments === 'object'
              ? (call.params.arguments as Record<string, unknown>).contextToken
              : undefined,
          );
        }
      }
      if (call?.method === 'notifications/cancelled') {
        const id = (call.params as { requestId?: unknown } | undefined)?.requestId;
        if (typeof id === 'string' || typeof id === 'number')
          this.responses.cancel(session.key, id);
      }
      if (
        call?.method === 'tools/call' &&
        (typeof call.id === 'string' || typeof call.id === 'number')
      ) {
        const scope = this.responses.begin(session.transport, session.key, call.id, res);
        if (
          (call.params?.name === 'agent_compact' ||
            call.params?.name === 'agent_send' ||
            call.params?.name === 'agent_connect') &&
          !v2Target &&
          this.service.settings.value.codexTransportToken
        ) {
          scope.transportIssue =
            req.headers['x-ncf-codex-transport'] === undefined
              ? 'transport-missing'
              : 'transport-mismatch';
          scope.codexTransport = secretMatches(
            req.headers['x-ncf-codex-transport'],
            this.service.settings.value.codexTransportToken,
          );
        }
        if (req.headers['x-ncf-chat-proof'] !== undefined) {
          try {
            if (v2Target || call.params?.name !== 'agent_send') throw changed();
            scope.manualSender = this.service.manualChats.authenticate(
              req.headers['x-ncf-chat-proof'],
              sessionId,
              Buffer.concat(chunks),
            );
          } catch {
            scope.manualSender = 'unverified';
          }
        }
        await this.responses.context.run(scope, () =>
          session.transport.handleRequest(req, res, body),
        );
      } else await session.transport.handleRequest(req, res, body);
      const current = this.sessions.get(session.transport.sessionId ?? '');
      if (current) current.lastActivity = Date.now();
      return;
    }
    const session = sessionId ? this.sessions.get(sessionId) : undefined;
    if (
      !session ||
      JSON.stringify(session.openCodeV2) !== JSON.stringify(v2Target) ||
      !['GET', 'DELETE'].includes(req.method ?? '')
    ) {
      reject(sessionId ? 404 : 400, 'Unknown MCP session');
      return;
    }
    if (req.method === 'GET') {
      session.lastActivity = Date.now();
      this.service.touchClientSession(session.key);
    }
    await session.transport.handleRequest(req, res);
  }
  /** One ndjson stream per live Claude Code helper; it carries wakes and keepalives only. */
  private async claudeHelper(
    req: IncomingMessage,
    res: ServerResponse,
    reject: (status: number, error: string) => void,
  ): Promise<void> {
    let size = 0;
    const chunks: Buffer[] = [];
    for await (const chunk of req) {
      size += (chunk as Buffer).length;
      if (size > 16384) {
        reject(413, 'Request too large');
        return;
      }
      chunks.push(Buffer.from(chunk));
    }
    if (!this.service.integrationsReady) {
      reject(503, 'The node is not ready to accept connections');
      return;
    }
    const body = helperHelloSchema.parse(JSON.parse(Buffer.concat(chunks).toString()));
    res.writeHead(200, { 'content-type': 'application/x-ndjson', 'cache-control': 'no-store' });
    res.socket?.setKeepAlive(true, 15000);
    let helper: ClaudeHelper | undefined;
    const closed = () => {
      if (helper) this.service.claude.detach(helper);
    };
    res.once('close', closed);
    try {
      helper = await this.service.claude.attach(body, {
        write: (line) => res.write(line),
        end: () => res.end(),
      });
      if (res.destroyed || res.writableEnded) this.service.claude.detach(helper);
    } catch {
      res.end(JSON.stringify({ type: 'error' }) + '\n');
    }
  }
  /** One ndjson stream per mod-held wake sink: claimed wake notices and keepalives only. */
  private async claudeWakeStream(
    req: IncomingMessage,
    res: ServerResponse,
    reject: (status: number, error: string) => void,
  ): Promise<void> {
    let size = 0;
    const chunks: Buffer[] = [];
    for await (const chunk of req) {
      size += (chunk as Buffer).length;
      if (size > 4096) {
        reject(413, 'Request too large');
        return;
      }
      chunks.push(Buffer.from(chunk));
    }
    if (!this.service.integrationsReady) {
      reject(503, 'The node is not ready to accept connections');
      return;
    }
    const body: unknown = JSON.parse(Buffer.concat(chunks).toString());
    res.writeHead(200, { 'content-type': 'application/x-ndjson', 'cache-control': 'no-store' });
    res.socket?.setKeepAlive(true, 15000);
    let sink: WakeSink | undefined;
    res.once('close', () => {
      if (sink) this.service.claude.detachWakeSink(sink);
    });
    try {
      sink = await this.service.claude.attachWakeSink(body, {
        write: (line) => res.write(line),
        end: () => res.end(),
      });
      if (res.destroyed || res.writableEnded) this.service.claude.detachWakeSink(sink);
    } catch {
      res.end(JSON.stringify({ type: 'error' }) + '\n');
    }
  }
  notify(event: unknown): void {
    for (const { mcp } of this.sessions.values())
      void mcp
        .sendLoggingMessage({ level: 'info', logger: 'ncf_agent_interconnect', data: event })
        .catch(() => {});
  }
  async close(): Promise<void> {
    this.invalidate();
    clearInterval(this.heartbeat);
    await Promise.all(
      [...this.sessions.values()].map(async (s) => {
        await s.mcp.close();
        await s.transport.close();
      }),
    );
    this.sessions.clear();
    if (this.server?.listening) {
      this.server.closeIdleConnections();
      await new Promise<void>((resolve) => this.server!.close(() => resolve()));
    }
  }
  /** Stop queued writes before the service can close/reopen in this process. */
  invalidate(): void {
    this.responses.close();
  }
}
