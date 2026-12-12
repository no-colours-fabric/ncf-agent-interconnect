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
