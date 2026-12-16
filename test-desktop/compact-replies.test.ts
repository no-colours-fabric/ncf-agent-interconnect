import { dedicatedClient } from './fixtures/manual-chat-client.js';
import { mcpRead } from './fixtures/mcp-read.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { NodeService } from '../desktop/core/service.js';
import { agentMessageText } from '../desktop/core/adapters.js';
import { nicknameKey, type Envelope, type Message } from '../desktop/shared/contracts.js';

async function fixture(t: test.TestContext) {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'compact-replies-'));
  const f = {
    service: new NodeService(directory),
    async restart() {
      await f.service.close();
      f.service = new NodeService(directory);
      await f.service.open();
    },
  };
  await f.service.open();
  t.after(async () => {
    await f.service.close();
    await rm(directory, { recursive: true, force: true });
  });
  const owner = f.service.connect({ nickname: 'Бил 漢字', client: 'MCP' });
  if (owner.status !== 'connected') throw new Error();
  return { f, owner };
}
function incoming(service: NodeService, nickname: string, changes: Partial<Envelope> = {}) {
  const envelope: Envelope = {
    protocol: 2,
    id: randomUUID(),
    fromNode: service.settings.value.nodeId,
    toNode: service.settings.value.nodeId,
    fromNickname: 'БоБ 東京',
    toNickname: nickname,
    createdAt: new Date().toISOString(),
    text: "Literal $& $$ $` $' {size}\nМосква 東京",
    replyTo: null,
    attachments: [],
    ...changes,
  };
  service.store.insert(envelope, 'in');
  return service.store.get(envelope.id, 'in')!;
}
function reference(service: NodeService, row: Message) {
  return service.store.replyReference(
    service.store.messageOwnerKey(row.envelope.id, 'in')!,
    row.envelope,
  );
}

test('compact template preserves literal content and attachments without routing UUIDs', async (t) => {
  const { f, owner } = await fixture(t);
  const row = incoming(f.service, owner.nickname);
  const text = agentMessageText({
    nickname: owner.nickname,
    binding: owner.binding,
    messageId: row.envelope.id,
    replyRef: reference(f.service, row),
    message: {
      fromNode: row.envelope.fromNode,
      fromNickname: row.envelope.fromNickname,
      text: row.envelope.text,
      files: [
        {
          id: 'a'.repeat(64),
          name: 'данные$&-{size}-漢字.txt',
          size: 3,
          localPath: '/tmp/данные$&-{size}-漢字.txt',
        },
      ],
    },
  });
  assert.ok(text.includes(row.envelope.text));
  assert.ok(text.includes('данные$&-\\{size\\}-漢字.txt'));
  assert.ok(text.includes('/tmp/данные$&-{size}-漢字.txt'));
  assert.ok(text.includes('From: "БоБ 東京"'));
  assert.ok(text.includes(`Reply-To: ${reference(f.service, row)}`));
  assert.ok(!text.includes('From-Node:'));
  assert.ok(!text.includes('Message-ID:'));
  assert.ok(!text.includes(row.envelope.id));
  assert.ok(!text.includes(row.envelope.fromNode));
  const bodyWithId = agentMessageText({
    nickname: owner.nickname,
    binding: owner.binding,
    messageId: row.envelope.id,
    replyRef: reference(f.service, row),
    message: {
      fromNode: row.envelope.fromNode,
      fromNickname: row.envelope.id,
      text: row.envelope.id,
      files: [],
    },
  });
  assert.ok(bodyWithId.includes(row.envelope.id));
  const notice = agentMessageText({
    nickname: owner.nickname,
    binding: owner.binding,
    messageId: 'system:1',
    systemEvent: {
      id: 1,
      connectionId: owner.binding.connectionId,
      binding: owner.binding,
      type: 'agent_moved',
      nickname: owner.nickname,
      text: 'Moved',
      createdAt: new Date().toISOString(),
    },
  });
  assert.ok(!notice.includes('Reply-To'));
});

test('stable addresses survive receipt and restart independently of timeline and original UUID', async (t) => {
  const { f, owner } = await fixture(t);
  const row = incoming(f.service, owner.nickname, { id: randomUUID().toUpperCase() });
  const self = await f.service.send({
    connectionId: owner.binding.connectionId,
    recipientNode: f.service.settings.value.nodeId,
    recipientNickname: owner.nickname,
    text: 'Other',
  });
  const selfAddress = f.service.resolveReplyAddress(owner.binding.connectionId, {
    replyRef: reference(f.service, f.service.store.get(self.id, 'in')!),
  });
  assert.deepEqual(selfAddress, {
    recipientNode: f.service.settings.value.nodeId,
    recipientNickname: owner.nickname,
    replyTo: null,
  });
  f.service.store.ready(row.envelope.id);
  const timeline = f.service.store
    .history(nicknameKey(owner.nickname))
    .messages.find((m) => m.envelope.id === row.envelope.id)!;
  assert.notEqual(timeline.sequence, row.sequence);
  const ref = reference(f.service, row);
  const address = f.service.resolveReplyAddress(owner.binding.connectionId, { replyRef: ref });
  assert.equal(f.service.store.get(row.envelope.id, 'in')!.state, 'ready');
  assert.deepEqual(address, {
    recipientNode: row.envelope.fromNode,
    recipientNickname: 'БоБ 東京',
    replyTo: null,
  });
  const read = (await mcpRead(f.service, owner.binding.connectionId)) as {
    messages: (Message & { replyRef?: string })[];
  };
  assert.equal(read.messages.find((m) => m.envelope.id === row.envelope.id)!.replyRef, ref);
  assert.ok(read.messages.filter((m) => m.direction === 'out').every((m) => !m.replyRef));
  assert.equal(f.service.store.get(row.envelope.id, 'in')!.state, 'processed');
  await f.restart();
  assert.deepEqual(
    f.service.resolveReplyAddress(owner.binding.connectionId, { replyRef: ref }),
    address,
  );
  const sent = await f.service.send({
    connectionId: owner.binding.connectionId,
    ...address,
    text: 'Reply',
  });
  assert.equal(f.service.store.get(sent.id, 'out')!.envelope.replyTo, null);
});

test('MCP history rejects a cleared and reinserted raw row even when its message ID is unchanged', async (t) => {
  const { f, owner } = await fixture(t),
    row = incoming(f.service, owner.nickname, {
      attachments: [{ id: 'a'.repeat(64), name: 'identity.txt', size: 1 }],
    });
  f.service.store.ready(row.envelope.id);
  let entered!: () => void, release!: () => void;
  const started = new Promise<void>((resolve) => (entered = resolve)),
    blocked = new Promise<void>((resolve) => (release = resolve));
  f.service.files.materialize = async () => {
    entered();
    await blocked;
    return path.join(f.service.settings.value.exportRoots[0], 'identity.txt');
  };
  const reading = mcpRead(f.service, owner.binding.connectionId);
  await started;
  const before = f.service.store.get(row.envelope.id, 'in')!.sequence;
  f.service.store.db
    .prepare('DELETE FROM timeline WHERE message_id=? AND direction=?')
    .run(row.envelope.id, 'in');
  f.service.store.db
    .prepare('DELETE FROM messages WHERE id=? AND direction=?')
    .run(row.envelope.id, 'in');
  assert.equal(f.service.store.insert(row.envelope, 'in'), true);
  f.service.store.ready(row.envelope.id);
  assert.notEqual(f.service.store.get(row.envelope.id, 'in')!.sequence, before);
  release();
  await assert.rejects(reading, { cause: 'history_row_replaced' });
  assert.equal(f.service.store.get(row.envelope.id, 'in')?.state, 'ready');
  assert.equal(f.service.store.deliveryFenced(row.envelope.id), false);
});

test('MCP rejects mixed, incomplete, foreign, outgoing and noncanonical refs before file snapshots', async (t) => {
  const { f, owner } = await fixture(t);
  const row = incoming(f.service, owner.nickname);
  const other = incoming(f.service, 'Foreign', { fromNickname: 'Other sender' });
  const outgoing = {
    ...row.envelope,
    id: randomUUID(),
    fromNickname: owner.nickname,
    toNickname: 'Other',
  };
  f.service.store.insert(outgoing, 'out');
  const c = await dedicatedClient(t, f.service, owner);
  let snapshots = 0;
  f.service.files.snapshot = async () => {
    snapshots++;
    throw new Error('Unexpected snapshot');
  };
  const before = f.service.store.history(nicknameKey(owner.nickname));
  const invalid = [
    '',
    'r0',
    'r01',
    'rA',
    'r-1',
    'r1x!',
    'r1 ',
    'r1\n',
    'rzzzzzzzzzzz',
    'r' + '1'.repeat(10000),
    reference(f.service, other),
    'r' + f.service.store.get(outgoing.id, 'out')!.sequence.toString(36),
  ];
  for (const replyRef of invalid) {
    const result = await c.callTool({
      name: 'agent_send',
      arguments: {
        replyRef,
        text: 'Invalid',
        files: ['/missing'],
      },
    });
    assert.equal(result.isError, true, replyRef);
  }
  for (const mixed of [
    { recipientNode: row.envelope.fromNode },
    { recipientNickname: 'БоБ 東京' },
    { replyTo: null },
    { replyTo: row.envelope.id },
  ]) {
    const result = await c.callTool({
      name: 'agent_send',
      arguments: {
        replyRef: reference(f.service, row),
        ...mixed,
        text: 'Invalid',
        files: ['/missing'],
      },
    });
    assert.equal(result.isError, true);
  }
  for (const address of [
    {},
    { recipientNickname: 'БоБ 東京' },
    { recipientNode: row.envelope.fromNode },
  ]) {
    const result = await c.callTool({
      name: 'agent_send',
      arguments: {
        ...address,
        text: 'Invalid',
        files: ['/missing'],
      },
    });
    assert.equal(result.isError, true);
  }
  assert.equal(snapshots, 0);
  assert.deepEqual(f.service.store.history(nicknameKey(owner.nickname)), before);
  for (const address of [
    { replyRef: reference(f.service, row) },
    {
      recipientNode: row.envelope.fromNode,
      recipientNickname: row.envelope.fromNickname,
      replyTo: row.envelope.id,
    },
  ]) {
    const result = await c.callTool({
      name: 'agent_send',
      arguments: {
        ...address,
        text: 'Compatible reply',
      },
    });
    assert.ok(!result.isError, JSON.stringify(result));
  }
});

test('transfer revokes old binding and permits the approved owner of the same mailbox', async (t) => {
  const { f, owner } = await fixture(t);
  const row = incoming(f.service, owner.nickname);
  const conflict = f.service.connect({ nickname: owner.nickname, client: 'Other' });
  if (conflict.status !== 'nickname_in_use') throw new Error();
  const moved = f.service.connect({
    nickname: owner.nickname,
    client: 'Other',
    chatId: conflict.requestingChat.chatId,
    adapterId: conflict.requestingChat.adapterId,
    connectionId: conflict.connectionId,
    transferId: conflict.transferId,
    confirmTransfer: true,
  });
  if (moved.status !== 'connected') throw new Error();
  assert.throws(
    () => f.service.resolveReplyAddress(owner.binding.connectionId, { replyRef: 'invalid' }),
    /agent_moved/,
  );
  const address = f.service.resolveReplyAddress(moved.binding.connectionId, {
    replyRef: reference(f.service, row),
  });
  assert.equal(address.replyTo, null);
  f.service.files.snapshot = async () => {
    f.service.store.disconnect(moved.binding.connectionId);
    return { id: 'a'.repeat(64), name: 'a.txt', size: 1 };
  };
  await assert.rejects(
    f.service.send({
      connectionId: moved.binding.connectionId,
      ...address,
      text: 'Revoked while snapshotting',
      files: ['/fake'],
    }),
    /Connection not found/,
  );
  assert.equal(f.service.store.history(nicknameKey(owner.nickname)).messages.length, 0);
});

test('the same sender has one address across mailboxes, Unicode variants and restart, independent of the original message', async (t) => {
  const { f, owner } = await fixture(t);
  const second = f.service.connect({ nickname: 'Second', client: 'MCP' });
  if (second.status !== 'connected') assert.fail();
  const one = incoming(f.service, owner.nickname, { fromNickname: 'Éva' });
  const two = incoming(f.service, second.nickname, { fromNickname: 'E\u0301VA' });
  for (const { envelope } of [one, two]) f.service.store.ready(envelope.id);
  const read = async (id: string) =>
    ((await mcpRead(f.service, id)) as { messages: { replyRef: string }[] }).messages[0].replyRef;
  const ref = await read(owner.binding.connectionId);
  assert.match(ref, /^r0[0-9a-z]{4,10}$/);
  assert.throws(
    () => f.service.resolveReplyAddress(second.binding.connectionId, { replyRef: ref }),
    /does not identify/,
  );
  assert.equal(await read(second.binding.connectionId), ref);
  assert.throws(
    () =>
      f.service.resolveReplyAddress(owner.binding.connectionId, {
        replyRef: 'r' + one.sequence.toString(36),
      }),
    /does not identify/,
  );
  f.service.store.db.prepare('DELETE FROM timeline WHERE message_id=?').run(one.envelope.id);
  f.service.store.db.prepare('DELETE FROM messages WHERE id=?').run(one.envelope.id);
  await f.restart();
  f.service.store.incomingBySequence = () => assert.fail('no message lookup');
  const address = f.service.resolveReplyAddress(owner.binding.connectionId, { replyRef: ref });
  assert.deepEqual(address, {
    recipientNode: one.envelope.fromNode,
    recipientNickname: 'Éva',
    replyTo: null,
  });
  const sent = await f.service.send({
    ...address,
    connectionId: owner.binding.connectionId,
    text: 'reply',
  });
  assert.equal(f.service.store.get(sent.id, 'in')!.envelope.replyTo, null);
});

test('an occupied short prefix cannot redirect replies and an old message reference survives the upgrade', async (t) => {
  const { f, owner } = await fixture(t);
  const row = incoming(f.service, owner.nickname);
  const old = 'r' + row.sequence.toString(36);
  const prefix = reference(f.service, row);
  f.service.store.db.exec(
    'DROP TABLE legacy_reply_limit; DELETE FROM reply_routes; DELETE FROM reply_addresses',
  );
  f.service.store.db
    .prepare('INSERT INTO reply_addresses(digest,ref) VALUES(?,?)')
    .run('collision', prefix);
  await f.restart();
  const newer = reference(f.service, row);
  assert.notEqual(newer, prefix);
  assert.equal(newer.length, prefix.length + 1);
  assert.equal(
    f.service.resolveReplyAddress(owner.binding.connectionId, { replyRef: old }).replyTo,
    row.envelope.id,
  );
  assert.throws(
    () => f.service.resolveReplyAddress(owner.binding.connectionId, { replyRef: prefix }),
    /does not identify/,
  );
  await f.restart();
  assert.equal(reference(f.service, row), newer);
  assert.equal(
    f.service.resolveReplyAddress(owner.binding.connectionId, { replyRef: newer }).recipientNode,
    row.envelope.fromNode,
  );
});
