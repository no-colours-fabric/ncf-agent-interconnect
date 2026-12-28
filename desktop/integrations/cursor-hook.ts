import { argumentFailure } from '../shared/tool-contracts.js';
import { traceSupport } from './claude-diagnostics.js';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { cursorSendPending, sendInputSchema } from '../shared/send-input.js';
import path from 'node:path';
import { request } from 'node:http';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { z } from 'zod';

const descriptorSchema = z
  .object({ url: z.url(), token: z.string().regex(/^[a-f0-9]{64}$/) })
  .strict();
const contextTool =
  /^(?:MCP:)?(?:(?:ncf_agent_interconnect[:_])?(agent_connect)|ncf_agent_interconnect[:_](agent_rename))$/;

async function input(): Promise<Record<string, unknown>> {
  let value = '';
  for await (const chunk of process.stdin) {
    value += chunk.toString();
    if (value.length > 1024 * 1024) throw new Error('Cursor hook input is too large');
  }
  return JSON.parse(value || '{}') as Record<string, unknown>;
}

async function descriptor(filename: string): Promise<z.infer<typeof descriptorSchema>> {
  const parsed = descriptorSchema.parse(JSON.parse(await readFile(filename, 'utf8')));
  const url = new URL(parsed.url);
  if (
    url.protocol !== 'http:' ||
    url.hostname !== '127.0.0.1' ||
    url.pathname !== '/mcp' ||
    url.username ||
    url.password ||
    url.search ||
    url.hash
  )
    throw new Error('Invalid local NCF node');
  return parsed;
}

// Use only fixed stage names and HTTP status codes in the native hook log.
class CursorHookFailure extends Error {}

async function readHookSecret(nodeFile: string) {
  try {
    const value = await readFile(path.join(path.dirname(nodeFile), 'cursor-send.key'), 'utf8');
    return z
      .string()
      .regex(/^[0-9a-f]{64}$/)
      .parse(JSON.parse(value));
  } catch {
    throw new CursorHookFailure('hook key unavailable or invalid');
  }
}

async function post(
  nodeFile: string,
  route: string,
  body: unknown,
  timeout?: number,
): Promise<Record<string, unknown>> {
  const node = await descriptor(nodeFile).catch(() => {
    throw new CursorHookFailure('node descriptor unavailable or invalid');
  });
  const hookSecret = await readHookSecret(nodeFile);
  const url = new URL(route, node.url);
  return new Promise<Record<string, unknown>>((resolve, reject) => {
    const client = request(
      url,
      {
        method: 'POST',
        headers: {
          authorization: 'Bearer ' + node.token,
          'x-ncf-cursor-hook': hookSecret,
          'content-type': 'application/json',
        },
        ...(timeout ? { signal: AbortSignal.timeout(timeout) } : {}),
      },
      (response) => {
        let result = '';
        response.setEncoding('utf8');
        response.on('data', (chunk) => {
          result += chunk;
          if (result.length > 1024 * 1024)
            client.destroy(new Error('Cursor hook response is too large'));
        });
        response.on('error', reject);
        response.on('end', () => {
          if (response.statusCode !== 200)
            reject(new CursorHookFailure('HTTP ' + response.statusCode));
          else {
            try {
              resolve(JSON.parse(result || '{}') as Record<string, unknown>);
            } catch {
              reject(new CursorHookFailure('invalid node response'));
            }
          }
        });
      },
    );
    client.on('error', reject);
    client.end(JSON.stringify(body));
  });
}

async function postWithRecovery(
  nodeFile: string,
  route: string,
  body: unknown,
): Promise<Record<string, unknown>> {
  const deadline = Date.now() + 30000;
  for (;;) {
    try {
      return await post(nodeFile, route, body);
    } catch (error) {
      if (Date.now() >= deadline) throw error;
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
  }
}

function toolInput(value: unknown): Record<string, unknown> | undefined {
  if (value && typeof value === 'object' && !Array.isArray(value))
    return value as Record<string, unknown>;
  if (typeof value === 'string') {
    try {
      const parsed: unknown = JSON.parse(value);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed))
        return parsed as Record<string, unknown>;
    } catch {}
  }
  return undefined;
}

// Grok Build serializes only text blocks and discards MCP metadata. Carry
// the one-use correlation value through postToolUse, never in the final result.
export async function cursorBridgeOutput(nodeFile: string, hash: string) {
  const { witness } = await post(
    nodeFile,
    '/integrations/cursor/send',
    { event: 'bridge', hash },
    5000,
  );
  return typeof witness === 'string' && /^[A-Za-z0-9_-]{16}$/.test(witness)
    ? cursorSendPending + ' ' + witness
    : cursorSendPending;
}

export async function runCursorHook(
  nodeFile: string,
  event: string,
  raw: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const conversationId = raw.conversation_id ?? raw.session_id;
  if (typeof conversationId !== 'string')
    return event === 'beforeSubmitPrompt' ? { continue: true } : {};
  if (event === 'beforeMCPExecution' || event === 'postToolUse') {
    const before = event === 'beforeMCPExecution';
    const ignore = before ? { permission: 'allow' } : {};
    const tool = String(raw.tool_name ?? '').replace(/^MCP:/, '');
    if (
      ![
        'agent_send',
        'ncf_agent_interconnect_agent_send',
        'ncf_agent_interconnect:agent_send',
      ].includes(tool)
    )
      return ignore;
    const log = (code: string) =>
      traceSupport(path.dirname(nodeFile), 'cursor.' + (before ? 'before' : 'after') + '.' + code);
    let alias = false;
    let witness: string | undefined;
    if (before) {
      const bridge = fileURLToPath(
        new URL('./cursor' + path.extname(fileURLToPath(import.meta.url)), import.meta.url),
      );
      const command = [process.execPath, bridge, '--node-file', nodeFile].join(' ');
      // The host falls back to its provider identifier when argv is unavailable.
      alias = raw.command === raw.mcp_server_name && typeof raw.command === 'string';
      if (
        !['ncf_agent_interconnect', 'user-ncf_agent_interconnect'].includes(
          String(raw.mcp_server_name),
        ) ||
        (!alias && raw.command !== command) ||
        raw.url ||
        raw.mcp_server_url
      ) {
        log(
          raw.url || raw.mcp_server_url
            ? 'remote'
            : !['ncf_agent_interconnect', 'user-ncf_agent_interconnect'].includes(
                  String(raw.mcp_server_name),
                )
              ? 'server'
              : 'command',
        );
        return ignore;
      }
    } else {
      const output = toolInput(raw.tool_output);
      if (
        !output ||
        output.isError !== true ||
        !Array.isArray(output.content) ||
        output.content.length !== 1 ||
        output.content[0]?.type !== 'text' ||
        typeof output.content[0]?.text !== 'string'
      ) {
        log('output');
        return {};
      }
      const text = output.content[0].text;
      if (text !== cursorSendPending) {
        if (!text.startsWith(cursorSendPending + ' ')) {
          log('marker');
          return {};
        }
        witness = text.slice(cursorSendPending.length + 1);
        if (!witness || !/^[A-Za-z0-9_-]{16}$/.test(witness)) {
          log('witness');
          return {};
        }
      }
    }
    const args = toolInput(raw.tool_input);
    const invalid = argumentFailure('agent_send', args ?? {});
    if (invalid)
      return before
        ? { permission: 'deny', user_message: invalid.structuredContent!.description as string }
        : {};
    const parsed = sendInputSchema.safeParse(args);
    if (!parsed.success || typeof raw.tool_use_id !== 'string' || !raw.tool_use_id.length) {
      log('arguments');
      if (!before) return {};
      return {
        permission: 'deny',
        user_message:
          args && Object.hasOwn(args, 'connectionId')
            ? 'No message was sent. Call agent_send again without connectionId.'
            : 'No message was sent. Check the agent_send arguments and Cursor integration.',
      };
    }
    try {
      const outcome = await post(
        nodeFile,
        '/integrations/cursor/send',
        {
          event,
          conversationId,
          callId: raw.tool_use_id,
          ...(alias && { alias: true }),
          ...(witness && { witness }),
          args: parsed.data,
        },
        before ? 10000 : 55000,
      );
      if (before) return { permission: 'allow' };
      if (outcome.bridgeMissing)
        process.stderr.write('NCF Cursor postToolUse: missing bridge confirmation\n');
      if (!outcome.result) {
        log(outcome.bridgeMissing ? 'bridge-missing' : 'pending-missing');
        if (!witness) return {};
        return {
          updated_mcp_tool_output: {
            isError: true,
            content: [{ type: 'text', text: cursorSendPending }],
          },
        };
      }
      return {
        updated_mcp_tool_output: {
          content: [{ type: 'text', text: JSON.stringify(outcome.result) }],
          isError: outcome.isError === true,
        },
      };
    } catch (error) {
      const code = (error as NodeJS.ErrnoException)?.code;
      const reason =
        error instanceof CursorHookFailure
          ? error.message
          : code === 'ABORT_ERR'
            ? 'local request deadline'
            : code === 'ECONNREFUSED'
              ? 'connection refused'
              : code === 'ECONNRESET'
                ? 'connection reset'
                : 'local request failed';
      const reasons: Record<string, string> = {
        'hook key unavailable or invalid': 'key',
        'node descriptor unavailable or invalid': 'descriptor',
        'invalid node response': 'response',
        'local request deadline': 'timeout',
        'connection refused': 'refused',
        'connection reset': 'reset',
      };
      log(
        /^HTTP [1-5]\d\d$/.test(reason) ? 'http-' + reason.slice(5) : (reasons[reason] ?? 'failed'),
      );
      process.stderr.write(`NCF Cursor ${event}: ${reason}\n`);
      if (before)
        return {
          permission: 'deny',
          user_message:
            'No message was sent. Check that NCF Agent Interconnect is running and Cursor setup is applied.',
        };
      return {
        updated_mcp_tool_output: {
          isError: true,
          content: [
            {
              type: 'text',
              text: cursorSendPending,
            },
          ],
        },
      };
    }
  }
  if (event === 'preToolUse') {
    const toolName = typeof raw.tool_name === 'string' ? raw.tool_name : '';
    const args = toolInput(raw.tool_input);
    const matched = contextTool.exec(toolName);
    const operation = matched?.[1] ?? matched?.[2];
    if (!operation || !args) return { permission: 'allow' };
    try {
      const ticket = await post(
        nodeFile,
        '/integrations/cursor/context',
        {
          conversationId,
          workspaceRoots: Array.isArray(raw.workspace_roots) ? raw.workspace_roots : [],
          toolName: operation,
          ...(operation === 'agent_rename'
            ? { rename: { connectionId: args.connectionId, nickname: args.nickname } }
            : {}),
        },
        10000,
      );
      const contextToken = z.uuid().parse(ticket.contextToken);
      return { permission: 'allow', updated_input: { ...args, contextToken } };
    } catch {
      if (operation === 'agent_rename') {
        const { contextToken: _discarded, ...input } = args;
        return { permission: 'allow', updated_input: input };
      }
      return { permission: 'allow' };
    }
  }
  const base = { event, conversationId };
  if (event === 'beforeSubmitPrompt') {
    const prompt = typeof raw.prompt === 'string' ? raw.prompt : '';
    const promptHash = createHash('sha256').update(prompt).digest('hex');
    await post(nodeFile, '/integrations/cursor/hook', { ...base, promptHash }, 5000).catch(
      () => {},
    );
    return { continue: true };
  }
  if (event === 'sessionEnd') {
    await post(nodeFile, '/integrations/cursor/hook', base, 5000).catch(() => {});
    return {};
  }
  if (event === 'stop') {
    try {
      return await postWithRecovery(nodeFile, '/integrations/cursor/hook', {
        ...base,
        status: raw.status,
      });
    } catch {
      return {};
    }
  }
  return {};
}

// Signal only. The existing stop hook remains the sole content receiver.
export async function watchCursorInbox(
  nodeFile: string,
  target: string,
  write: (line: string) => void,
) {
  if (!/^[0-9a-f]{64}$/.test(target)) throw new Error('Invalid watch target');
  let after = 0;
  let delay = 250;
  for (;;) {
    const result = await post(nodeFile, '/integrations/cursor/hook', {
      event: 'watch',
      target,
      after,
    }).catch(() => ({ status: 'restart' }) as Record<string, unknown>);
    if (result.status === 'restart') {
      await new Promise((resolve) => setTimeout(resolve, delay));
      delay = Math.min(delay * 2, 15000);
      continue;
    }
    if (result.status === 'closed' || result.status === 'duplicate') return;
    if (
      result.status !== 'signal' ||
      typeof result.after !== 'number' ||
      !Number.isSafeInteger(result.after) ||
      result.after <= after
    )
      throw new Error('Invalid watch response');
    after = result.after;
    delay = 250;
    write('NCF_INBOX_PENDING\n');
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const nodeIndex = process.argv.indexOf('--node-file');
  const eventIndex = process.argv.indexOf('--event');
  const nodeFile = nodeIndex >= 0 ? process.argv[nodeIndex + 1] : undefined;
  const event = eventIndex >= 0 ? process.argv[eventIndex + 1] : undefined;
  if (!nodeFile || !event) process.stdout.write('{}');
  else if (event === 'watch') {
    const index = process.argv.indexOf('--target');
    void watchCursorInbox(nodeFile, index >= 0 ? process.argv[index + 1] : '', (line) =>
      process.stdout.write(line),
    ).catch(() => {
      process.exitCode = 1;
    });
  } else
    input()
      .then((raw) => runCursorHook(nodeFile, event, raw))
      .then((result) => process.stdout.write(JSON.stringify(result)))
      .catch(() => process.stdout.write('{}'));
}
