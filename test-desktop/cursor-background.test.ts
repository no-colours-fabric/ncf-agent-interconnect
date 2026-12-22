import { spawnSync } from 'node:child_process';
import {
  cursorTarget,
  CursorBackground,
  cursorWatchCommand,
} from '../desktop/core/cursor-background.js';
import { watchCursorInbox } from '../desktop/integrations/cursor-hook.js';
import { setTimeout as pause } from 'node:timers/promises';
import assert from 'node:assert/strict';
import test from 'node:test';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { contentHash } from '../desktop/core/delivery-attempt.js';
import { NodeService } from '../desktop/core/service.js';
import { SettingsFile } from '../desktop/core/settings.js';
import { cursorRetryExhausted, cursorRetryPending } from '../desktop/shared/contracts.js';
import { until } from './aionui-fixture.js';

const target = '0123456789abcdef'.repeat(4);

for (const platform of ['darwin', 'linux', 'win32'] as const) {
  test('Cursor wake command for ' + platform + ' targets the same packaged hook', () => {
    const win = platform === 'win32';
    const home = win ? 'C:\\Users\\Example' : '/home/example';
    const join = (win ? path.win32 : path.posix).join;
    const executable = join(home, "NCF's app", win ? 'NCF.exe' : 'NCF');
    const hook = join(home, 'app.asar', 'cursor-hook.js');
    const nodeFile = join(home, 'Тест & $name', 'node.json');
    const options = { platform, executable, hook, nodeFile };
    const command = cursorWatchCommand(options, home, target);
    assert.ok(!command.includes(home));
    assert.ok(command.includes('cursor-hook.js'));
    assert.ok(command.includes('Тест & $name'));
    assert.ok(command.includes('--event watch --target ' + target));
    assert.equal(command.includes('$env:ELECTRON_RUN_AS_NODE'), win);
    assert.equal(command.startsWith('ELECTRON_RUN_AS_NODE=1 '), !win);
    if (win) {
      assert.ok(command.includes("NCF''s app"));
      assert.match(command, /finally .*\$env:ELECTRON_RUN_AS_NODE = \$previous/);
    }
    assert.throws(() => cursorWatchCommand(options, home, target + '; invalid'));
  });
}

test('native Shell delivers the exact Cursor watch arguments and restores its environment', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'ncf shell-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const hook = path.join(root, "O'Brien’s $agent & (test).cjs");
  const nodeFile = path.join(root, "Данные O'Brien & $agent", 'node.json');
  await writeFile(
    hook,
    'console.log(JSON.stringify([process.env.ELECTRON_RUN_AS_NODE, ...process.argv.slice(2)]))',
  );
  const command = cursorWatchCommand(
    {
      platform: process.platform,
      executable: process.execPath,
      hook,
      nodeFile,
    },
    os.homedir(),
    target,
  );
  const win = process.platform === 'win32';
  const check = win ? '; Write-Output $env:ELECTRON_RUN_AS_NODE' : '; echo "$ELECTRON_RUN_AS_NODE"';
  const result = spawnSync(
    win ? 'powershell.exe' : '/bin/sh',
    win
      ? [
          '-NoProfile',
          '-NonInteractive',
          '-Command',
          '[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false); ' + command + check,
        ]
      : ['-c', command + check],
    {
      cwd: root,
      env: { ...process.env, ELECTRON_RUN_AS_NODE: 'previous' },
      encoding: 'utf8',
      windowsHide: true,
      timeout: 10000,
    },
  );
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  const [line, previous] = result.stdout.trim().split(/\r?\n/);
  assert.deepEqual(JSON.parse(line!), [
    '1',
    '--node-file',
    nodeFile,
    '--event',
    'watch',
    '--target',
    target,
  ]);
  assert.equal(previous, 'previous');
});

const text = 'One task ё / Ω\nSecond line';
async function fixture(t: test.TestContext) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'cursor-watch-'));
  const settings = new SettingsFile(root);
  await settings.load();
  settings.value.peerPort = settings.value.mcpPort = 0;
  await settings.save();
  const service = new NodeService(root);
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
  const binding = receiver.binding;
  const request = { event: 'watch' as const, target: cursorTarget(binding), after: 0 };
  const watch = new CursorBackground(service, 65);
  t.after(() => watch.close());
  return { service, binding, request, watch, stop, ack, send, hook, root, sender: sender.binding };
}

test('Cursor background wake only signals the current chat, without reading, retrying or creating receipts', async (t) => {
  const { service, watch, request, binding, send, stop, ack, sender } = await fixture(t);
  const signal = AbortSignal.timeout(5000);
  const waiting = watch.wait(request, signal);
  assert.equal(watch.active(binding), true);
  assert.deepEqual(await watch.wait(request, signal), { status: 'duplicate' });
  assert.deepEqual(
    await watch.wait(
      { ...request, target: cursorTarget({ ...binding, chatId: randomUUID() }) },
      signal,
    ),
    { status: 'closed' },
  );
  service.connect({ client: 'Fixture', nickname: 'Sibling' });
  const other = await service.send({
    connectionId: sender.connectionId,
    recipientNode: service.settings.value.nodeId,
    recipientNickname: 'Sibling',
    text: 'sibling',
  });
  await pause(120);
  assert.ok(watch.active(binding));
  const one = await send();
  const result = await waiting;
  if (result.status !== 'signal') assert.fail();
  assert.deepEqual(Object.keys(result).sort(), ['after', 'status']);
  assert.equal(service.store.dispatchState(one.id), null);
  assert.equal(service.store.get(one.id, 'in')?.state, 'ready');
  const next = watch.wait({ ...request, after: result.after }, signal);
  await pause(110);
  assert.ok(watch.active(binding));
  const output = await stop();
  assert.ok(output.includes(text));
  await ack(output);
  await until(() => service.store.get(one.id, 'in')?.state === 'processed');
  assert.equal(service.store.get(other.id, 'in')?.state, 'ready');
  const normal = stop();
  const two = await send('native route');
  const body = await normal;
  assert.ok(body.includes('native route'));
  await ack(body);
  await until(() => service.store.get(two.id, 'in')?.state === 'processed');
  await pause(110);
  assert.ok(watch.active(binding));
  service.disconnect(binding.connectionId);
  assert.deepEqual(await next, { status: 'closed' });
  assert.deepEqual(await watch.wait(request, signal), { status: 'closed' });
});

test('Cursor pending signal is cancelled on transfer and on observer abort', async (t) => {
  const { service, watch, request, send, binding } = await fixture(t);
  const ac = new AbortController();
  const waiting = watch.wait(request, ac.signal);
  ac.abort();
  assert.deepEqual(await waiting, { status: 'closed' });
  const later = watch.wait(request, AbortSignal.timeout(3500));
  await send();
  const input = { client: 'Fixture', nickname: 'Receiver', chatId: randomUUID() };
  const offer = service.connect(input);
  if (offer.status !== 'nickname_in_use') assert.fail();
  const moved = service.connect({
    ...input,
    connectionId: offer.connectionId,
    confirmTransfer: true,
    transferId: offer.choices[0].transferId,
  });
  assert.equal(moved.status, 'connected');
  assert.deepEqual(await later, { status: 'closed' });
  assert.equal(watch.active(binding), false);
});

test(
  'Cursor installed hook watch keeps a single authenticated wait, reconnects after node restart and exits on disconnect',
  { timeout: 25000 },
  async (t) => {
    const { service, root, binding, send } = await fixture(t);
    const lines: string[] = [];
    const nodeFile = path.join(root, 'Integrations', 'node.json');
    const observing = watchCursorInbox(nodeFile, cursorTarget(binding), (line) => lines.push(line));
    await until(() => service.contexts.background.active(binding));
    await watchCursorInbox(nodeFile, cursorTarget(binding), () => assert.fail());
    const msg = await send();
    await until(() => lines.length > 0, 12000);
    assert.deepEqual(lines, ['NCF_INBOX_PENDING\n']);
    assert.equal(service.store.get(msg.id, 'in')?.state, 'ready');
    await until(() => service.contexts.background.active(binding));
    await service.close();
    const reopened = new NodeService(root);
    try {
      await reopened.open();
      await until(() => reopened.contexts.background.active(binding));
      reopened.disconnect(binding.connectionId);
      await observing;
      assert.equal(lines.length, 1);
    } finally {
      await reopened.close();
    }
  },
);
