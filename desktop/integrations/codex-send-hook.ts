import { traceSupport } from './claude-diagnostics.js';
import { chatEvent, errorCode } from './diagnostic-codes.js';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { traceCodex } from './claude-diagnostics.js';
import { z } from 'zod';
import { connectInputHash, sendInputHash } from './send-hash.js';

const eventSchema = z.object({
  hook_event_name: z.literal('PreToolUse'),
  tool_name: z.enum([
    'mcp__ncf_agent_interconnect__agent_send',
    'mcp__ncf_agent_interconnect__agent_connect',
  ]),
  session_id: z.uuid(),
  turn_id: z.uuid(),
  tool_use_id: z.string().min(1).max(256),
  review_only: z.boolean().optional(),
  agent_id: z.unknown().optional(),
  agent_type: z.unknown().optional(),
  tool_input: z.record(z.string(), z.unknown()),
});

export async function runCodexSendHook(directory: string, value: unknown) {
  const parsed = eventSchema.safeParse(value);
  if (!parsed.success) {
    traceCodex(directory, 'hook.invalid-event');
    for (const issue of parsed.error.issues) {
      const name = 'hook.invalid-' + String(issue.path[0]);
      if (chatEvent(name)) traceCodex(directory, name);
    }
    return {};
  }
  if (parsed.data.review_only || parsed.data.agent_id || parsed.data.agent_type) {
    traceCodex(directory, parsed.data.review_only ? 'hook.review-only' : 'hook.subagent');
    return {};
  }
  const event = parsed.data;
  let stage = 'descriptor';
  try {
    const config = z
      .object({ url: z.url(), token: z.string().regex(/^[0-9a-f]{64}$/) })
      .parse(JSON.parse(await readFile(path.join(directory, 'node.json'), 'utf8')));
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
      throw new Error('Invalid NCF descriptor');
    stage = 'key';
    const key = z
      .string()
      .regex(/^[0-9a-f]{64}$/)
      .parse(JSON.parse(await readFile(path.join(directory, 'codex-send.key'), 'utf8')));
    const connecting = event.tool_name === 'mcp__ncf_agent_interconnect__agent_connect';
    const route = connecting ? '/integrations/codex/connect' : '/integrations/codex/send';
    stage = 'request';
    const res = await fetch(new URL(route, url), {
      method: 'POST',
      redirect: 'error',
      signal: AbortSignal.timeout(5000),
      headers: {
        'content-type': 'application/json',
        authorization: 'Bearer ' + config.token,
        'x-ncf-codex-hook': key,
      },
      body: JSON.stringify({
        thread: event.session_id,
        turn: event.turn_id,
        call: event.tool_use_id,
        hash: connecting ? connectInputHash(event.tool_input) : sendInputHash(event.tool_input),
        ...(connecting && { nickname: event.tool_input.nickname }),
      }),
    });
    if (!res.ok) {
      traceCodex(directory, 'hook.http-' + res.status);
      throw new Error('NCF could not register the current chat invocation');
    }
    traceCodex(directory, connecting ? 'connect.hook-registered' : 'send.hook-registered');
    return {};
  } catch (error) {
    traceSupport(directory, 'hook.' + stage, errorCode(error));
    throw error;
  }
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of process.stdin) {
      size += chunk.length;
      if (size > 1024 * 1024) throw new Error();
      chunks.push(Buffer.from(chunk));
    }
    await runCodexSendHook(
      process.argv[2],
      JSON.parse(
        Buffer.concat(chunks)
          .toString('utf8')
          .replace(/^\uFEFF/, ''),
      ),
    );
  } catch {
    if (process.argv[2]) traceCodex(process.argv[2], 'hook.registration-failed');
  }
  process.stdout.write('{}');
}
