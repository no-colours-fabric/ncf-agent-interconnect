import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, writeFileSync, rmSync, readFileSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import { once } from 'node:events';
import { syncBuiltinESMExports } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';
// macOS packaged-node probe. Only child processes in a disposable profile see the test guard.
if (process.platform !== 'darwin') throw new Error('Requires macOS');
const exe = '/Applications/NCF Agent Interconnect.app/Contents/MacOS/NCF Agent Interconnect';
if (process.execPath !== exe) {
  assert.equal(process.env.NCF_LAB, undefined, 'Unexpected package executable path');
  const dir = mkdtempSync(path.join(os.tmpdir(), 'ncf-hook-lab-'));
  try {
    const child = spawn(exe, [fileURLToPath(import.meta.url), ...process.argv.slice(2)], {
      cwd: dir,
      stdio: 'inherit',
      env: {
        ELECTRON_RUN_AS_NODE: '1',
        HOME: dir,
        CFFIXED_USER_HOME: dir,
        TMPDIR: dir,
        PATH: '/usr/bin:/bin:/usr/sbin:/sbin',
        NCF_LAB: dir,
      },
    });
    const [exit] = await once(child, 'close');
    assert.equal(exit, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  process.exit(0);
}
assert.equal(process.env.NCF_LAB, os.homedir());
assert.ok(process.env.NCF_LAB && process.env.NCF_LAB === process.env.TMPDIR);
const guardFile = path.join(process.env.NCF_LAB, 'guard.cjs');
writeFileSync(guardFile, '(' + watchReader.toString() + ')()', { flag: 'wx', mode: 0o600 });
function watchReader() {
  // Isolated Darwin prototype. A half-close at the peer is not evidence it cannot read.
  const fs = require('node:fs');
  if (!fs.fstatSync(1).isSocket()) throw Error('Expected socketpair');
  const fd = fs.openSync('/dev/fd/1', fs.constants.O_RDWR | fs.constants.O_NONBLOCK);
  const watcher = new (require('node:net').Socket)({
    fd,
    readable: true,
    writable: false,
    allowHalfOpen: true,
  });
  function check() {
    try {
      fs.writeSync(1, Buffer.alloc(0));
    } catch (e) {
      if (e.code === 'EPIPE') process.exit(0);
      else process.stderr.write('indeterminate\n');
    }
    setTimeout(check, 250).unref();
  }
  watcher.once('end', check);
  watcher.once('error', check);
  watcher.resume();
  watcher.unref();
}
os.networkInterfaces = () => ({
  lo0: [
    {
      address: '127.0.0.1',
      netmask: '255.0.0.0',
      family: 'IPv4',
      internal: true,
      cidr: '127.0.0.1/8',
      mac: '00:00:00:00:00:00',
    },
  ],
});
syncBuiltinESMExports();
const pkg = path.resolve(path.dirname(process.execPath), '../Resources/app.asar/build');
const version = JSON.parse(readFileSync(path.resolve(pkg, '../package.json'), 'utf8')).version;
assert.equal(version, '3.2.1-alpha-3-20261219T214752');
const { NodeService } = await import(pathToFileURL(pkg + '/core/service.js'));
const { SettingsFile } = await import(pathToFileURL(pkg + '/core/settings.js'));
const root = mkdtempSync(path.join(os.tmpdir(), 'probe-'));
const settings = new SettingsFile(root);
await settings.load();
settings.value.listenHost = '127.0.0.1';
settings.value.peerPort = settings.value.mcpPort = 0;
await settings.save();
const s = new NodeService(root),
  kids = new Set();
const until = async (fn, timeout = 5000) => {
  const deadline = Date.now() + timeout;
  while (!fn()) {
    if (Date.now() > deadline) throw Error('timeout ' + String(fn));
    await delay(12);
  }
};
await s.open();
try {
  assert.equal(new URL(s.snapshot().mcpUrl).hostname, '127.0.0.1');
  const chatId = randomUUID(),
    adapterId = randomUUID();
  await s.installAdapter({
    id: adapterId,
    sessionId: chatId,
    kind: 'cursor-hook',
    label: 'Cursor',
  });
  const receiver = s.connect({ client: 'Cursor', nickname: 'Receiver', chatId, adapterId });
  const sender = s.connect({ client: 'Fixture', nickname: 'Sender' });
  assert.equal(receiver.status, 'connected');
  assert.equal(sender.status, 'connected');
  const active = () => s.adapters.get(adapterId).hasActiveWait();
  const text = 'Проверка Д\n\nвторая строка Ω';
  const send = () =>
    s.send({
      connectionId: sender.binding.connectionId,
      recipientNode: s.settings.value.nodeId,
      recipientNickname: 'Receiver',
      text,
    });
  function hook(guard, event = 'stop', args = {}) {
    const p = spawn(
      process.execPath,
      [
        ...(guard ? ['--require', guardFile] : []),
        pkg + '/integrations/cursor-hook.js',
        '--node-file',
        root + '/Integrations/node.json',
        '--event',
        event,
      ],
      { stdio: ['pipe', 'pipe', 'pipe'] },
    );
    kids.add(p);
    let out = '',
      err = '';
    p.stdout.on('data', (v) => (out += v));
    p.stderr.on('data', (v) => (err += v));
    p.stdin.end(JSON.stringify({ conversation_id: chatId, status: 'completed', ...args }));
    const done = once(p, 'close').then(([exit]) => {
      kids.delete(p);
      return { exit, err: err.includes('EPIPE') ? 'EPIPE' : err.slice(0, 120), out };
    });
    return { p, done };
  }
  const ack = async (id, child, retry = false) => {
    await until(() => child.p.exitCode !== null);
    const r = await child.done;
    assert.equal(r.exit, 0, r.err);
    const prompt = JSON.parse(r.out).followup_message;
    assert.ok(prompt.includes(text));
    assert.equal(prompt.startsWith('[Automatic retry.'), retry);
    await hook(false, 'beforeSubmitPrompt', { conversation_id: randomUUID(), prompt }).done;
    assert.notEqual(s.store.get(id, 'in').state, 'processed');
    await hook(false, 'beforeSubmitPrompt', { prompt }).done;
    await until(
      () =>
        s.store.get(id, 'in').state === 'processed' && s.store.get(id, 'out').state === 'processed',
    );
    console.log('exact receipt both directions, wrong chat rejected, retry=' + retry);
  };
  if (process.argv[2] === '--signal') {
    const { signalTest } = await import('./grok-build-signal-20261220.mjs');
    await signalTest({ s, root, chatId, active, send, hook, ack, until, sender });
  } else {
    console.log('isolated node open');
    const old = hook(false);
    await until(active);
    old.p.stdout.destroy();
    await delay(450);
    console.log('stock wait after reader closed', active());
    assert.ok(active());
    const first = await send();
    await until(() => old.p.exitCode !== null);
    const r = await old.done;
    console.log('stock exit', r.exit, r.err, 'phase', s.store.dispatchState(first.id)?.state);
    await until(() => s.store.dispatchState(first.id)?.state === 'uncertain', 34000);
    console.log('stock uncertain');
    await ack(first.id, hook(false), true);
    const broken = hook(true);
    await until(active);
    const start = performance.now();
    broken.p.stdout.destroy();
    await until(() => !active());
    console.log('guard: wait cleared after', Math.round(performance.now() - start), 'ms');
    assert.equal((await broken.done).exit, 0);
    const next = await send();
    await delay(500);
    console.log(
      'guard: queued',
      s.store.get(next.id, 'in').state,
      'dispatch',
      s.store.dispatchState(next.id)?.state ?? 'none',
    );
    assert.equal(s.store.get(next.id, 'in').state, 'ready');
    assert.ok(!['dispatching', 'uncertain'].includes(s.store.dispatchState(next.id)?.state));
    await ack(next.id, hook(true));
    const live = hook(true);
    await until(active);
    await delay(450);
    assert.ok(active());
    const third = await send();
    await ack(third.id, live);
    assert.equal(s.store.history(s.store.keyForNickname('Receiver')).messages.length, 3);
    console.log('three records preserved');
    const half = hook(true);
    await until(active);
    half.p.stdout.end();
    await delay(450);
    assert.ok(active());
    const halfMsg = await send();
    await ack(halfMsg.id, half);
    console.log('half-close still received complete body');
    const half2 = hook(true);
    await until(active);
    half2.p.stdout.end();
    await delay(400);
    assert.ok(active());
    half2.p.stdout.destroy();
    await until(() => !active());
    assert.equal((await half2.done).exit, 0);
    console.log('full close after half-close detected');
    const post = hook(true);
    await until(active);
    const sent = await send();
    await until(() => post.p.exitCode !== null);
    const postResult = await post.done;
    assert.ok(JSON.parse(postResult.out).followup_message.includes(text));
    await s.contexts.handleCursorHook(
      { event: 'sessionEnd', conversationId: chatId },
      AbortSignal.timeout(5000),
    );
    await until(() => s.store.dispatchState(sent.id)?.state === 'uncertain');
    await ack(sent.id, hook(true), true);
    console.log('late loss retained marked retry');
  }
} finally {
  for (const child of kids) child.kill();
  await s.close();
}
