import assert from 'node:assert/strict';
import test from 'node:test';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { startOpenCodeV2, parseOpenCodeV2Provision } from '../desktop/integrations/opencode-v2.js';
import { OpenCodeV2SetupService } from '../desktop/core/mcp-setup.js';
import { until } from './aionui-fixture.js';
import { OpenCodeV2HostFixture, openCodeV2ProductFixture } from './fixtures/opencode-v2-host.js';

async function fixture(t: test.TestContext) {
  const f = await openCodeV2ProductFixture(t, { timeoutMs: 10000 });
  const chat = f.host.addSession('ses_original');
  await f.call(chat, 'agent_connect', { nickname: 'Receiver' });
  const binding = f.service.store.bindingForNickname('Receiver')!;
  const status = () => f.service.adapters.get(binding.adapterId).status();
  const profile = () => f.service.settings.value.adapters.find((p) => p.id === binding.adapterId)!;
  await until(() => status().state === 'ready');
  const sender = f.service.connect({ nickname: 'Sender', client: 'test' });
  if (sender.status !== 'connected') assert.fail();
  const send = (text: string) =>
    f.service.send({
      connectionId: sender.binding.connectionId,
      recipientNode: f.service.settings.value.nodeId,
      recipientNickname: 'Receiver',
      text,
    });
  const destination = new OpenCodeV2HostFixture('/isolated/main');
  destination.context.options = f.host.context.options;
  destination.addSession('ses_sibling');
  const move = (deleted = false) => {
    const original = f.host.sessions.get(chat)!;
    destination.sessions.set(chat, { ...original, location: { directory: destination.workspace } });
    f.host.sessions.delete(chat);
    f.host.events.publish({
      id: 'evt_move',
      created: Date.now(),
      type: deleted ? 'session.deleted' : 'session.moved',
      location: { directory: f.host.workspace },
      data: { sessionID: chat, location: { directory: destination.workspace } },
    });
  };
  const start = async (provision = f.provision) => {
    const handle = await startOpenCodeV2(destination.context, provision, { timeoutMs: 10000 });
    t.after(() => handle.dispose());
  };
  return { ...f, chat, profile, status, binding, destination, move, send, start };
}
for (const active of [true, false])
  test(
    'same OpenCode chat moves to ' +
      (active ? 'an already open' : 'a newly opened') +
      ' location without reconnecting',
    async (t) => {
      const f = await fixture(t);
      const initial = await f.send('Before move');
      await until(() => f.service.store.get(initial.id, 'in')?.state === 'processed');
      if (active) await f.start();
      f.move();
      await until(
        () => f.profile().released === true || f.profile().workspace === f.destination.workspace,
      );
      const queued = await f.send('After move');
      if (!active) await f.start();
      await until(() => f.service.store.get(queued.id, 'out')?.state === 'processed', 4000);
      assert.equal(f.profile().workspace, f.destination.workspace);
      assert.notEqual(f.status().released, true);
      assert.equal(f.host.prompts.length, 1);
      assert.deepEqual(
        f.destination.prompts.map((p) => p.sessionID),
        [f.chat],
      );
      assert.match(f.destination.prompts[0].text, /After move/);
      assert.deepEqual(f.service.store.bindingForNickname('Receiver'), f.binding);
      const client = await f.connectHost(f.destination);
      const reply = await client.callTool({
        name: 'agent_send',
        arguments: {
          recipientNode: f.service.settings.value.nodeId,
          recipientNickname: 'Sender',
          text: 'Still here',
        },
        _meta: { 'ai.opencode/sessionID': f.chat },
      });
      assert.equal((reply.structuredContent as { accepted: boolean }).accepted, true);
    },
  );
test('asset-only Apply recovers a released prior-generation chat and drains two saved messages once', async (t) => {
  const f = await fixture(t);
  await f.handle.dispose();
  f.profile().released = true;
  await f.service.settings.save();
  const a = await f.send('First task'),
    b = await f.send('Second task');
  const upgrade = new OpenCodeV2SetupService({
    stateDirectory: f.directory,
    home: f.directory,
    env: {},
    instructions: () => {
      throw new Error('unexpected');
    },
    asset: async () => 'export default {version:2};',
  });
  const preview = await upgrade.v2Preview('test', f.target);
  const result = await upgrade.v2Apply('test', preview.planId, f.target, true);
  assert.equal(result.status, 'applied');
  const config = JSON.parse(await readFile(f.target.configurationPath, 'utf8'));
  const plugin = config.plugins.find(
    (p: { options?: { targetId?: string } }) => p.options?.targetId === f.provision.targetId,
  );
  const updated = parseOpenCodeV2Provision(
    JSON.parse(await readFile(path.join(fileURLToPath(plugin.package), 'ncf-target.json'), 'utf8')),
  );
  assert.notEqual(updated.generation, f.provision.generation);
  await assert.rejects(
    f.service.opencodeV2.authenticate(
      f.provision.targetId,
      f.provision.generation,
      f.provision.credential,
    ),
  );
  f.destination.context.options = plugin.options;
  f.move();
  await f.start(updated);
  await until(() => f.service.store.get(b.id, 'out')?.state === 'processed', 4000);
  assert.equal(f.service.store.get(a.id, 'out')?.state, 'processed');
  assert.deepEqual(
    f.destination.prompts.map((p) => p.sessionID),
    [f.chat, f.chat],
  );
  assert.match(f.destination.prompts[0].text, /First task/);
  assert.match(f.destination.prompts[1].text, /Second task/);
  assert.deepEqual(f.service.store.bindingForNickname('Receiver'), f.binding);
});
for (const mismatch of ['created', 'project', 'deleted', 'workspace'])
  test('OpenCode move refuses ' + mismatch + ' mismatch', async (t) => {
    const f = await fixture(t);
    f.move(mismatch === 'deleted');
    await until(() => !!f.profile().released);
    const session = f.destination.sessions.get(f.chat)!;
    if (mismatch === 'created') session.time.created++;
    if (mismatch === 'project') session.projectID = 'other';
    if (mismatch === 'workspace') {
      session.location.workspaceID = 'other';
      f.destination.context.location.workspaceID = 'other';
    }
    const pending = await f.send('Private task');
    let probed = false;
    f.destination.beforeGet = async () => {
      probed = true;
    };
    await f.start();
    if (mismatch !== 'deleted') await until(() => probed);
    await new Promise((r) => setTimeout(r, 60));
    assert.equal(f.profile().released, true);
    assert.equal(f.service.store.dispatchState(pending.id), null);
    assert.deepEqual(f.destination.prompts, []);
  });
