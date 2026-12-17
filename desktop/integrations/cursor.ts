import { mcpTransportIdentity } from './mcp-generation.js';
import { agentInstructions, agentTools } from '../shared/agent-tools.js';
import { cursorBridgeOutput } from './cursor-hook.js';
import { sendInputHash } from './send-hash.js';
import { cursorSendPending, sendInputSchema } from '../shared/send-input.js';
import { readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import {
  StreamableHTTPClientTransport,
  StreamableHTTPError,
} from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
  LoggingMessageNotificationSchema,
  type Tool,
} from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import { startAionBridge } from './aionui.js';

const descriptorSchema = z
  .object({ url: z.url(), token: z.string().regex(/^[a-f0-9]{64}$/) })
  .strict();
const aionRuntimeFields = [
  'AIONUI_BASE_URL',
  'AIONUI_USER_ID',
  'AIONUI_CONVERSATION_ID',
  'AIONUI_RUNTIME_TOKEN',
] as const;

export function cursorRuntime(env: NodeJS.ProcessEnv): 'cursor' | 'aionui' {
  const expectedReferences = aionRuntimeFields.every((field) => {
    const value = env[field];
    return value === undefined || value === '${env:' + field + '}';
  });
  const emptyReferences = aionRuntimeFields.every((field) => env[field] === '');
  return expectedReferences || emptyReferences ? 'cursor' : 'aionui';
}

class CursorNodeError extends Error {}

function nodeErrorMessage(error: unknown): string {
  if (error instanceof CursorNodeError) return error.message;
  if (error instanceof StreamableHTTPError && (error.code === 401 || error.code === 403))
    return 'The local node rejected authorization. Check the Cursor setup in NCF Agent Interconnect.';
  if (
    error instanceof Error &&
    (error.cause as NodeJS.ErrnoException | undefined)?.code === 'ECONNREFUSED'
  )
    return 'The local NCF Agent Interconnect node refused the connection.';
  return 'The result of the NCF operation is unavailable.';
}

function cursorTools(): Tool[] {
  return Object.entries(agentTools).map(([name, { shape, description, annotations }]) => {
    const published = { ...shape };
    // Cursor supplies this field through its native hook after the model's call.
    Reflect.deleteProperty(published, 'contextToken');
    const inputSchema = z.toJSONSchema(z.strictObject(published), {
      target: 'draft-7',
      io: 'input',
    }) as Tool['inputSchema'];
    return { name, description, annotations, inputSchema, execution: { taskSupport: 'forbidden' } };
  });
}

/** Stdio keeps Cursor hook context separate from the shared HTTP MCP transport. */
export async function startCursorBridge(nodeFile: string): Promise<{ close: () => Promise<void> }> {
  const catalog = cursorTools();
  const server = new Server(
    { name: 'ncf-agent-interconnect-cursor', version: '1' },
    { capabilities: { tools: {}, logging: {} }, instructions: agentInstructions },
  );
  let remote: Client | undefined;
  let current = '';
  let opening: { identity: string; result: Promise<Client> } | undefined;
  let closed = false;
  const descriptor = async () => {
    const raw = await readFile(nodeFile, 'utf8').catch(() => {
      throw new CursorNodeError(
        'The NCF connection file is unavailable. Start NCF Agent Interconnect.',
      );
    });
    let config: z.infer<typeof descriptorSchema>;
    try {
      config = descriptorSchema.parse(JSON.parse(raw));
    } catch {
      throw new CursorNodeError('The local NCF connection file is invalid.');
    }
    const url = new URL(config.url);
    if (
      url.protocol !== 'http:' ||
      url.hostname !== '127.0.0.1' ||
      url.pathname !== '/mcp' ||
      url.username ||
      url.password ||
      url.search ||
      url.hash
    )
      throw new CursorNodeError('The local NCF connection file is invalid.');
    return config;
  };
  const connect = async (): Promise<Client> => {
    const config = await descriptor();
    const identity = await mcpTransportIdentity(nodeFile, config);
    if (closed) throw new CursorNodeError('The Cursor MCP connection is closed.');
    if (opening) {
      if (opening.identity === identity) return opening.result;
      await opening.result.catch(() => {});
      return connect();
    }
    if (remote && current === identity) return remote;
    const result = (async () => {
      await remote?.close();
      remote = undefined;
      const client = new Client({ name: 'Cursor', version: '1' });
      client.onclose = () => {
        if (remote === client) {
          remote = undefined;
          current = '';
        }
      };
      client.setNotificationHandler(LoggingMessageNotificationSchema, (notification) =>
        server.notification(notification),
      );
      await client.connect(
        new StreamableHTTPClientTransport(new URL(config.url), {
          requestInit: { headers: { authorization: 'Bearer ' + config.token } },
        }),
      );
      if (closed) {
        await client.close();
        throw new CursorNodeError('The Cursor MCP connection is closed.');
      }
      remote = client;
      current = identity;
      return client;
    })().finally(() => {
      opening = undefined;
    });
    opening = { identity, result };
    return result;
  };
  server.setRequestHandler(ListToolsRequestSchema, () => ({ tools: catalog }));
  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    // The native hook completes this call after Cursor confirms which server actually ran.
    // Until then, keep the result inconclusive even if a hook is missing or interrupted.
    if (request.params.name === 'agent_send') {
      const args = sendInputSchema.safeParse(request.params.arguments);
      const text = args.success
        ? await cursorBridgeOutput(nodeFile, sendInputHash(args.data)).catch(
            () => cursorSendPending,
          )
        : cursorSendPending;
      return { isError: true, content: [{ type: 'text', text }] };
    }
    let client: Client | undefined;
    try {
      if (
        (request.params.name === 'agent_connect' || request.params.name === 'agent_rename') &&
        !request.params.arguments?.contextToken
      )
        throw new CursorNodeError(
          'Apply Cursor setup in NCF Agent Interconnect and restart Cursor.',
        );
      client = await connect();
      return await client.callTool(request.params);
    } catch (error) {
      if (client && remote === client) {
        remote = undefined;
        current = '';
        await client.close().catch(() => {});
      }
      return { isError: true, content: [{ type: 'text', text: nodeErrorMessage(error) }] };
    }
  });
  // Subscribe to node notifications when available without delaying stdio discovery.
  server.oninitialized = () => {
    void connect().catch(() => {});
  };
  server.onclose = () => {
    closed = true;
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

export function startAdaptiveCursorBridge(
  nodeFile: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<{ close: () => Promise<void> }> {
  return cursorRuntime(env) === 'aionui'
    ? startAionBridge(nodeFile, env)
    : startCursorBridge(nodeFile);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const index = process.argv.indexOf('--node-file');
  if (index < 0 || !process.argv[index + 1]) {
    process.stderr.write('The NCF Agent Interconnect node descriptor is missing.\n');
    process.exitCode = 1;
  } else
    startAdaptiveCursorBridge(process.argv[index + 1])
      .then((bridge) => {
        process.once('SIGTERM', () => void bridge.close());
        process.once('SIGINT', () => void bridge.close());
      })
      .catch(() => {
        process.stderr.write('The NCF Agent Interconnect Cursor bridge could not start.\n');
        process.exitCode = 1;
      });
}
