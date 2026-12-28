import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { mkdtemp, rm, mkdir, writeFile, readFile } from 'node:fs/promises';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { execFile } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { NodeService } from '../desktop/core/service.js';
import { mcpRead } from './fixtures/mcp-read.js';
import { openCodeV2ProductFixture } from './fixtures/opencode-v2-host.js';
import { nicknameKey } from '../desktop/shared/contracts.js';
import { CodexQueueAdapter } from '../desktop/core/codex-queue.js';
import { OpenCodeAdapter } from '../desktop/core/adapters.js';
import { claudeFixture, FakeHelper } from './claude-code-fixture.js';
async function fixture(t: test.TestContext) {
  const root = await mkdtemp(path.join(tmpdir(), 'NCF CLI ü '));
  const service = new NodeService(root);
  await service.open();
  t.after(async () => {
    await service.close();
    await rm(root, { recursive: true, force: true });
  });
  const dir = path.join(root, 'Integrations');
  const cli = async (node: string, to: string, text: string, code: number) => {
    const args = ['notify', '--to', to, '--node', node, '--text', text];
    return invoke(args, code);
  };
  const invoke = async (args: string[], code: number) => {
    const [file, ...argv] =
      process.platform === 'win32'
        ? [process.execPath, path.join(dir, 'ncfai.mjs'), dir, ...args]
        : [path.join(dir, 'ncfai'), ...args];
    const result = await new Promise<{ stdout: string; code: unknown }>((resolve) =>
      execFile(file, argv, { timeout: 10000 }, (err, stdout) =>
        resolve({ stdout, code: err?.code ?? 0 }),
      ),
    );
    assert.equal(result.code, code, result.stdout);
    return JSON.parse(result.stdout);
  };
  const grant = async (node: string, to: string, scope = 'notifications') => {
    const grants = path.join(dir, scope);
    await mkdir(grants, { recursive: true });
    const key = createHash('sha256')
      .update(JSON.stringify([node, nicknameKey(to)]))
      .digest('hex');
    const token = randomBytes(32).toString('hex');
    await writeFile(path.join(grants, key), token, { mode: 0o600 });
    return token;
  };
  const connect = (nickname: string) => {
    const r = service.connect({ client: 'MCP', nickname });
    if (r.status !== 'connected') throw Error(r.status);
    return r.binding;
  };
  return { service, dir, cli, invoke, grant, connect, node: service.settings.value.nodeId };
}
async function until(check: () => unknown) {
  for (let i = 0; i < 250; i++) {
    if (check()) return;
    await delay(20);
  }
  throw Error('deadline');
}
test('ncfai CLI accepts only granted notifications, persists them without a sender or reply, leaves ordinary names intact', async (t) => {
  const { service, cli, node, grant, connect } = await fixture(t);
  const b = connect('Ветер');
  assert.equal((await cli(node, 'Ветер', 'one', 1)).status, 'rejected');
  const secret = await grant(node, 'Ветер');
  const other = connect('Other');
  assert.equal(
    (
      await service.notifyAutomation(
        { node, to: 'Other', id: randomUUID(), text: 'bad' },
        'Bearer ' + secret,
      )
    ).status,
    'rejected',
  );
  const r = await cli(node, 'ветер', 'one', 0);
  assert.equal(r.status, 'accepted');
  assert.equal(service.store.list().length, 2);
  await service.stop();
  await service.start();
  const page = (await mcpRead(service, b.connectionId)) as {
    messages: { replyRef?: string; presentation: string }[];
  };
  assert.equal(page.messages.length, 1);
  const row = page.messages[0];
  assert.equal(row.replyRef, undefined);
  assert.match(row.presentation, /From: Auto Notifier/);
  assert.doesNotMatch(row.presentation, /Reply-To|agent_send/);
  assert.equal(service.store.get(r.id, 'in')?.envelope.text, 'one');
  assert.equal(
    service.store.list().find((a) => a.binding?.connectionId === other.connectionId)?.messageCount,
    0,
  );
  const normal = connect('Auto Notifier');
  await service.send({
    connectionId: normal.connectionId,
    recipientNode: node,
    recipientNickname: 'Ветер',
    text: 'normal',
  });
  const normalPage = (await mcpRead(service, b.connectionId)) as typeof page;
  assert.ok(normalPage.messages[1].replyRef);
});
test('CLI does not replay when the node response is lost', async (t) => {
  const { dir, node, grant, cli } = await fixture(t);
  await grant(node, 'A');
  let calls = 0;
  const server = createServer((req, res) => {
    calls++;
    res.destroy();
  }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => {
    server.close();
  });
  const addr = server.address();
  assert.ok(addr && typeof addr === 'object');
  await writeFile(
    path.join(dir, 'notify.json'),
    JSON.stringify({ nodeId: node, url: 'http://127.0.0.1:' + addr.port + '/mcp' }),
  );
  assert.equal((await cli(node, 'A', 'test', 2)).status, 'unknown');
  assert.equal(calls, 1);
});
test('paired nodes with equal agent names route CLI and Compact only to the chosen node', async (t) => {
  const a = await fixture(t),
    b = await fixture(t);
  const first = a.connect('Same'),
    second = b.connect('Same');
  await a.service.network.join(b.service.snapshot().peerUrl, b.service.network.accessCode().code);
  await until(() => a.service.network.canAutomate(b.node));
  await a.grant(b.node, 'Same');
  const result = await a.cli(b.node, 'Same', 'remote', 0);
  await until(() => b.service.store.get(result.id, 'in')?.state === 'ready');
  assert.equal(a.service.store.get(result.id, 'in'), undefined);
  assert.equal(b.service.store.list().length, 1);
  let invoked = 0;
  const adapter = b.service.adapters.get(second.adapterId);
  adapter.compact = async (job) => {
    assert.equal(job.binding.chatId, second.chatId);
    invoked++;
    return 'completed';
  };
  const answer = await a.service.compactions.request(first, {
    agent: 'Same',
    node: b.node,
    waitMs: 2000,
  });
  assert.equal(answer.status, 'completed');
  assert.equal(
    (await a.service.compactions.request(first, { node: b.node, operationId: answer.operationId }))
      .status,
    'completed',
  );
  assert.equal(invoked, 1);
  const command = ['compact', '--agent', 'Same', '--node', b.node, '--wait-ms', '2000'];
  assert.equal((await a.invoke(command, 1)).status, 'rejected');
  await a.grant(b.node, 'Same', 'compact');
  const remote = await a.invoke(command, 0);
  assert.equal(remote.status, 'completed');
  assert.equal(
    (await a.invoke([...command, '--operation-id', remote.operationId], 0)).status,
    'completed',
  );
  assert.equal(invoked, 2);
  assert.equal((await a.service.compactions.request(first, {})).status, 'unsupported');
  t.mock.method(a.service.network, 'canAutomate', () => false);
  assert.equal((await a.cli(b.node, 'Same', 'legacy', 1)).status, 'rejected');
  assert.equal(
    (await a.service.compactions.request(first, { agent: 'Same', node: b.node })).status,
    'unsupported',
  );
});
test('MCP exact v2 self and sibling compactions require matching native manual events', async (t) => {
  const { host, call, service } = await openCodeV2ProductFixture(t);
  const a = host.addSession('ses_first'),
    b = host.addSession('ses_second');
  const calls: { sessionID: string; id: string }[] = [];
  Object.assign(host.context.session, {
    compact: async (input: { sessionID: string; id: string }) => {
      calls.push(input);
      if (input.sessionID === b) throw Error('Lost command response after admission');
    },
  });
  for (const [id, nickname] of [
    [a, 'First'],
    [b, 'Second'],
  ])
    assert.equal((await call(id, 'agent_connect', { nickname })).isError ?? false, false);
  const compact = async (id: string, args: Record<string, unknown>) =>
    (await call(id, 'agent_compact', args)).structuredContent as {
      operationId: string;
      status: string;
    };
  const before = service.store.bindingForNickname('Second');
  const other = await compact(a, { agent: 'Second' });
  assert.equal(other.status, 'pending');
  await until(() => calls.length);
  assert.equal(calls[0].sessionID, b);
  let seq = 0;
  function emit(sessionID: string, phase: 'started' | 'ended' | 'failed', inputID?: string) {
    host.events.publish({
      type: ('session.compaction.' + phase) as 'session.compaction.started',
      id: 'evt_' + randomUUID(),
      created: ++seq,
      location: { directory: host.workspace },
      durable: { aggregateID: sessionID, seq, version: 1 },
      data: { sessionID, inputID, reason: 'manual' },
    });
  }
  emit(a, 'started', calls[0].id);
  emit(a, 'ended');
  emit(b, 'started', 'msg_wrong');
  emit(b, 'ended');
  const query = { operationId: other.operationId, waitMs: 200 };
  assert.equal((await compact(a, query)).status, 'pending');
  assert.equal((await compact(b, query)).status, 'failed');
  emit(b, 'started', calls[0].id);
  emit(b, 'ended');
  assert.equal((await compact(a, query)).status, 'completed');
  assert.deepEqual(service.store.bindingForNickname('Second'), before);
  const own = await compact(a, {});
  await until(() => calls.length === 2);
  assert.equal(calls[1].sessionID, a);
  emit(a, 'started', calls[1].id);
  emit(a, 'failed');
  assert.equal((await compact(a, { operationId: own.operationId, waitMs: 1000 })).status, 'failed');
  assert.equal(calls.length, 2);
});
test('v2 accepts a late matching Compact completion after the adapter timeout without replay', async (t) => {
  const { host, call, service } = await openCodeV2ProductFixture(t);
  const chat = host.addSession('ses_long');
  const calls: string[] = [];
  Object.assign(host.context.session, {
    compact: async ({ id }: { id: string }) => {
      calls.push(id);
    },
  });
  await call(chat, 'agent_connect', { nickname: 'Long' });
  const binding = service.store.bindingForNickname('Long')!;
  const timers = t.mock.method(globalThis, 'setTimeout');
  const { operationId } = await service.compactions.request(binding, {});
  await until(() => calls.length === 1);
  const expire = timers.mock.calls.find((c) => c.arguments[1] === 300000)?.arguments[0];
  timers.mock.restore();
  assert.ok(typeof expire === 'function');
  (expire as () => void)();
  const status = (waitMs: number) => service.compactions.request(binding, { operationId, waitMs });
  assert.equal((await status(10)).status, 'pending');
  for (const [seq, phase] of ['started', 'ended'].entries()) {
    host.events.publish({
      type: ('session.compaction.' + phase) as 'session.compaction.started',
      id: 'evt_' + randomUUID(),
      created: seq + 1,
      location: { directory: host.workspace },
      durable: { aggregateID: chat, seq: seq + 1, version: 1 },
      data: { sessionID: chat, inputID: calls[0], reason: 'manual' },
    });
  }
  assert.equal((await status(3000)).status, 'completed');
  assert.deepEqual(calls, ['msg_' + operationId]);
});
test('Codex waits for idle and a new completed compaction turn on the exact owner', async (t) => {
  const f = await fixture(t),
    binding = f.connect('Receiver');
  const id = binding.chatId;
  let count = 0,
    checks = 0;
  const adapter = new CodexQueueAdapter(
    { id: binding.adapterId, kind: 'codex-desktop', label: 'test', threadId: id },
    () => {},
    undefined,
    undefined,
    async (_profile, _signal, op) =>
      op(async (method, params) => {
        assert.equal((params as { threadId: string }).threadId, id);
        if (method === 'thread/read')
          return {
            thread: { id, ephemeral: false, status: { type: checks++ ? 'idle' : 'active' } },
          };
        if (method === 'thread/compact/start') {
          count++;
          return {};
        }
        assert.equal(method, 'thread/turns/list');
        return {
          data: [
            ...(count
              ? [{ id: 'new', status: 'completed', items: [{ type: 'contextCompaction' }] }]
              : []),
            { id: 'old', status: 'completed' },
          ],
        };
      }),
  );
  assert.equal(
    await adapter.compact({
      binding,
      id: randomUUID(),
      current: () => true,
      signal: new AbortController().signal,
    }),
    'completed',
  );
  assert.equal(count, 1);
  await adapter.stop();
});
test('Claude native mod claim is scoped to the exact sink and one outcome', async (t) => {
  const f = await claudeFixture(t),
    session = randomUUID();
  await f.hook('SessionStart', session, { source: 'startup' });
  const helper = new FakeHelper(f, session);
  await helper.attach();
  t.after(() => helper.detach());
  const { binding } = await f.connect(helper, session, 'Compact');
  const sink = f.service.claude.wakeSink(session)!;
  sink.compact = 1;
  let ticket = '';
  sink.writer.write = (line) => {
    ticket = JSON.parse(line).ticket;
    return true;
  };
  const own = await f.service.compactions.request(binding, {});
  assert.equal(own.status, 'pending');
  assert.ok(ticket);
  const report = async (phase: string, sessionId = session) =>
    (
      await fetch(f.url('/integrations/claude/compact'), {
        method: 'POST',
        headers: {
          authorization: 'Bearer ' + f.service.settings.value.localToken,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ sessionId, ticket, phase }),
      })
    ).json() as Promise<{ ok: boolean }>;
  assert.equal((await report('claim', randomUUID())).ok, false);
  assert.equal((await report('claim')).ok, true);
  assert.equal((await report('claim')).ok, false);
  assert.equal((await report('completed')).ok, true);
  assert.equal((await report('completed')).ok, false);
  assert.equal(
    (await f.service.compactions.request(binding, { operationId: own.operationId })).status,
    'completed',
  );
});

test('Grok Build and AionUi have no native Compact route for self or another agent', async (t) => {
  const { service, connect } = await fixture(t);
  const sender = connect('Coordinator');
  for (const [kind, label] of [
    ['cursor-hook', 'Grok Build'],
    ['aionui', 'AionUi'],
  ] as const) {
    const id = randomUUID(),
      chatId = randomUUID();
    await service.adapters.add({ kind, id, label, sessionId: chatId });
    const r = service.store.connect({ client: label, chatId, adapterId: id, nickname: label });
    assert.equal(r.status, 'connected');
    assert.equal((await service.compactions.request(r.binding, {})).status, 'unsupported');
    assert.equal(
      (await service.compactions.request(sender, { agent: label })).status,
      'unsupported',
    );
    assert.deepEqual(service.store.bindingForNickname(label), r.binding);
  }
});

test('Compact never follows an ownership transfer or accepts the previous owner’s late outcome', async (t) => {
  const { service, connect } = await fixture(t);
  const sender = connect('Coordinator'),
    before = connect('Before');
  let resume!: () => void,
    calls = 0;
  service.adapters.get(before.adapterId).compact = async (job) => {
    calls++;
    await new Promise<void>((resolve) => {
      resume = resolve;
    });
    assert.equal(job.current(), false);
    return 'completed';
  };
  const first = await service.compactions.request(sender, { agent: 'Before' });
  assert.equal(first.status, 'pending');
  assert.equal((await service.compactions.request(sender, { agent: 'before' })).status, 'failed');
  const input = {
    nickname: 'Before',
    client: before.client,
    chatId: randomUUID(),
    adapterId: before.adapterId,
  };
  const transfer = service.store.connect(input);
  if (transfer.status !== 'nickname_in_use') throw Error(transfer.status);
  const replacement = service.store.connect({
    ...input,
    confirmTransfer: true,
    connectionId: transfer.connectionId,
    transferId: transfer.transferId,
  });
  assert.equal(replacement.status, 'connected');
  resume();
  await delay(10);
  assert.equal(
    (await service.compactions.request(sender, { operationId: first.operationId })).status,
    'failed',
  );
  assert.equal(calls, 1);
});

test('An inconclusive native operation remains queryable after restart without another command', async (t) => {
  const { service, connect } = await fixture(t);
  const self = connect('Self');
  let calls = 0;
  service.adapters.get(self.adapterId).compact = async () => {
    calls++;
    return 'pending';
  };
  const { operationId } = await service.compactions.request(self, {});
  await service.stop();
  await service.start();
  assert.equal((await service.compactions.request(self, { operationId })).status, 'pending');
  assert.equal(calls, 1);
});

test('OpenCode v1 needs the exact session and a fresh manual summary before reporting completion', async (t) => {
  const { connect } = await fixture(t);
  const binding = connect('One'),
    session = binding.chatId;
  let wrong = true,
    posts = 0;
  const server = createServer(async (req, res) => {
    const base = '/session/' + encodeURIComponent(session);
    let result: unknown;
    if (req.url === '/session/status') result = {};
    else if (req.url === base) result = { id: wrong ? 'different' : session };
    else if (req.url === base + '/message?limit=20')
      result = [
        {
          info: {
            role: 'user',
            id: 'request',
            sessionID: session,
            model: { providerID: 'p', modelID: 'm' },
          },
        },
        ...(posts
          ? [
              {
                info: { role: 'user', id: 'manual', sessionID: session },
                parts: [{ type: 'compaction', auto: false }],
              },
              {
                info: {
                  role: 'assistant',
                  id: 'answer',
                  sessionID: session,
                  parentID: 'manual',
                  summary: true,
                  finish: 'stop',
                },
              },
            ]
          : []),
      ];
    else if (req.url === base + '/summarize' && req.method === 'POST') {
      let text = '';
      for await (const chunk of req) text += chunk;
      assert.deepEqual(JSON.parse(text), { providerID: 'p', modelID: 'm', auto: false });
      posts++;
      result = true;
    } else throw Error('unexpected route');
    res.end(JSON.stringify(result));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const addr = server.address();
  if (!addr || typeof addr === 'string') throw Error();
  const adapter = new OpenCodeAdapter(
    {
      id: binding.adapterId,
      kind: 'opencode-http',
      label: 'test',
      baseUrl: 'http://127.0.0.1:' + addr.port,
      sessionId: session,
    },
    () => {},
    () => {},
  );
  const job = {
    id: randomUUID(),
    binding,
    current: () => true,
    signal: new AbortController().signal,
  };
  assert.equal(await adapter.compact(job), 'failed');
  assert.equal(posts, 0);
  wrong = false;
  assert.equal(await adapter.compact(job), 'completed');
  assert.equal(posts, 1);
  await adapter.stop();
});

test('an old in-memory v2 bridge declines Compact before any native request, even after the disk asset changes', async (t) => {
  const { host, call, service, provision } = await openCodeV2ProductFixture(t, { legacy: true });
  const session = host.addSession('ses_stale');
  await call(session, 'agent_connect', { nickname: 'Legacy' });
  const owner = service.store.bindingForNickname('Legacy')!;
  const { bridge } = await service.opencodeV2.identity(
    provision.targetId,
    provision.generation,
    session,
  );
  assert.equal(bridge.supportsCompact, true);
  bridge.supportsCompact = false;
  const commands = t.mock.method(service.opencodeV2, 'command');
  const first = await service.compactions.request(owner, {});
  const result = await service.compactions.request(owner, {
    operationId: first.operationId,
    waitMs: 1000,
  });
  assert.equal(result.status, 'unsupported');
  assert.equal(commands.mock.calls.filter((c) => c.arguments[1].kind === 'compact').length, 0);
  assert.deepEqual(service.store.bindingForNickname('Legacy'), owner);
});

test('CLI Compact requires separate grants, supports status after restart and never needs a sender', async (t) => {
  const { service, invoke, grant, node, connect, dir } = await fixture(t);
  const b = connect('Дана');
  const args = ['compact', '--agent', 'дана'];
  const secret = await grant(node, 'Дана', 'compact');
  const payload = { id: randomUUID(), to: 'Дана', node, lookup: false, waitMs: 0 };
  assert.equal(
    (
      await service.notifyAutomation(
        { id: payload.id, to: 'Дана', node, text: 'no' },
        'Bearer ' + secret,
      )
    ).status,
    'rejected',
  );
  assert.equal((await invoke(args, 1)).status, 'unsupported');
  let calls = 0;
  const adapter = service.adapters.get(b.adapterId);
  adapter.compact = async (job) => {
    calls++;
    assert.equal(job.binding.chatId, b.chatId);
    return 'completed';
  };
  const start = await invoke(args, 2);
  assert.equal(start.status, 'pending');
  const query = [...args, '--operation-id', start.operationId];
  assert.equal((await invoke(query, 0)).status, 'completed');
  assert.equal(
    (await service.compactAutomation({ ...payload, id: start.operationId }, 'Bearer ' + secret))
      .status,
    'rejected',
  );
  await grant(node, 'Other', 'compact');
  assert.equal(
    (await invoke(['compact', '--agent', 'Other', '--operation-id', start.operationId], 1)).status,
    'rejected',
  );
  assert.equal(service.store.list().length, 1);
  await service.stop();
  await service.start();
  assert.equal((await invoke(query, 0)).status, 'completed');
  await rm(path.join(dir, 'compact'), { recursive: true });
  assert.equal((await invoke(query, 1)).status, 'rejected');
  assert.equal(calls, 1);
});
test('CLI misuse returns a safe example with an explicit non-execution result', async (t) => {
  const { invoke } = await fixture(t);
  for (const args of [
    ['notify', '--to', 'test'],
    ['allow', '--to', 'a', '--agent', 'b'],
    ['compact', '--agent', 'a', '--wait-ms', '-2'],
    ['revoke', '--invalid'],
    ['unknown'],
  ]) {
    const result = await invoke(args, 1);
    assert.equal(result.executed, false);
    assert.match(result.example, /^ncfai /);
    assert.ok(result.description);
  }
});
