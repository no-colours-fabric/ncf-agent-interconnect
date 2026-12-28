import { argumentFailure } from '../shared/tool-contracts.js';
import { mcpTransportIdentity } from './mcp-generation.js';
import { readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
  LoggingMessageNotificationSchema,
  type LoggingMessageNotification,
} from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import { sendInputHash } from './send-hash.js';

const descriptorSchema = z
  .object({ url: z.url(), token: z.string().regex(/^[a-f0-9]{64}$/) })
  .strict();
// Cursor leaves an unresolved environment reference as literal text.
const resolvedRuntimeValue = (value: string) =>
  !/\$\{(?:env:)?[A-Za-z_][A-Za-z0-9_]*(?::-[^}]*)?\}/.test(value);
const contextSchema = z
  .object({
    baseUrl: z.url().refine(resolvedRuntimeValue),
    userId: z.string().min(1).max(200).refine(resolvedRuntimeValue),
    sessionId: z.string().min(1).max(200).refine(resolvedRuntimeValue),
    runtimeToken: z.string().min(1).max(8192).refine(resolvedRuntimeValue),
  })
  .strict();
export function aionRuntimeContext(env: NodeJS.ProcessEnv): z.infer<typeof contextSchema> {
  const values = {
    baseUrl: env.AIONUI_BASE_URL,
    userId: env.AIONUI_USER_ID,
    sessionId: env.AIONUI_CONVERSATION_ID,
    runtimeToken: env.AIONUI_RUNTIME_TOKEN,
  };
  const context = contextSchema.safeParse(values);
  if (!context.success) {
    const fields = {
      baseUrl: 'AIONUI_BASE_URL',
      userId: 'AIONUI_USER_ID',
      sessionId: 'AIONUI_CONVERSATION_ID',
      runtimeToken: 'AIONUI_RUNTIME_TOKEN',
    } as const;
    const missing: string[] = [];
    const invalid: string[] = [];
    for (const field of Object.keys(fields) as (keyof typeof fields)[]) {
      if (values[field] === undefined) missing.push(fields[field]);
      else if (!contextSchema.shape[field].safeParse(values[field]).success)
        invalid.push(fields[field]);
    }
    const details = [
      missing.length ? `Missing fields: ${missing.join(', ')}.` : '',
      invalid.length ? `Invalid fields: ${invalid.join(', ')}.` : '',
    ]
      .filter(Boolean)
      .join(' ');
    throw new Error(
      `This MCP integration requires the current AionUi agent runtime. ${details} Restart the agent in AionUi after setup.`,
    );
  }
  return context.data;
}
/** Stdio MCP owns the host-provided context; no session IDs are requested from the model. */
export async function startAionBridge(
  nodeFile: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<{ close: () => Promise<void> }> {
  let forwardLog: (notification: LoggingMessageNotification) => Promise<void> = async () => {};
  let remote: Client | undefined,
    current = '';
  let loading: Promise<Client> | undefined;
  const descriptor = async () => {
    const parsed = descriptorSchema.safeParse(JSON.parse(await readFile(nodeFile, 'utf8')));
    if (!parsed.success) throw new Error('Start NCF Agent Interconnect before connecting MCP.');
    const url = new URL(parsed.data.url);
    if (
      url.protocol !== 'http:' ||
      url.hostname !== '127.0.0.1' ||
      url.pathname !== '/mcp' ||
      url.username ||
      url.password ||
      url.search ||
      url.hash
    )
      throw new Error('The local NCF connection is invalid.');
    return parsed.data;
  };
  const connect = async () => {
    const config = await descriptor();
    const identity = await mcpTransportIdentity(nodeFile, config);
    if (remote && current === identity) return remote;
    if (loading) return loading;
    loading = (async () => {
      await remote?.close();
      remote = undefined;
      const client = new Client({ name: 'AionUi', version: '1' });
      client.onclose = () => {
        if (remote === client) {
          remote = undefined;
          current = '';
        }
      };
      client.setNotificationHandler(LoggingMessageNotificationSchema, async (notification) => {
        await forwardLog(notification);
      });
      await client.connect(
        new StreamableHTTPClientTransport(new URL(config.url), {
          requestInit: { headers: { authorization: 'Bearer ' + config.token } },
        }),
      );
      remote = client;
      current = identity;
      return client;
    })().finally(() => {
      loading = undefined;
    });
    return loading;
  };
  const initial = await connect();
  const server = new Server(
    { name: 'ncf-agent-interconnect-aionui', version: '1' },
    { capabilities: { tools: {}, logging: {} }, instructions: initial.getInstructions() },
  );
  forwardLog = (notification) => server.notification(notification);
  server.setRequestHandler(ListToolsRequestSchema, async () => {
    try {
      const result = await (await connect()).listTools();
      return {
        ...result,
        tools: result.tools.map((tool) => {
          if (tool.name !== 'agent_connect' && tool.name !== 'agent_rename') return tool;
          const inputSchema = structuredClone(tool.inputSchema);
          if (inputSchema.properties) delete inputSchema.properties.contextToken;
          return { ...tool, inputSchema };
        }),
      };
    } catch {
      throw new Error('The local NCF node is unavailable. Start it and reconnect MCP.');
    }
  });
  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const invalid = argumentFailure(request.params.name, request.params.arguments ?? {});
    if (invalid) return invalid;
    let submitted = false;
    try {
      const client = await connect();
      const args = { ...request.params.arguments };
      const send = request.params.name === 'agent_send';
      delete args.ncfSendProof;
      if (
        send ||
        request.params.name === 'agent_connect' ||
        request.params.name === 'agent_rename'
      ) {
        delete args.contextToken;
        const context = aionRuntimeContext(env);
        const config = await descriptor();
        const response = await fetch(new URL('/integrations/aionui/context', config.url), {
          method: 'POST',
          headers: { 'content-type': 'application/json', authorization: 'Bearer ' + config.token },
          body: JSON.stringify({
            ...context,
            ...(send && { sendHash: sendInputHash(args) }),
            ...(request.params.name === 'agent_rename'
              ? { rename: { connectionId: args.connectionId, nickname: args.nickname } }
              : {}),
          }),
          redirect: 'error',
          signal: AbortSignal.timeout(15000),
        });
        if (!response.ok)
          throw new Error(
            'AionUi chat verification failed. Pair AionUi in NCF Applications and restart this agent.',
          );
        const ticket = z.object({ contextToken: z.uuid() }).safeParse(await response.json());
        if (!ticket.success) throw new Error('AionUi chat verification failed.');
        if (send) args.ncfSendProof = ticket.data.contextToken;
        else args.contextToken = ticket.data.contextToken;
      }
      // A failed tool request is never replayed: its effects may already be durable.
      submitted = true;
      return await client.callTool({ ...request.params, arguments: args });
    } catch (error) {
      const previous = remote;
      remote = undefined;
      current = '';
      await previous?.close().catch(() => {});
      const message =
        error instanceof Error &&
        (error.message.startsWith('This MCP integration requires') ||
          error.message.startsWith('AionUi chat verification failed'))
          ? error.message
          : !submitted && request.params.name === 'agent_send'
            ? 'No message was sent. Restore this chat’s AionUi integration before sending.'
            : 'Request result unavailable. Stop.';
      return { isError: true, content: [{ type: 'text', text: message }] };
    }
  });
  server.onclose = () => {
    void remote?.close();
  };
  await server.connect(new StdioServerTransport());
  return {
    close: async () => {
      await server.close();
      await remote?.close();
    },
  };
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const index = process.argv.indexOf('--node-file');
  if (index < 0 || !process.argv[index + 1]) {
    process.stderr.write('The NCF node descriptor is missing.\n');
    process.exitCode = 1;
  } else
    startAionBridge(process.argv[index + 1])
      .then((bridge) => {
        process.once('SIGTERM', () => void bridge.close());
        process.once('SIGINT', () => void bridge.close());
      })
      .catch(() => {
        process.stderr.write('The NCF AionUi bridge could not start.\n');
        process.exitCode = 1;
      });
}
