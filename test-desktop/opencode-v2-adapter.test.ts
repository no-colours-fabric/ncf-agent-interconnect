import test from 'node:test';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import assert from 'node:assert/strict';
import {
  OpenCodeV2HostFixture,
  openCodeV2ProductFixture,
  Deferred,
} from './fixtures/opencode-v2-host.js';
import { randomUUID } from 'node:crypto';
import { startOpenCodeV2 } from '../desktop/integrations/opencode-v2.js';
import { until } from './aionui-fixture.js';
import type { ConnectResult } from '../desktop/core/agent-store.js';
import type { NodeService } from '../desktop/core/service.js';
import { openCodeV2PayloadHash } from '../desktop/core/opencode-v2-protocol.js';

function changed(service: NodeService, condition: () => boolean): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      service.off('change', check);
      reject(new Error('Expected isolated v2 state transition'));
    }, 3000);
    const check = () => {
      if (!condition()) return;
      clearTimeout(timer);
      service.off('change', check);
      resolve();
    };
    service.on('change', check);
    check();
  });
}
test('v2 shared setup route cannot authorize an outgoing request from a legacy instance', async (t) => {
  const { service, host, call } = await openCodeV2ProductFixture(t, { legacy: true });
  const chat = host.addSession('ses_shared_setup_only');
  const connected = await call(chat, 'agent_connect', { nickname: 'Legacy fixture' });
  assert.equal(connected.isError, undefined);
  const result = await call(chat, 'agent_send', {
    recipientNode: service.settings.value.nodeId,
    recipientNickname: 'Destination',
    text: 'only a fixture',
  });
  assert.equal(result.isError, true);
  assert.equal((result.structuredContent as { status: string }).status, 'send_chat_unverified');
  assert.equal(
    service.store.history(service.store.keyForNickname('Legacy fixture')!).messages.length,
    0,
  );
});

test('v2 exact own-handler connect does not await idle; canonical content joins real bridge evidence into common receipt', async (t) => {
  const { service, host, call } = await openCodeV2ProductFixture(t);
  const id = host.addSession('ses_Тайд漢字');
  host.busy.add(id);
  const connection = await call(id, 'agent_connect', { nickname: 'V2 fixture recipient' });
  assert.equal(connection.isError, undefined, JSON.stringify(connection));
  const result = connection.structuredContent as {
    status: string;
    binding: { connectionId: string; adapterId: string };
  };
  assert.equal(result.status, 'connected');
  assert.equal(host.prompts.length, 0);
  assert.equal(host.waitCalls, 1);
  host.status(id, 'idle');
  await changed(
    service,
    () => service.adapters.get(result.binding.adapterId).status().state === 'ready',
  );
  const sender = service.connect({ nickname: 'Fixture sender', client: 'isolated fixture' });
  assert.equal(sender.status, 'connected');
  if (sender.status !== 'connected') throw new Error();
  const text = 'Plain canonical body 漢字';
  const sent = await service.send({
    connectionId: sender.binding.connectionId,
    recipientNode: service.settings.value.nodeId,
    recipientNickname: 'V2 fixture recipient',
    text,
  });
  await changed(service, () => service.store.get(sent.id, 'in')?.state === 'processed');
  assert.equal(host.prompts.length, 1);
  assert.equal(host.prompts[0].sessionID, id);
  const attempt = service.store.deliveryAttempt(host.prompts[0].id!.slice(4));
  assert.equal(attempt.meta.phase, 'committed');
  assert.equal(host.prompts[0].id, attempt.meta.host?.messageId);
  assert.equal(attempt.meta.host?.messageId, 'msg_' + attempt.id);
  assert.equal(
    attempt.meta.payloadHash,
    openCodeV2PayloadHash({
      sessionID: host.prompts[0].sessionID,
      id: host.prompts[0].id!,
      text: host.prompts[0].text,
      delivery: 'queue',
      resume: true,
    }),
  );
  const ref = host.prompts[0].text.match(/replyRef="(r0[0-9a-z]{4,10})"/)![1];
  assert.match(
    host.prompts[0].text,
    new RegExp(
      '^\\*\\*Incoming NCF Agent Interconnect\\*\\*\\n' +
        'From: "Fixture sender"\\n' +
        'Sent: .+\\n' +
        'Delivered: .+\\n\\n' +
        text +
        '\\n\\nReply-To "Fixture sender": ' +
        ref +
        '\\nUse agent_send\\(replyRef="' +
        ref +
        '", text\\) to reply\\.$',
    ),
  );
  assert.equal(host.prompts[0].text.includes('agent_read'), false);
  const reply = await call(id, 'agent_send', {
    replyRef: ref,
    text: 'Source fixture reply',
  });
  assert.equal(reply.isError, undefined, JSON.stringify(reply));
});
test('v2 late current-boot projection completes only its same uncertain common attempt without replay', async (t) => {
  const { service, host, call } = await openCodeV2ProductFixture(t, { timeoutMs: 40 });
  const id = host.addSession('ses_late');
  host.promptResult = async (input) => host.user(input);
  const connect = await call(id, 'agent_connect', { nickname: 'Late fixture' });
  assert.equal(connect.isError, undefined, JSON.stringify(connect));
  const result = connect.structuredContent as { binding: { adapterId: string } };
  await changed(
    service,
    () => service.adapters.get(result.binding.adapterId).status().state === 'ready',
  );
  const sender = service.connect({ nickname: 'Source sender', client: 'isolated' });
  if (sender.status !== 'connected') throw new Error();
  const sent = await service.send({
    connectionId: sender.binding.connectionId,
    recipientNode: service.settings.value.nodeId,
    recipientNickname: 'Late fixture',
    text: 'one saved body',
  });
  await changed(service, () => service.store.dispatchState(sent.id)?.state === 'uncertain');
  assert.equal(service.store.get(sent.id, 'in')?.state, 'ready');
  assert.equal(host.prompts.length, 1);
  const saved = host.prompts[0].id!.slice(4);
  host.delivered(id, host.prompts[0].id!);
  await changed(service, () => service.store.get(sent.id, 'in')?.state === 'processed');
  assert.equal(service.store.deliveryAttempt(saved).id, saved);
  assert.equal(host.prompts.length, 1);
});

test('owner revocation during final private verification prevents any native body release', async (t) => {
  const { service, host, call } = await openCodeV2ProductFixture(t);
  const id = host.addSession('ses_gate_race'),
    connection = await call(id, 'agent_connect', { nickname: 'Gate race' });
  assert.equal(connection.isError, undefined, JSON.stringify(connection));
  const binding = (
    connection.structuredContent as { binding: { connectionId: string; adapterId: string } }
  ).binding;
  await changed(service, () => service.adapters.get(binding.adapterId).status().state === 'ready');
  const original = service.opencodeV2.auth.authenticate.bind(service.opencodeV2.auth),
    entered = new Deferred<void>(),
    release = new Deferred<void>();
  let calls = 0;
  service.opencodeV2.auth.authenticate = async (...args) => {
    const result = await original(...args);
    if (++calls === 2) {
      entered.resolve();
      await release.promise;
    }
    return result;
  };
  t.after(() => {
    release.resolve();
    service.opencodeV2.auth.authenticate = original;
  });
  const sender = service.connect({ nickname: 'Gate sender', client: 'fixture' });
  if (sender.status !== 'connected') throw new Error();
  const sent = await service.send({
    connectionId: sender.binding.connectionId,
    recipientNode: service.settings.value.nodeId,
    recipientNickname: 'Gate race',
    text: 'Must not leave after revocation',
  });
  await entered.promise;
  service.disconnect(binding.connectionId);
  release.resolve();
  await changed(service, () =>
    ['uncertain', 'failed'].includes(service.store.dispatchState(sent.id)?.state ?? ''),
  );
  assert.equal(host.prompts.length, 0);
  assert.equal(service.store.dispatchState(sent.id)?.state, 'failed');
  assert.equal(service.store.get(sent.id, 'in')?.state, 'ready');
});

test('v2 native reservation fences explicit MCP read until the exact projected receipt', async (t) => {
  const { service, host, call } = await openCodeV2ProductFixture(t),
    id = host.addSession('ses_native_first');
  const connection = await call(id, 'agent_connect', { nickname: 'Native first' });
  assert.equal(connection.isError, undefined, JSON.stringify(connection));
  const binding = (
    connection.structuredContent as { binding: { connectionId: string; adapterId: string } }
  ).binding;
  await changed(service, () => service.adapters.get(binding.adapterId).status().state === 'ready');
  const entered = new Deferred<void>(),
    release = new Deferred<void>();
  host.promptResult = async (input) => {
    entered.resolve();
    await release.promise;
    host.delivered(id, input.id!);
    return host.user(input);
  };
  t.after(() => release.resolve());
  const sender = service.connect({ nickname: 'Race sender', client: 'fixture' });
  if (sender.status !== 'connected') throw new Error();
  const sent = await service.send({
    connectionId: sender.binding.connectionId,
    recipientNode: service.settings.value.nodeId,
    recipientNickname: 'Native first',
    text: 'One common content path',
  });
  await entered.promise;
  const read = await call(id, 'agent_read', { connectionId: binding.connectionId });
  assert.equal(read.isError, true);
  assert.equal(service.store.get(sent.id, 'in')?.state, 'ready');
  release.resolve();
  await changed(service, () => service.store.get(sent.id, 'in')?.state === 'processed');
  assert.equal(host.prompts.length, 1);
});
test('v2 explicit MCP receipt first prevents later native release when idle arms', async (t) => {
  const { service, host, call } = await openCodeV2ProductFixture(t),
    id = host.addSession('ses_mcp_first');
  host.busy.add(id);
  const connection = await call(id, 'agent_connect', { nickname: 'MCP first' });
  assert.equal(connection.isError, undefined, JSON.stringify(connection));
  const binding = (
    connection.structuredContent as { binding: { connectionId: string; adapterId: string } }
  ).binding;
  const sender = service.connect({ nickname: 'Explicit sender', client: 'fixture' });
  if (sender.status !== 'connected') throw new Error();
  const sent = await service.send({
    connectionId: sender.binding.connectionId,
    recipientNode: service.settings.value.nodeId,
    recipientNickname: 'MCP first',
    text: 'Explicit read wins',
  });
  const read = await call(id, 'agent_read', { connectionId: binding.connectionId });
  assert.equal(read.isError, undefined, JSON.stringify(read));
  assert.equal(service.store.get(sent.id, 'in')?.state, 'processed');
  host.status(id, 'idle');
  await changed(service, () => service.adapters.get(binding.adapterId).status().state === 'ready');
  assert.equal(host.prompts.length, 0);
});

test('v2 restores an exact saved sender after a plugin restart and rejects a different chat with the same ID', async (t) => {
  const f = await openCodeV2ProductFixture(t);
  const chat = f.host.addSession('ses_sender');
  const connected = await f.call(chat, 'agent_connect', { nickname: 'Owner' });
  assert.equal((connected.structuredContent as { status: string }).status, 'connected');
  const persisted = structuredClone(f.host.sessions.get(chat)!);
  await f.handle.dispose();
  const host = new OpenCodeV2HostFixture();
  host.context.options = f.host.context.options;
  host.sessions.set(chat, {
    ...persisted,
    time: { ...persisted.time, created: persisted.time.created + 1 },
  });
  const handle = await startOpenCodeV2(host.context, f.provision);
  t.after(() => handle.dispose());
  const client = await f.connectHost(host);
  const send = (id: string) =>
    client.callTool({
      name: 'agent_send',
      arguments: {
        id,
        recipientNode: f.service.settings.value.nodeId,
        recipientNickname: 'Destination',
        text: 'After plugin restart',
      },
      _meta: { 'ai.opencode/sessionID': chat },
    });
  const refused = randomUUID();
  assert.equal((await send(refused)).isError, true);
  assert.equal(f.service.store.get(refused, 'out'), undefined);
  host.sessions.set(chat, persisted);
  const other = new OpenCodeV2HostFixture();
  other.context.options = f.host.context.options;
  const competing = await startOpenCodeV2(other.context, f.provision);
  try {
    const ambiguous = randomUUID();
    assert.equal((await send(ambiguous)).isError, true);
    assert.equal(f.service.store.get(ambiguous, 'out'), undefined);
  } finally {
    await competing.dispose();
  }
  await until(
    () => f.service.opencodeV2.runtime().filter((x) => x.state === 'registered').length === 1,
  );
  const id = randomUUID();
  assert.equal((await send(id)).isError, undefined);
  assert.equal(f.service.store.get(id, 'out')?.envelope.fromNickname, 'Owner');
  assert.equal(
    f.service.store.history(f.service.store.keyForNickname('Owner')!).messages.length,
    1,
  );
});
test('v2 reattaches its private transport after the node restarts, before the next send', async (t) => {
  const f = await openCodeV2ProductFixture(t);
  const chat = f.host.addSession('ses_retained');
  assert.equal(
    (
      (await f.call(chat, 'agent_connect', { nickname: 'Owner' })).structuredContent as {
        status: string;
      }
    ).status,
    'connected',
  );
  f.service.settings.value.mcpPort = Number(new URL(f.provision.nodeUrl).port);
  await f.service.settings.save();
  await f.service.stop();
  await f.service.start();
  const base = f.configuration.mcp.servers.ncf_agent_interconnect;
  await until(() => Boolean(f.host.route(base).headers['x-ncf-opencode-epoch']));
  const client = await f.connectHost(f.host);
  const id = randomUUID();
  const response = await client.callTool({
    name: 'agent_send',
    arguments: {
      id,
      recipientNode: f.service.settings.value.nodeId,
      recipientNickname: 'Destination',
      text: 'After NCF restart',
    },
    _meta: { 'ai.opencode/sessionID': chat },
  });
  assert.equal(response.isError, undefined);
  assert.equal(f.service.store.get(id, 'out')?.envelope.fromNickname, 'Owner');
  assert.equal(
    f.service.store.history(f.service.store.keyForNickname('Owner')!).messages.length,
    1,
  );
});

for (const late of [false, true])
  test(
    'approved v2 transfer notifies only the former chat once and keeps history, delayed receipt=' +
      late,
    async (t) => {
      const { service, host, call } = await openCodeV2ProductFixture(t, {
        timeoutMs: late ? 120 : 3000,
      });
      const former = host.addSession('ses_former');
      const current = host.addSession('ses_current');
      const nickname = 'Transfer fixture';
      const connect = async (chat: string, options = {}) => {
        const reply = await call(chat, 'agent_connect', { nickname, ...options });
        assert.equal(reply.isError, undefined, JSON.stringify(reply));
        return reply.structuredContent as unknown as ConnectResult;
      };
      const first = await connect(former);
      if (first.status !== 'connected') assert.fail(first.status);
      const sender = service.connect({ nickname: 'Transfer source', client: 'fixture' });
      if (sender.status !== 'connected') assert.fail(sender.status);
      const sent = await service.send({
        connectionId: sender.binding.connectionId,
        recipientNode: service.settings.value.nodeId,
        recipientNickname: nickname,
        text: 'Keep this history',
      });
      await changed(service, () => service.store.get(sent.id, 'in')?.state === 'processed');
      const pending = await connect(current);
      if (pending.status !== 'nickname_in_use') assert.fail(pending.status);
      assert.equal(host.prompts.length, 1);
      if (late) host.promptResult = async (input) => host.user(input);
      const moved = await connect(current, {
        connectionId: pending.connectionId,
        transferId: pending.transferId,
        confirmTransfer: true,
      });
      if (moved.status !== 'connected') assert.fail(moved.status);
      assert.equal(moved.binding.chatId, current);
      assert.throws(() => service.store.assertOwner(first.binding.connectionId));
      const notice =
        'Agent ' +
        nickname +
        ' was moved to another chat by the user. This connection is disabled.';
      const noticeState = () =>
        service.store.db.prepare('SELECT dispatch_state FROM system_events').get()?.dispatch_state;
      if (late) {
        await until(() => noticeState() === 'uncertain');
        assert.equal(host.prompts[1].sessionID, former);
        host.delivered(former, host.prompts[1].id!);
      }
      await until(() => noticeState() === 'admitted');
      assert.deepEqual(
        host.prompts.slice(1).map(({ sessionID, text }) => [sessionID, text]),
        [[former, notice]],
      );
      const history = service.store.history(service.store.keyForNickname(nickname)!).messages;
      assert.deepEqual(
        history.map((row) => row.envelope.id),
        [sent.id],
      );
      const blocked = await call(former, 'agent_send', {
        recipientNode: service.settings.value.nodeId,
        recipientNickname: 'Transfer source',
        text: 'retired sender',
      });
      assert.equal(blocked.isError, true);
      const reply = await call(current, 'agent_send', {
        recipientNode: service.settings.value.nodeId,
        recipientNickname: 'Transfer source',
        text: 'current sender',
      });
      assert.equal(reply.isError, undefined, JSON.stringify(reply));
      assert.equal(host.prompts.length, 2);
    },
  );

test('a reply to the assignment from A arrives exactly once in B after an approved name transfer', async (t) => {
  const { service, host, call } = await openCodeV2ProductFixture(t);
  const old = host.addSession('ses_old');
  const current = host.addSession('ses_new');
  const recipient = host.addSession('ses_recipient');
  const connect = async (chat: string, nickname: string, extra = {}) => {
    const result = await call(chat, 'agent_connect', { nickname, ...extra });
    assert.equal(result.isError, undefined, JSON.stringify(result));
    return result.structuredContent as unknown as ConnectResult;
  };
  const first = await connect(old, 'Баки');
  const responder = await connect(recipient, 'Валли');
  if (first.status !== 'connected' || responder.status !== 'connected') assert.fail();
  const send = async (chat: string, args: Record<string, unknown>) => {
    const result = await call(chat, 'agent_send', args);
    assert.equal(result.isError, undefined, JSON.stringify(result));
    const id = (result.structuredContent as { id: string }).id;
    await changed(service, () => service.store.get(id, 'in')?.state === 'processed');
    return service.store.get(id, 'in')!.envelope;
  };
  const assignment = {
    recipientNickname: 'Валли',
    recipientNode: service.settings.value.nodeId,
    text: 'Проверь расчёт',
  };
  await send(old, assignment);
  const refs = () =>
    host.prompts
      .filter((p) => p.sessionID === recipient)
      .map((p) => p.text.match(/replyRef="(r0[0-9a-z]{4,10})"/)![1]);
  const [replyRef] = refs();
  assert.ok(replyRef);
  const pending = await connect(current, 'Баки');
  if (pending.status !== 'nickname_in_use') assert.fail();
  const moved = await connect(current, 'Баки', {
    connectionId: pending.connectionId,
    transferId: pending.transferId,
    confirmTransfer: true,
  });
  if (moved.status !== 'connected') assert.fail();
  assert.throws(() => service.store.assertOwner(first.binding.connectionId));
  const response = await send(recipient, { replyRef, text: 'Расчёт верный' });
  assert.equal(response.replyTo, null);
  assert.equal(response.toNickname, 'Баки');
  assert.deepEqual(
    host.prompts.filter((p) => p.text.includes('Расчёт верный')).map((p) => p.sessionID),
    [current],
  );
  await send(current, assignment);
  assert.deepEqual(refs(), [replyRef, replyRef]);
});

test('Cursor eligible retry transferred to OpenCode v2, plus one fresh task', async (t) => {
  const { service, host, call } = await openCodeV2ProductFixture(t);
  const file = path.join(service.settings.value.exportRoots[0], 'brief.txt');
  await writeFile(file, 'original');
  const chatId = randomUUID(),
    adapterId = randomUUID();
  await service.installAdapter({
    id: adapterId,
    sessionId: chatId,
    kind: 'cursor-hook',
    label: 'Cursor',
  });
  const old = service.connect({ client: 'Cursor', nickname: 'Receiver', adapterId, chatId });
  const sender = service.connect({ nickname: 'Sender', client: 'fixture' });
  if (sender.status !== 'connected' || old.status !== 'connected') throw Error();
  const send = (text: string) =>
    service.send({
      connectionId: sender.binding.connectionId,
      recipientNode: service.settings.value.nodeId,
      recipientNickname: 'Receiver',
      text,
      files: text === 'first' ? [file] : [],
    });
  const a = await send('first');
  const original = service.store.get(a.id, 'in')!.envelope;
  assert.equal(original.attachments.length, 1);
  const hook = (event: string) =>
    service.contexts.handleCursorHook(
      { event, conversationId: chatId, status: 'completed' },
      AbortSignal.timeout(2000),
    );
  await hook('stop');
  await hook('sessionEnd');
  await until(() => service.store.dispatchState(a.id)?.state === 'uncertain');
  assert.ok(service.store.cursorRetryCandidate(a.id, old.binding.connectionId));
  const id = host.addSession('ses_move');
  const proposal = (await call(id, 'agent_connect', { nickname: 'Receiver' }))
    .structuredContent as ConnectResult;
  if (proposal.status !== 'nickname_in_use') assert.fail();
  const moved = await call(id, 'agent_connect', {
    nickname: 'Receiver',
    connectionId: proposal.connectionId,
    transferId: proposal.transferId,
    confirmTransfer: true,
  });
  assert.equal((moved.structuredContent as ConnectResult).status, 'connected');
  const b = await send('second');
  await until(() => service.store.get(b.id, 'in')?.state === 'processed');

  assert.equal(host.prompts.length, 2);
  assert.ok(host.prompts[0].text.startsWith('[Automatic retry. If already handled, ignore.]'));
  assert.ok(host.prompts[0].text.includes('first'));
  assert.ok(host.prompts[0].text.includes('brief.txt'));
  assert.equal(host.prompts[0].sessionID, id);
  assert.deepEqual(service.store.get(a.id, 'in')?.envelope, original);
  assert.ok(
    host.prompts[1].text.includes('second') && !host.prompts[1].text.includes('Automatic retry'),
  );
  assert.equal(service.store.get(a.id, 'in')?.state, 'processed');
  assert.equal(service.store.get(a.id, 'out')?.state, 'processed');
  assert.equal(service.store.get(a.id, 'in')?.envelope.text, 'first');
});

for (const mode of ['no reconnect', 'recover binding', 'replace binding'] as const)
  test('v2 lost projection permits new work with ' + mode, async (t) => {
    const { service, host, call } = await openCodeV2ProductFixture(t, { timeoutMs: 120 });
    const id = host.addSession('ses_late_receipt');
    host.promptResult = async (input) => host.user(input);
    const connect = async () => {
      const result = (await call(id, 'agent_connect', { nickname: 'Receiver' }))
        .structuredContent as ConnectResult;
      if (result.status !== 'connected') assert.fail();
      assert.equal(result.binding.chatId, id);
      await changed(
        service,
        () => service.adapters.get(result.binding.adapterId).status().state === 'ready',
      );
      return result.binding;
    };
    const initial = await connect();
    const sender = service.connect({ nickname: 'Sender', client: 'Fixture' });
    if (sender.status !== 'connected') assert.fail();
    const send = (text: string) =>
      service.send({
        connectionId: sender.binding.connectionId,
        recipientNode: service.settings.value.nodeId,
        recipientNickname: 'Receiver',
        text,
      });
    const a = await send('first');
    await changed(service, () => service.store.dispatchState(a.id)?.state === 'uncertain');
    if (mode === 'replace binding') service.disconnect(initial.connectionId);
    if (mode !== 'no reconnect') await connect();
    host.promptResult = undefined;
    const b = await send('second');
    await changed(service, () => service.store.get(b.id, 'in')?.state === 'processed');
    assert.equal(service.store.get(a.id, 'in')?.state, 'ready');
    host.delivered(id, host.prompts[0].id!);
    if (mode === 'no reconnect')
      await changed(service, () => service.store.get(a.id, 'in')?.state === 'processed');
    const c = await send('third');
    await changed(service, () => service.store.get(c.id, 'in')?.state === 'processed');
    assert.equal(host.prompts.length, 3);
    for (const prompt of host.prompts) assert.equal(prompt.sessionID, id);
    if (mode === 'replace binding') assert.equal(service.store.get(a.id, 'in')?.state, 'ready');
  });
