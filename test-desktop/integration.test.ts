import { mcpRead } from './fixtures/mcp-read.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile, readFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { NodeService } from '../desktop/core/service.js';
import { normalizePeerAddress, SettingsFile } from '../desktop/core/settings.js';
import type { ConnectResult } from '../desktop/core/agent-store.js';
import type { McpInstructions } from '../desktop/shared/contracts.js';
import { agentMessageText } from '../desktop/core/adapters.js';

async function until(check: () => boolean, timeout = 5000): Promise<void> {
  const end = Date.now() + timeout;
  while (!check()) {
    if (Date.now() > end) throw new Error('Test timed out');
    await new Promise((r) => setTimeout(r, 15));
  }
}
async function node(t: test.TestContext): Promise<NodeService> {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'interconnect узел ')),
    service = new NodeService(directory);
  await service.open();
  t.after(async () => {
    await service.close();
    await rm(directory, { recursive: true, force: true });
  });
  return service;
}
async function mcp(t: test.TestContext, service: NodeService): Promise<Client> {
  const client = new Client({ name: 'independent-client', version: '1.0' });
  await client.connect(
    new StreamableHTTPClientTransport(new URL(service.snapshot().mcpUrl), {
      requestInit: { headers: { Authorization: 'Bearer ' + service.settings.value.localToken } },
    }),
  );
  t.after(() => client.close());
  return client;
}

test('export folder edits preserve concurrent additions and can revoke the last permission', async (t) => {
  const service = await node(t);
  const [original] = service.snapshot().exportRoots;
  const extra = path.join(service.directory, 'Project files');
  const filename = path.join(original, 'keep.txt');
  await writeFile(filename, 'Keep this file');
  await service.files.snapshot(filename);

  await Promise.all([
    service.userCall('exportRoots', { remove: original }),
    service.userCall('exportRoots', { add: [extra] }),
  ]);
  assert.deepEqual(service.snapshot().exportRoots, [extra]);
  await service.userCall('exportRoots', { remove: extra });
  assert.deepEqual(service.snapshot().exportRoots, []);
  await assert.rejects(service.files.snapshot(filename), /outside the permitted export folders/);
  assert.equal(await readFile(filename, 'utf8'), 'Keep this file');
  assert.deepEqual((await new SettingsFile(service.directory).load()).exportRoots, []);

  await service.userCall('exportRoots', { add: [original] });
  assert.deepEqual(service.snapshot().exportRoots, [original]);
  await service.files.snapshot(filename);
});

test('explicit peer address + one code connects two fresh nodes; isolated nicknames and verified files survive transfer', async (t) => {
  const a = await node(t),
    b = await node(t);
  const code = b.network.accessCode();
  await a.network.join(b.snapshot().peerUrl, code.code);
  await until(
    () => a.snapshot().peers[0]?.connected === true && b.snapshot().peers[0]?.connected === true,
  );
  const first = a.connect({ nickname: 'Разработка', client: 'Cursor' }),
    destination = b.connect({ nickname: 'Проверка', client: 'OpenCode' });
  if (first.status !== 'connected' || destination.status !== 'connected') throw new Error();
  const filename = path.join(a.settings.value.exportRoots[0], 'отчёт.txt');
  await writeFile(filename, 'Строка 1\nСтрока 2\n');
  const id = randomUUID();
  await a.send({
    connectionId: first.binding.connectionId,
    recipientNode: b.settings.value.nodeId,
    recipientNickname: 'ПРОВЕРКА',
    text: 'Проверка передачи\nПолный текст',
    files: [filename],
    id,
  });
  await until(() => b.store.get(id)?.state === 'ready');
  const input = b.store.get(id)!;
  assert.equal(input.envelope.fromNickname, 'Разработка');
  const attachment = input.envelope.attachments[0];
  const file = (await b.receiveFile(destination.binding.connectionId, id, attachment.id)) as {
    localPath: string;
  };
  assert.equal(await readFile(file.localPath, 'utf8'), await readFile(filename, 'utf8'));
  assert.equal(path.extname(file.localPath), '.txt');
  await a.send({
    connectionId: first.binding.connectionId,
    recipientNode: b.settings.value.nodeId,
    recipientNickname: 'ПРОВЕРКА',
    text: 'Проверка передачи\nПолный текст',
    files: [filename],
    id,
  });
  assert.equal(b.store.list()[0].messageCount, 1);
  const takeover = b.connect({ nickname: 'проверка', client: 'Другой Codex' });
  if (takeover.status !== 'nickname_in_use') throw new Error();
  const moved = b.connect({
    nickname: 'проверка',
    client: 'Другой Codex',
    chatId: takeover.requestingChat.chatId,
    adapterId: takeover.requestingChat.adapterId,
    connectionId: takeover.connectionId,
    transferId: takeover.transferId,
    confirmTransfer: true,
  });
  if (moved.status !== 'connected') throw new Error();
  assert.throws(() => b.store.assertOwner(destination.binding.connectionId), /agent_moved/);
  await mcpRead(b, moved.binding.connectionId, 0, 50, true);
  await until(() => a.store.get(id)?.state === 'processed');
  await b.stop();
  await b.start();
  const history = (await mcpRead(b, moved.binding.connectionId)) as { messages: unknown[] };
  assert.equal(history.messages.length, 1);
  assert.equal(b.store.events(destination.binding.connectionId)[0].type, 'agent_moved');
});

test('real Streamable HTTP MCP exposes agent tools and never leaks another active binding capability', async (t) => {
  const service = await node(t),
    firstClient = await mcp(t, service),
    secondClient = await mcp(t, service);
  const instructions = firstClient.getInstructions()!;
  assert.match(instructions, /Incoming NCF Agent Interconnect/);
  assert.match(instructions, /Reply-To/);
  assert.match(
    instructions,
    /Use ncfai notify in scripts or scheduled tasks.*recipient’s name.*message text.*command path and syntax from node_status/,
  );
  assert.match(instructions, /accepted: true, end the turn immediately/);
  assert.doesNotMatch(instructions, /codex/i);
  const catalog = await firstClient.listTools();
  assert.deepEqual(catalog.tools.map(({ name }) => name).sort(), [
    'agent_clear_history',
    'agent_compact',
    'agent_connect',
    'agent_disconnect',
    'agent_history',
    'agent_read',
    'agent_rename',
    'agent_send',
    'agents_list',
    'attachment_receive',
    'attachment_stage',
    'connection_events',
    'node_peers',
    'node_status',
  ]);
  for (const guidance of [
    instructions,
    catalog.tools.find((tool) => tool.name === 'agent_connect')!.description!,
    catalog.tools.find((tool) => tool.name === 'agent_rename')!.description!,
  ]) {
    assert.match(guidance, /different name, ask the user to confirm and end the turn/);
    assert.match(guidance, /agent_rename only on a direct request from the user in this chat/);
  }
  for (const tool of catalog.tools) {
    assert.doesNotMatch(tool.description ?? '', /codex/i);
    for (const property of Object.values(tool.inputSchema.properties ?? {})) {
      const description = (property as { description?: string }).description;
      assert.doesNotMatch(description ?? '', /codex/i);
    }
  }
  const renameTool = catalog.tools.find((tool) => tool.name === 'agent_rename')!;
  assert.deepEqual(Object.keys(renameTool.inputSchema.properties!).sort(), [
    'connectionId',
    'contextToken',
    'nickname',
  ]);
  assert.match(renameTool.description!, /direct request from the user/);
  assert.ok(catalog.tools.every((tool) => !tool.name.startsWith('conversation_')));
  const connectSchema = catalog.tools.find((tool) => tool.name === 'agent_connect')!.inputSchema;
  assert.ok(!connectSchema.properties?.client);
  assert.ok(!connectSchema.properties?.chatId);
  assert.ok(!connectSchema.properties?.adapterId);
  assert.ok(!connectSchema.properties?.codexTarget);
  assert.ok(!connectSchema.properties?.agent);
  const inactiveId = randomUUID();
  for (const [name, args] of [
    ['agent_read', {}],
    ['agent_history', {}],
    ['attachment_stage', { name: 'fixture.txt' }],
    ['attachment_receive', { messageId: randomUUID(), fileId: 'a'.repeat(64) }],
  ] as const) {
    const refused = await firstClient.callTool({
      name,
      arguments: { ...args, connectionId: inactiveId },
    });
    const outcome = refused.structuredContent as {
      status: string;
      nextAction: string;
      description: string;
    };
    assert.equal(refused.isError, true);
    assert.ok(outcome, name + ': ' + JSON.stringify(refused.content));
    assert.equal(outcome.status, 'connection_not_found');
    assert.equal(outcome.nextAction, 'agent_connect');
    assert.match(outcome.description, /Recover this chat.*recoverOnly=true/);
  }
  const connected = await firstClient.callTool({
    name: 'agent_connect',
    arguments: { nickname: 'Новая тема' },
  });
  const first = connected.structuredContent as unknown as ConnectResult;
  if (first.status !== 'connected') throw new Error();
  const unverified = await firstClient.callTool({
    name: 'agent_rename',
    arguments: { connectionId: first.binding.connectionId, nickname: 'Unverified name' },
  });
  assert.equal(unverified.isError, true);
  assert.equal(service.store.assertOwner(first.binding.connectionId).nickname, 'Новая тема');
  const recoveryWithoutNativeContext = await secondClient.callTool({
    name: 'agent_connect',
    arguments: { nickname: 'Новая тема', recoverOnly: true },
  });
  const recoveryStatus = recoveryWithoutNativeContext.structuredContent as { status: string };
  assert.equal(recoveryStatus.status, 'own_binding_unverified');
  assert.ok(!JSON.stringify(recoveryWithoutNativeContext).includes(first.binding.connectionId));
  assert.deepEqual(service.store.bindingForNickname('Новая тема'), first.binding);
  const connectFailure = t.mock.method(service, 'connectAutomatic', async () => {
    throw new Error('a hidden path must not leak');
  });
  const unknown = await firstClient.callTool({
    name: 'agent_connect',
    arguments: { nickname: 'Новая тема', recoverOnly: true },
  });
  connectFailure.mock.restore();
  const unknownOutcome = unknown.structuredContent as { status: string; description: string };
  assert.equal(unknownOutcome.status, 'connect_outcome_unverified');
  assert.doesNotMatch(unknownOutcome.description, /pending confirmation|contextToken/i);
  assert.match(unknownOutcome.description, /previously confirmed.*recoverOnly=true/);
  assert.doesNotMatch(unknownOutcome.description, /codex|hidden path|may be pending/i);
  const occupied = await secondClient.callTool({
    name: 'agent_connect',
    arguments: { nickname: 'НОВАЯ ТЕМА' },
  });
  const pending = occupied.structuredContent as unknown as ConnectResult;
  if (pending.status !== 'nickname_in_use') throw new Error();
  assert.equal('currentOwner' in pending, false);
  assert.ok(!JSON.stringify(occupied).includes(first.binding.connectionId));
  assert.ok(!JSON.stringify(occupied).includes(first.binding.chatId));
  assert.match(
    String((occupied.structuredContent as { description?: string } | undefined)?.description),
    /selected choices\[\]\.transferId/,
  );
  assert.match(
    String((occupied.structuredContent as { description?: string } | undefined)?.description),
    /explicitly approved reset choice/,
  );
  const status = await secondClient.callTool({ name: 'node_status', arguments: {} });
  assert.ok(!JSON.stringify(status).includes(first.binding.connectionId));
  const cli = (
    status.structuredContent as { cli: { path: string; usage: string; permission: string } }
  ).cli;
  assert.equal(
    cli.path,
    path.join(
      service.directory,
      'Integrations',
      process.platform === 'win32' ? 'ncfai.cmd' : 'ncfai',
    ),
  );
  assert.match(cli.usage, /ncfai notify .*--node .*--to .*--text/);
  assert.match(cli.permission, /owner/);
  assert.ok((await readFile(cli.path)).length > 0);
  assert.ok(!JSON.stringify(cli).includes(service.settings.value.localToken));
  const confirmed = await secondClient.callTool({
    name: 'agent_connect',
    arguments: {
      nickname: 'новая тема',
      connectionId: pending.connectionId,
      transferId: pending.transferId,
      confirmTransfer: true,
    },
  });
  assert.equal((confirmed.structuredContent as { status: string }).status, 'connected');
  const previous = await firstClient.callTool({
    name: 'agent_read',
    arguments: { connectionId: first.binding.connectionId },
  });
  assert.equal(previous.isError, true);
  assert.match(JSON.stringify(previous.content), /agent_moved/);
  const events = await firstClient.callTool({
    name: 'connection_events',
    arguments: { connectionId: first.binding.connectionId },
  });
  assert.match(JSON.stringify(events), /Agent .* was moved/);
});

test('MCP local API rejects missing credentials and Origin; generated instructions have only installed service URL', async (t) => {
  const service = await node(t),
    url = service.snapshot().mcpUrl;
  assert.equal((await fetch(url, { method: 'POST', body: '{}' })).status, 401);
  assert.equal(
    (
      await fetch(url, {
        method: 'POST',
        headers: {
          Authorization: 'Bearer ' + service.settings.value.localToken,
          Origin: 'https://untrusted.invalid',
        },
        body: '{}',
      })
    ).status,
    401,
  );
  assert.equal(
    (
      await fetch(url, {
        method: 'POST',
        headers: {
          Authorization: 'Bearer ' + service.settings.value.localToken,
          'mcp-session-id': randomUUID(),
        },
        body: '{}',
      })
    ).status,
    404,
  );
  for (const client of ['cursor', 'opencode', 'codex']) {
    const instructions = (await service.userCall('instructions', { client })) as McpInstructions;
    assert.ok(instructions.configuration.includes(url));
    assert.ok(!instructions.configuration.includes(process.cwd()));
    assert.ok(!instructions.configuration.includes('command'));
    assert.ok(!instructions.configuration.includes('node_modules'));
  }
  assert.equal(normalizePeerAddress('127.0.0.1:7336'), 'wss://127.0.0.1:7336/peer');
  assert.equal(normalizePeerAddress('192.168.1.20'), 'wss://192.168.1.20:7336/peer');
  assert.equal(normalizePeerAddress('::1'), 'wss://[::1]:7336/peer');
  assert.throws(() => normalizePeerAddress('http://untrusted.invalid'), /IP/);
});

test('one node serves multiple peers and keeps messages isolated by user-selected conversation', async (t) => {
  const a = await node(t),
    b = await node(t),
    c = await node(t);
  await a.network.join(b.snapshot().peerUrl, b.network.accessCode().code);
  await c.network.join(b.snapshot().peerUrl, b.network.accessCode().code);
  await until(() => b.snapshot().peers.filter((p) => p.connected).length === 2);
  const fromA = a.connect({ nickname: 'Архитектура', client: 'A' }),
    fromC = c.connect({ nickname: 'Тестирование', client: 'C' });
  const common = b.connect({ nickname: 'Общая беседа', client: 'B' }),
    isolated = b.connect({ nickname: 'Другая беседа', client: 'B2' });
  if (
    fromA.status !== 'connected' ||
    fromC.status !== 'connected' ||
    common.status !== 'connected' ||
    isolated.status !== 'connected'
  )
    throw new Error();
  const one = await a.send({
    connectionId: fromA.binding.connectionId,
    recipientNode: b.settings.value.nodeId,
    recipientNickname: 'Общая беседа',
    text: 'От первого узла',
  });
  const two = await c.send({
    connectionId: fromC.binding.connectionId,
    recipientNode: b.settings.value.nodeId,
    recipientNickname: 'ОБЩАЯ БЕСЕДА',
    text: 'От второго узла',
  });
  await until(
    () => b.store.get(one.id)?.state === 'ready' && b.store.get(two.id)?.state === 'ready',
  );
  const history = (await mcpRead(b, common.binding.connectionId)) as {
    messages: { envelope: { fromNode: string } }[];
  };
  assert.deepEqual(
    new Set(history.messages.map((m) => m.envelope.fromNode)),
    new Set([a.settings.value.nodeId, c.settings.value.nodeId]),
  );
  assert.equal(
    ((await mcpRead(b, isolated.binding.connectionId)) as { messages: unknown[] }).messages.length,
    0,
  );
});

test('same agent name on three nodes has independent routes and compact replies preserve exact addresses', async (t) => {
  const a = await node(t),
    b = await node(t),
    c = await node(t);
  await a.network.join(b.snapshot().peerUrl, b.network.accessCode().code);
  await a.network.join(c.snapshot().peerUrl, c.network.accessCode().code);
  await until(() => a.snapshot().peers.filter((peer) => peer.connected).length === 2);
  const owners = [a, b, c].map((service) => {
    const owner = service.connect({ nickname: 'Общий агент', client: 'MCP' });
    service.connect({ nickname: 'Другой агент', client: 'MCP' });
    if (owner.status !== 'connected') throw new Error();
    return owner;
  });
  const outgoing = await Promise.all(
    [b, c].map((service) =>
      a.send({
        connectionId: owners[0].binding.connectionId,
        recipientNode: service.settings.value.nodeId.toUpperCase(),
        recipientNickname: 'ОБЩИЙ АГЕНТ',
        text: 'Поручение этому узлу',
      }),
    ),
  );
  await until(() =>
    [b, c].every((service, i) => service.store.get(outgoing[i].id, 'in')?.state === 'ready'),
  );
  assert.equal(a.store.history('общий агент').messages.length, 2);
  assert.ok(
    a.store.history('общий агент').messages.every((message) => message.direction === 'out'),
  );
  await assert.rejects(
    a.network.onFrame(c.settings.value.nodeId, {
      type: 'receipt',
      id: outgoing[0].id,
      state: 'processed',
    }),
    /receipt does not belong/,
  );
  const replies: string[] = [];
  const sharedSenderRefs = new Set<string>();
  for (const [i, service] of [b, c].entries()) {
    await until(() => a.store.get(outgoing[i].id, 'out')?.state === 'ready');
    const before = (await mcpRead(a, owners[0].binding.connectionId)) as {
      messages: { envelope: { id: string }; delivery: string }[];
    };
    assert.equal(
      before.messages.find((message) => message.envelope.id === outgoing[i].id)!.delivery,
      'accepted_by_node',
    );
    const message = service.store.get(outgoing[i].id, 'in')!;
    const formatted = agentMessageText({
      nickname: owners[i + 1].nickname,
      binding: owners[i + 1].binding,
      messageId: message.envelope.id,
      replyRef: service.store.replyReference(
        service.store.assertOwner(owners[i + 1].binding.connectionId).key,
        message.envelope,
      ),
      message: {
        fromNode: message.envelope.fromNode,
        fromNickname: message.envelope.fromNickname,
        text: message.envelope.text,
        files: [],
      },
    });
    assert.ok(!formatted.includes('From-Node:'));
    assert.ok(!formatted.includes(message.envelope.id));
    const ref = formatted.match(/Reply-To: (r[0-9a-z]+)/)![1];
    sharedSenderRefs.add(ref);
    const address = service.resolveReplyAddress(owners[i + 1].binding.connectionId, {
      replyRef: ref,
    });
    assert.deepEqual(address, {
      recipientNode: a.settings.value.nodeId,
      recipientNickname: 'Общий агент',
      replyTo: null,
    });
    let snapshots = 0;
    const snapshot = service.files.snapshot;
    service.files.snapshot = async () => {
      snapshots++;
      throw new Error('Unexpected snapshot');
    };
    await assert.rejects(
      service.send({
        ...address,
        replyTo: outgoing[i].id,
        connectionId: owners[i + 1].binding.connectionId,
        recipientNode: service.settings.value.nodeId,
        text: 'Wrong node',
        files: ['/missing.txt'],
      }),
      /reply address must match/,
    );
    await assert.rejects(
      service.send({
        ...address,
        replyTo: outgoing[i].id,
        connectionId: owners[i + 1].binding.connectionId,
        recipientNickname: 'Другой агент',
        text: 'Wrong name',
        files: ['/missing.txt'],
      }),
      /reply address must match/,
    );
    const stranger = service.store
      .list()
      .find((agent) => agent.nickname === 'Другой агент')!.binding!;
    await assert.rejects(
      service.send({
        ...address,
        replyTo: outgoing[i].id,
        connectionId: stranger.connectionId,
        text: 'Foreign message',
        files: ['/missing.txt'],
      }),
      /reply address must match/,
    );
    assert.equal(snapshots, 0);
    service.files.snapshot = snapshot;
    await mcpRead(service, owners[i + 1].binding.connectionId);
    const reply = await service.send({
      ...address,
      recipientNickname: 'ОБЩИЙ АГЕНТ',
      replyTo: address.replyTo,
      connectionId: owners[i + 1].binding.connectionId,
      text: 'Ответ с конкретного узла',
    });
    replies.push(reply.id);
    await assert.rejects(
      service.send({
        ...address,
        replyTo: reply.id,
        connectionId: owners[i + 1].binding.connectionId,
        text: 'Outgoing message cannot authorize a reply',
      }),
      /reply address must match/,
    );
    await until(() => a.store.get(outgoing[i].id, 'out')?.state === 'processed');
    await a.network.onFrame(service.settings.value.nodeId, {
      type: 'receipt',
      id: outgoing[i].id,
      state: 'ready',
    });
    assert.equal(a.store.get(outgoing[i].id, 'out')!.state, 'processed');
  }
  await until(() =>
    replies.every((id) => ['ready', 'processed'].includes(a.store.get(id, 'in')?.state ?? '')),
  );
  const history = (await mcpRead(a, owners[0].binding.connectionId)) as {
    messages: {
      envelope: { id: string; fromNode: string };
      direction: string;
      delivery: string;
      replyRef?: string;
    }[];
  };
  assert.deepEqual(
    new Set(
      history.messages
        .filter((message) => message.direction === 'in')
        .map((message) => message.envelope.fromNode),
    ),
    new Set([b.settings.value.nodeId, c.settings.value.nodeId]),
  );
  assert.equal(sharedSenderRefs.size, 1);
  assert.equal(
    new Set(history.messages.filter((m) => m.direction === 'in').map((m) => m.replyRef)).size,
    2,
  );
  for (const id of replies) {
    const incoming = a.store.get(id, 'in')!;
    const address = a.resolveReplyAddress(owners[0].binding.connectionId, {
      replyRef: history.messages.find((m) => m.envelope.id === id)!.replyRef!,
    });
    assert.deepEqual(address, {
      recipientNode: incoming.envelope.fromNode,
      recipientNickname: incoming.envelope.fromNickname,
      replyTo: null,
    });
    const destination = address.recipientNode === b.settings.value.nodeId ? b : c;
    const other = destination === b ? c : b;
    const sent = await a.send({
      ...address,
      connectionId: owners[0].binding.connectionId,
      text: 'Only this peer',
    });
    await until(() => destination.store.get(sent.id, 'in')?.state === 'ready');
    assert.equal(other.store.get(sent.id, 'in'), undefined);
    assert.equal(destination.store.get(sent.id, 'in')!.envelope.replyTo, null);
  }
  assert.ok(history.messages.every((message) => message.delivery === 'received_by_agent'));
  for (const service of [a, b, c])
    assert.equal(service.store.history('другой агент').messages.length, 0);
});

test('all MCP contracts provide executable syntax without echoing input or changing state', async (t) => {
  const service = await node(t),
    client = await mcp(t, service);
  const { tools } = await client.listTools();
  const { argumentFailure } = await import('../desktop/shared/tool-contracts.js');
  for (const tool of tools) {
    const help = (await client.callTool({ name: 'node_status', arguments: { tool: tool.name } }))
      .structuredContent as {
      examples: string[];
      parameters: { properties: Record<string, unknown> };
    };
    assert.ok(help.examples.length);
    assert.equal(help.parameters.properties.contextToken, undefined);
    for (const example of help.examples) {
      assert.ok(example.startsWith(tool.name + '('));
      const args = JSON.parse(example.slice(tool.name.length + 1, -1));
      assert.equal(argumentFailure(tool.name, args, true), undefined, example);
    }
    const result = await client.callTool({
      name: tool.name,
      arguments: { unknownField: 'private sentinel' },
    });
    assert.equal(result.isError, true);
    assert.equal((result.structuredContent as Record<string, unknown>).executed, false);
    assert.match(JSON.stringify(result.content), new RegExp(tool.name + '\\('));
    assert.doesNotMatch(JSON.stringify(result), /private sentinel/);
  }
  for (const args of [{ name: 'Lucky' }, {}, { nickname: 42 }]) {
    const result = await client.callTool({ name: 'agent_connect', arguments: args });
    assert.equal((result.structuredContent as Record<string, unknown>).status, 'invalid_arguments');
    assert.match(
      String((result.structuredContent as Record<string, unknown>).description),
      /agent_connect\(.*nickname/,
    );
    assert.doesNotMatch(JSON.stringify(result), /send_chat_unbound/);
  }
  assert.deepEqual(service.store.list(), []);
  const connected = await client.callTool({
    name: 'agent_connect',
    arguments: { nickname: 'Lucky' },
  });
  assert.equal((connected.structuredContent as ConnectResult).status, 'connected');
});
