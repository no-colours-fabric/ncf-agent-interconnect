import assert from 'node:assert/strict';
import test from 'node:test';
import { startOpenCodeV2 } from '../desktop/integrations/opencode-v2.js';
import { until } from './aionui-fixture.js';
import { OpenCodeV2HostFixture, openCodeV2ProductFixture } from './fixtures/opencode-v2-host.js';

for (const restart of ['plugin', 'node'] as const) {
  test(
    'queued v2 inbox recovers without another tool call after restarting ' + restart,
    async (t) => {
      const f = await openCodeV2ProductFixture(t);
      const chat = f.host.addSession('ses_receiving');
      f.host.addSession('ses_sibling');
      await f.call(chat, 'agent_connect', { nickname: 'Receiver' });
      const binding = f.service.store.bindingForNickname('Receiver')!;
      await until(() => f.service.adapters.get(binding.adapterId).status().state === 'ready');
      const sender = f.service.connect({ nickname: 'Sender', client: 'test' });
      if (sender.status !== 'connected') assert.fail(sender.status);
      let host = f.host;
      if (restart === 'plugin') await f.handle.dispose();
      else {
        f.service.settings.value.mcpPort = Number(new URL(f.provision.nodeUrl).port);
        await f.service.settings.save();
        await f.service.stop();
        await f.service.start();
      }
      const sent = await f.service.send({
        connectionId: sender.binding.connectionId,
        recipientNode: f.service.settings.value.nodeId,
        recipientNickname: 'Receiver',
        text: 'Only once to the original chat',
      });
      if (restart === 'plugin') {
        host = new OpenCodeV2HostFixture();
        host.context.options = f.host.context.options;
        for (const [id, info] of f.host.sessions) host.sessions.set(id, structuredClone(info));
        const handle = await startOpenCodeV2(host.context, f.provision);
        t.after(() => handle.dispose());
      }
      await until(() => f.service.opencodeV2.runtime().some((e) => e.state === 'registered'));
      await until(() => f.service.store.get(sent.id, 'in')?.state === 'processed', 3000);
      assert.equal(
        f.service.store.bindingForNickname('Receiver')?.connectionId,
        binding.connectionId,
      );
      // Receipt commits before the plugin arms the next delivery.
      await until(() => f.service.adapters.get(binding.adapterId).status().state === 'ready');
      const entry = f.service
        .agentDirectories()
        .find((d) => d.local)!
        .agents.find((a) => a.nickname === 'Receiver');
      assert.equal(entry?.availability, 'online');
      assert.equal(entry?.delivery, 'automatic');
      assert.deepEqual(
        host.prompts.map((p) => p.sessionID),
        [chat],
      );
      assert.match(host.prompts[0].text, /Only once to the original chat/);
      assert.equal(
        f.service.store.deliveryAttempt(host.prompts[0].id!.slice(4)).meta.phase,
        'committed',
      );
      assert.equal(f.service.store.get(sent.id, 'out')?.state, 'processed');
    },
  );
}

test('a different chat with the saved ID cannot receive the queue; one remaining verified runtime can', async (t) => {
  const f = await openCodeV2ProductFixture(t);
  const chat = f.host.addSession('ses_same_id');
  await f.call(chat, 'agent_connect', { nickname: 'Receiver' });
  const saved = f.host.sessions.get(chat)!;
  const binding = f.service.store.bindingForNickname('Receiver')!;
  await f.handle.dispose();
  await until(
    () =>
      f.service.opencodeV2.runtime().length === 0 &&
      f.service.adapters.get(binding.adapterId).status().state === 'error',
  );
  const source = f.service.connect({ nickname: 'Source', client: 'fixture' });
  if (source.status !== 'connected') assert.fail(source.status);
  const sent = await f.service.send({
    connectionId: source.binding.connectionId,
    recipientNode: f.service.settings.value.nodeId,
    recipientNickname: 'Receiver',
    text: 'Private to the original chat',
  });
  const different = new OpenCodeV2HostFixture();
  different.context.options = f.host.context.options;
  different.sessions.set(chat, {
    ...saved,
    time: { ...saved.time, created: saved.time.created + 1 },
  });
  let probes = 0;
  different.beforeGet = async () => {
    probes++;
  };
  const wrong = await startOpenCodeV2(different.context, f.provision);
  t.after(() => wrong.dispose());
  await until(() => probes > 0);
  const exact = new OpenCodeV2HostFixture();
  exact.context.options = f.host.context.options;
  exact.sessions.set(chat, structuredClone(saved));
  const matching = await startOpenCodeV2(exact.context, f.provision);
  t.after(() => matching.dispose());
  assert.equal(f.service.store.get(sent.id, 'in')?.state, 'ready');
  assert.equal(f.service.store.dispatchState(sent.id), null);
  await wrong.dispose();
  await until(() => f.service.store.get(sent.id, 'in')?.state === 'processed');
  assert.deepEqual(different.prompts, []);
  assert.deepEqual(
    exact.prompts.map((p) => p.sessionID),
    [chat],
  );
  assert.equal(f.service.store.bindingForNickname('Receiver')?.connectionId, binding.connectionId);
});

function revert(host: OpenCodeV2HostFixture, sessionID: string) {
  host.events.publish({
    id: 'evt_revert',
    type: 'session.revert.committed',
    created: Date.now(),
    location: { directory: host.workspace },
    data: { sessionID },
  });
}

test('a committed revert preserves the exact mailbox, wakes it and resumes steer without reconnecting', async (t) => {
  const f = await openCodeV2ProductFixture(t);
  const chat = f.host.addSession('ses_revert');
  f.host.addSession('ses_sibling');
  await f.call(chat, 'agent_connect', { nickname: 'Receiver' });
  const binding = f.service.store.bindingForNickname('Receiver')!;
  const status = () => f.service.adapters.get(binding.adapterId).status();
  await until(() => status().state === 'ready');
  const sender = f.service.connect({ nickname: 'Sender', client: 'test' });
  if (sender.status !== 'connected') assert.fail(sender.status);
  const send = async (text: string) => {
    const sent = await f.service.send({
      connectionId: sender.binding.connectionId,
      recipientNode: f.service.settings.value.nodeId,
      recipientNickname: 'Receiver',
      text,
    });
    await until(() => f.service.store.get(sent.id, 'in')?.state === 'processed');
    assert.equal(f.service.store.get(sent.id, 'out')?.state, 'processed');
    const prompt = f.host.prompts.at(-1)!;
    assert.equal(prompt.sessionID, chat);
    assert.ok(prompt.text.includes(text));
    assert.equal(f.service.store.deliveryAttempt(prompt.id!.slice(4)).meta.phase, 'committed');
    return prompt.delivery;
  };
  const waits = f.host.waitCalls;
  revert(f.host, chat);
  await until(() => f.host.waitCalls > waits && status().state === 'ready');
  assert.notEqual(status().released, true);
  assert.equal(await send('First after rewind'), 'queue');
  await until(() => status().state === 'ready');
  f.host.status(chat, 'busy');
  revert(f.host, chat);
  assert.equal(await send('Second after rewind'), 'steer');
  assert.equal(f.host.prompts.length, 2);
  assert.deepEqual(f.service.store.bindingForNickname('Receiver'), binding);
  const reply = await f.call(chat, 'agent_send', {
    recipientNode: f.service.settings.value.nodeId,
    recipientNickname: 'Sender',
    text: 'Still connected',
  });
  assert.equal((reply.structuredContent as { accepted: boolean }).accepted, true);

  await f.handle.dispose();
  const host = new OpenCodeV2HostFixture();
  host.context.options = f.host.context.options;
  host.sessions.set(chat, structuredClone(f.host.sessions.get(chat)!));
  const handle = await startOpenCodeV2(host.context, f.provision);
  t.after(() => handle.dispose());
  await until(() => host.waitCalls > 0 && status().state === 'ready');
  assert.deepEqual(f.service.store.bindingForNickname('Receiver'), binding);
  assert.equal(host.prompts.length, 0);
});
