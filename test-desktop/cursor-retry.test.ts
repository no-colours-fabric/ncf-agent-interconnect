import assert from 'node:assert/strict';
import test from 'node:test';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { contentHash } from '../desktop/core/delivery-attempt.js';
import { NodeService } from '../desktop/core/service.js';
import { SettingsFile } from '../desktop/core/settings.js';
import { cursorRetryExhausted, cursorRetryPending } from '../desktop/shared/contracts.js';
import { until } from './aionui-fixture.js';

const marker = '[Automatic retry. If already handled, ignore.]';
const text = 'One task ё / Ω\nSecond line';
async function fixture(t: test.TestContext, mockTimeout = false) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'cursor-retry-'));
  const settings = new SettingsFile(root);
  await settings.load();
  settings.value.peerPort = settings.value.mcpPort = 0;
  await settings.save();
  let service = new NodeService(root);
  await service.open();
  t.after(async () => {
    await service.close();
    await rm(root, { recursive: true, force: true });
  });
  const chatId = randomUUID(),
    adapterId = randomUUID();
  await service.installAdapter({
    id: adapterId,
    sessionId: chatId,
    kind: 'cursor-hook',
    label: 'Cursor',
  });
  const receiver = service.connect({ client: 'Cursor', nickname: 'Receiver', chatId, adapterId });
  const sender = service.connect({ client: 'Fixture', nickname: 'Sender' });
  if (receiver.status !== 'connected' || sender.status !== 'connected') assert.fail();
  const send = (body = text) =>
    service.send({
      connectionId: sender.binding.connectionId,
      recipientNode: service.settings.value.nodeId,
      recipientNickname: 'Receiver',
      text: body,
    });
  const hook = (event: string, extra: Record<string, unknown> = {}) =>
    service.contexts.handleCursorHook(
      { event, conversationId: chatId, ...extra },
      AbortSignal.timeout(40000),
    );
  const stop = async () => {
    const result = await hook('stop', { status: 'completed' });
    assert.equal(typeof result.followup_message, 'string');
    return String(result.followup_message);
  };
  const ack = (body: string, conversationId = chatId) =>
    hook('beforeSubmitPrompt', { conversationId, promptHash: contentHash(body) });
  const lose = async (id: string) => {
    await hook('sessionEnd');
    await until(() => service.store.dispatchState(id)?.state === 'uncertain');
  };
  const restart = async () => {
    await service.close();
    service = new NodeService(root);
    await service.open();
  };
  const first = await send();
  if (mockTimeout) t.mock.timers.enable({ apis: ['setTimeout'] });
  const original = await stop();
  assert.ok(original.includes(text));
  assert.ok(!original.includes(marker));
  return {
    get service() {
      return service;
    },
    send,
    hook,
    stop,
    ack,
    lose,
    restart,
    id: first.id,
    original,
    binding: receiver.binding,
  };
}

test('Cursor retries once in the original chat, with the same envelope and reply address', async (t) => {
  const f = await fixture(t);
  const db = f.service.store;
  const original = db.get(f.id, 'in')!;
  await f.lose(f.id);
  assert.equal(db.get(f.id, 'in')?.error, cursorRetryPending);
  const prior = db.cursorRetryCandidate(f.id, f.binding.connectionId)!;
  assert.ok(prior);
  await f.hook('stop', { status: 'aborted' });
  await f.ack(f.original, randomUUID());
  assert.equal(db.get(f.id, 'in')?.state, 'ready');
  const retry = await f.stop();
  assert.ok(retry.startsWith(marker + '\n**Incoming NCF Agent Interconnect**'));
  assert.equal(retry.split(marker).length, 2);
  assert.ok(retry.includes(text));
  assert.equal(retry.split('Reply-To')[1], f.original.split('Reply-To')[1]);
  assert.throws(() => db.completeDelivery(prior.id, prior.meta.lifecycle));
  await f.ack(f.original);
  assert.equal(db.get(f.id, 'in')?.state, 'ready');
  await f.ack(retry);
  await until(() => db.get(f.id, 'in')?.state === 'processed');
  assert.equal(db.get(f.id, 'out')?.state, 'processed');
  assert.equal(db.get(f.id, 'in')?.error, null);
  const inbox = db.history(db.keyForNickname('Receiver')!).messages;
  assert.equal(inbox.length, 1);
  assert.deepEqual(inbox[0].envelope, original.envelope);
});

test('a late exact Cursor confirmation cancels a pending retry', async (t) => {
  const f = await fixture(t);
  await f.lose(f.id);
  await f.ack(f.original);
  assert.equal(f.service.store.get(f.id, 'in')?.state, 'processed');
  await f.send('Next task');
  const next = await f.stop();
  assert.ok(next.includes('Next task') && !next.includes(marker));
  await f.ack(next);
});

test('Cursor retry budget survives restarts, without blocking later tasks', async (t) => {
  const f = await fixture(t);
  await f.lose(f.id);
  await f.restart();
  const retry = await f.stop();
  assert.ok(retry.startsWith(marker));
  await f.lose(f.id);
  await f.restart();
  const db = f.service.store;
  assert.equal(db.get(f.id, 'in')?.error, cursorRetryExhausted);
  assert.equal(db.cursorRetryCandidate(f.id, f.binding.connectionId), undefined);
  await f.send('Next task');
  const next = await f.stop();
  assert.ok(next.includes('Next task') && !next.includes(marker));
  await f.ack(next);
  assert.equal(db.get(f.id, 'in')?.state, 'ready');
  await f.ack(retry);
  assert.equal(db.get(f.id, 'in')?.state, 'processed');
});

test('a disconnected owner cannot authorize a Cursor retry or late receipt', async (t) => {
  const f = await fixture(t);
  await f.lose(f.id);
  f.service.disconnect(f.binding.connectionId);
  assert.equal(f.service.store.cursorRetryCandidate(f.id, f.binding.connectionId), undefined);
  await f.ack(f.original);
  assert.equal(f.service.store.get(f.id, 'in')?.state, 'ready');
});

test('a second completed stop during a missing confirmation consumes just one marked retry', async (t) => {
  const f = await fixture(t, true);
  const next = f.stop();
  t.mock.timers.tick(30000);
  t.mock.timers.reset();
  const retry = await next;
  assert.ok(retry.startsWith(marker));
  await f.ack(retry);
  await until(() => f.service.store.get(f.id, 'in')?.state === 'processed');
});

test('a fresh Cursor wait never resubmits legacy or MCP uncertainty', async (t) => {
  const f = await fixture(t);
  await f.ack(f.original);
  const db = f.service.store;
  await until(() => db.get(f.id, 'in')?.state === 'processed');
  const held = [];
  for (const transport of ['native', 'mcp-response'] as const) {
    const { id } = await f.send(transport);
    held.push(id);
    const prior = db.reserveDelivery({
      connectionId: f.binding.connectionId,
      ids: [id],
      transport,
      lifecycle: { service: randomUUID(), transport: randomUUID() },
    });
    db.sealDelivery(prior.id, contentHash(transport));
    db.issueDelivery(prior.id);
    db.uncertainDelivery(prior.id);
  }
  await f.restart();
  await f.send('Fresh task');
  const fresh = await f.stop();
  assert.ok(fresh.includes('Fresh task') && !fresh.includes(marker));
  await f.ack(fresh);
  for (const id of held) assert.equal(f.service.store.dispatchState(id)?.state, 'uncertain');
});

test('an approved transfer carries a single marked retry before later tasks in the new chat', async (t) => {
  const f = await fixture(t);
  await f.lose(f.id);
  const adapterId = randomUUID(),
    chatId = randomUUID();
  await f.service.installAdapter({
    id: adapterId,
    kind: 'cursor-hook',
    label: 'Cursor B',
    sessionId: chatId,
  });
  const args = { nickname: 'Receiver', client: 'Cursor', chatId, adapterId };
  const preview = f.service.connect(args);
  if (preview.status !== 'nickname_in_use') assert.fail();
  const transferred = f.service.connect({
    ...args,
    connectionId: preview.connectionId,
    transferId: preview.transferId,
    confirmTransfer: true,
  });
  if (transferred.status !== 'connected') assert.fail();
  await f.ack(f.original);
  await f.send('Task B');
  const next = await f.hook('stop', { status: 'completed', conversationId: chatId });
  const actual = String(next.followup_message);
  assert.ok(actual.startsWith(marker) && actual.includes(text) && !actual.includes('Task B'));
  await f.ack(actual, chatId);
  const db = f.service.store;
  await until(() => db.get(f.id, 'in')?.state === 'processed');
  const fresh = String(
    (await f.hook('stop', { status: 'completed', conversationId: chatId })).followup_message,
  );
  assert.ok(fresh.includes('Task B') && !fresh.includes(marker));
  await f.ack(fresh, chatId);
  assert.equal(db.history(db.keyForNickname('Receiver')!).messages.length, 2);
});

test('reconnecting to the same Cursor chat preserves the allowance and never refreshes it', async (t) => {
  const f = await fixture(t);
  await f.lose(f.id);
  let prior = f.binding;
  for (let i = 0; i < 2; i++) {
    f.service.disconnect(prior.connectionId);
    const next = f.service.connect({
      nickname: 'Receiver',
      client: 'Cursor',
      adapterId: prior.adapterId,
      chatId: prior.chatId,
    });
    if (next.status !== 'connected') assert.fail();
    prior = next.binding;
    await f.restart();
    if (!i) {
      const retry = await f.stop();
      assert.ok(retry.startsWith(marker) && retry.includes(text));
      await f.lose(f.id);
    }
  }
  await f.send('Fresh');
  const fresh = await f.stop();
  assert.ok(fresh.includes('Fresh') && !fresh.includes(marker));
  await f.ack(fresh);
  assert.equal(f.service.store.get(f.id, 'in')?.state, 'ready');
});

test('a confirmed reset removes even an unused transferred retry before a restart', async (t) => {
  const f = await fixture(t);
  await f.lose(f.id);
  f.service.disconnect(f.binding.connectionId);
  const same = f.service.connect({
    nickname: 'Receiver',
    client: 'Cursor',
    adapterId: f.binding.adapterId,
    chatId: f.binding.chatId,
  });
  assert.equal(same.status, 'connected');
  assert.equal(f.service.store.isTransferredRetry(f.id), true);
  const args = { nickname: 'Receiver', client: 'Fixture', chatId: randomUUID() };
  const preview = f.service.connect(args);
  if (preview.status !== 'nickname_in_use') assert.fail();
  const next = f.service.connect({
    ...args,
    connectionId: preview.connectionId,
    transferId: preview.choices.find((c) => c.mode === 'reset')!.transferId,
    confirmTransfer: true,
    resetHistory: true,
  });
  assert.equal(next.status, 'connected');
  await f.restart();
  assert.equal(f.service.store.get(f.id, 'in'), undefined);
  assert.equal(f.service.store.isTransferredRetry(f.id), false);
  assert.equal(f.service.store.dispatchState(f.id), null);
});
