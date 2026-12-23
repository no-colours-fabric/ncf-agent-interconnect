// Isolated Codex app-server. Does not load a user's profile or contact a provider.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { spawn } from 'node:child_process';
import { CodexQueueAdapter } from '../desktop/core/codex-queue.js';
const cli = process.argv[2];
assert.ok(path.isAbsolute(cli));
const dir = await mkdtemp(path.join(os.tmpdir(), 'compact-qa-'));
let count = 0;
const server = createServer(async (req, res) => {
  for await (const chunk of req) {
  }
  if (!req.url.endsWith('/responses')) {
    res.writeHead(404);
    res.end();
    return;
  }
  count++;
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  const send = (x) => res.write('data: ' + JSON.stringify(x) + '\n\n');
  const id = 'resp_' + randomUUID();
  send({ type: 'response.created', response: { id, status: 'in_progress' } });
  send({
    type: 'response.output_item.done',
    output_index: 0,
    item: {
      type: 'message',
      id: 'msg_' + randomUUID(),
      role: 'assistant',
      status: 'completed',
      content: [{ type: 'output_text', text: 'Fixture summary' }],
    },
  });
  send({
    type: 'response.completed',
    response: {
      id,
      status: 'completed',
      usage: { input_tokens: 40, output_tokens: 5, total_tokens: 45 },
    },
  });
  res.end();
}).listen(0, '127.0.0.1');
await once(server, 'listening');
const pending = new Map();
let proc;
try {
  await writeFile(
    path.join(dir, 'config.toml'),
    [
      'model_provider = "fixture"',
      'model = "gpt-5.1"',
      'approval_policy = "never"',
      'sandbox_mode = "read-only"',
      '[model_providers.fixture]',
      'name = "Fixture"',
      'wire_api = "responses"',
      'base_url = "http://127.0.0.1:' + server.address().port + '/v1"',
      'request_max_retries = 0',
      'stream_max_retries = 0',
    ].join('\n'),
  );
  proc = spawn(cli, ['app-server', '--listen', 'stdio://'], {
    cwd: dir,
    env: {
      PATH: '/usr/bin:/bin',
      HOME: dir,
      CODEX_HOME: dir,
      TMPDIR: dir,
      XDG_CONFIG_HOME: dir,
      NO_PROXY: '127.0.0.1',
      HTTPS_PROXY: 'http://127.0.0.1:1',
    },
    stdio: ['pipe', 'pipe', 'ignore'],
  });
  const send = (msg) => proc.stdin.write(JSON.stringify(msg) + '\n');
  const rpc = async (method, params) =>
    new Promise((yes, no) => {
      const id = randomUUID();
      const timer = setTimeout(() => no(Error('timeout ' + method)), 15000);
      pending.set(id, (r) => {
        clearTimeout(timer);
        pending.delete(id);
        if (r.error) no(Error(method + ' ' + r.error.code + ' ' + r.error.message.slice(0, 120)));
        else yes(r.result);
      });
      send({ id, method, params });
    });
  let completed = 0;
  createInterface({ input: proc.stdout }).on('line', (line) => {
    const msg = JSON.parse(line);
    if (msg.id) pending.get(msg.id)?.(msg);
    if (msg.method === 'turn/completed') {
      completed++;
      console.log(
        'turn',
        msg.params.turn.status,
        msg.params.turn.items?.map((i) => i.type),
      );
    }
  });
  await rpc('initialize', {
    clientInfo: { name: 'ncf_qa', version: '1.0.0' },
    capabilities: { experimentalApi: true },
  });
  send({ method: 'initialized' });
  const newChat = async () =>
    (
      await rpc('thread/start', {
        cwd: dir,
        modelProvider: 'fixture',
        model: 'gpt-5.1',
        ephemeral: false,
      })
    ).thread.id;
  const threadId = await newChat(),
    other = await newChat();
  await rpc('turn/start', { threadId, input: [{ type: 'text', text: 'Isolated greeting' }] });
  for (let i = 0; i < 100 && !completed; i++) await new Promise((r) => setTimeout(r, 100));
  assert.equal(completed, 1);
  const adapter = new CodexQueueAdapter(
    { id: randomUUID(), kind: 'codex-desktop', threadId, label: 'probe' },
    () => {},
    undefined,
    undefined,
    async (_p, _s, op) =>
      op(async (m, p) => {
        assert.equal(p.threadId, threadId);
        try {
          const reply = await rpc(m, p);
          if (m === 'thread/turns/list' && p.itemsView && count < 4)
            console.log(
              'history',
              reply.data.map((t) => [t.status, t.items?.map((i) => i.type)]),
            );
          return reply;
        } catch (e) {
          console.log(e.message);
          throw e;
        }
      }),
  );
  const end = Date.now() + 12000;
  const status = await adapter.compact({
    binding: { chatId: threadId },
    current: () => Date.now() < end,
    id: randomUUID(),
    signal: new AbortController().signal,
  });
  console.log('Compact', status, 'requests', count);
  assert.equal(status, 'completed');
  assert.equal(
    (await rpc('thread/read', { threadId: other, includeTurns: false })).thread.id,
    other,
  );
  assert.equal(completed, 2);
  assert.equal(count, 2);
  await adapter.stop();
} finally {
  if (proc?.exitCode === null) {
    proc.kill();
    await once(proc, 'exit');
  }
  server.closeAllConnections();
  server.close();
  await rm(dir, { recursive: true, force: true });
}
