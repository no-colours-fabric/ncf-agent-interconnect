import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, realpath, stat } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createInterface } from 'node:readline';
import { contentHash } from '../../../desktop/core/delivery-attempt.ts';
import { setTimeout as delay } from 'node:timers/promises';
import WebSocket from 'ws';

async function until(read, accepts) {
  const deadline = AbortSignal.timeout(20000);
  for (;;) {
    deadline.throwIfAborted();
    const result = await read();
    if (accepts(result)) return result;
    await delay(50, undefined, { signal: deadline });
  }
}

async function connect(endpoint) {
  const socket = new WebSocket('ws+unix://localhost' + endpoint + ':/rpc', {
    handshakeTimeout: 3000,
  });
  await once(socket, 'open');
  let nextId = 0;
  const pending = new Map();
  socket.on('message', (data) => {
    const reply = JSON.parse(data.toString());
    const request = pending.get(reply.id);
    if (!request) return;
    pending.delete(reply.id);
    reply.error ? request.reject(new Error(reply.error.message)) : request.resolve(reply.result);
  });
  socket.on('close', () => {
    for (const request of pending.values()) request.reject(new Error('Owner connection closed'));
    pending.clear();
  });
  function call(method, params) {
    const id = ++nextId;
    const request = Promise.withResolvers();
    pending.set(id, request);
    socket.send(JSON.stringify({ id, method, params }));
    return request.promise;
  }
  await call('initialize', {
    clientInfo: { name: 'ncf_private_wake_fixture', version: '1' },
    capabilities: { experimentalApi: true },
  });
  socket.send(JSON.stringify({ method: 'initialized', params: {} }));
  return {
    call,
    async close() {
      if (socket.readyState === WebSocket.CLOSED) return;
      const closed = once(socket, 'close');
      socket.close();
      await closed;
    },
  };
}

// Run on an isolated profile seeded by check.mjs. The independent reader never
// subscribes to or resumes the recipient. Only the short-lived client wakes it.
export async function checkDisconnectedWake({
  binary,
  env,
  profile,
  target,
  control,
  busyControl,
  releaseControl,
  controlSeen,
  offer,
  gate,
  matches,
  adapterModule,
  restore = false,
  expectQueued = false,
  withGui = false,
  activateOnConnect = false,
  launchdGui = false,
}) {
  const directory = path.join(profile, 'app-server-control');
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const endpoint = path.join(directory, 'app-server-control.sock');
  const activator = fileURLToPath(new URL('./check-delayed-owner-macos.py', import.meta.url));
  const server = activateOnConnect
    ? spawn(
        '/usr/bin/env',
        [
          'python3',
          activator,
          launchdGui ? '--launchd' : '--activate-on-connect',
          '--prepared-profile',
        ],
        {
          env,
          cwd: profile,
          stdio: ['pipe', 'pipe', 'inherit'],
        },
      )
    : spawn(binary, ['app-server', '--listen', 'unix://' + endpoint], {
        env,
        cwd: profile,
        stdio: 'ignore',
      });
  const exited = once(server, 'close');
  let reader, waker, adapter;
  let gui, guiExited;
  let receipts = 0,
    navigations = 0;
  try {
    if (activateOnConnect) {
      const lines = createInterface({ input: server.stdout });
      try {
        const result = await Promise.race([
          once(lines, 'line', { signal: AbortSignal.timeout(55000) }),
          exited.then(() => {
            throw new Error('On-demand owner fixture exited before GUI initialization');
          }),
        ]);
        assert.equal(result[0], 'connected');
      } finally {
        lines.close();
      }
    }
    await until(
      () =>
        stat(endpoint).then(
          (s) => s.isSocket(),
          () => false,
        ),
      Boolean,
    );
    const socketPath = await realpath(endpoint);
    if (withGui) {
      const helper = fileURLToPath(new URL('./isolated-gui-witness.py', import.meta.url));
      gui = spawn('/usr/bin/python3', [helper], {
        env,
        cwd: profile,
        stdio: ['pipe', 'pipe', 'inherit'],
      });
      guiExited = once(gui, 'close');
      const lines = createInterface({ input: gui.stdout });
      try {
        const ready = await Promise.race([
          once(lines, 'line', { signal: AbortSignal.timeout(45000) }),
          guiExited.then(() => {
            throw new Error('Isolated GUI witness exited before connecting');
          }),
        ]);
        assert.equal(ready[0], 'connected');
      } finally {
        lines.close();
      }
    }
    reader = await connect(socketPath);
    const read = () => reader.call('thread/read', { threadId: target, includeTurns: false });
    assert.equal((await read()).thread.status.type, 'notLoaded');
    await reader.call('thread/resume', { threadId: control });
    const controlTurn = (
      await reader.call('turn/start', {
        threadId: control,
        input: [{ type: 'text', text: busyControl, text_elements: [] }],
      })
    ).turn;
    const checkControl = async () => {
      const { data } = await reader.call('thread/turns/list', {
        threadId: control,
        limit: 1,
        sortDirection: 'desc',
      });
      assert.equal(data[0].id, controlTurn.id);
      assert.equal(data[0].status, 'inProgress');
    };
    await Promise.race([
      controlSeen.promise,
      delay(12000, null, { ref: false }).then(() => {
        throw new Error('The independent control did not reach the fixture model');
      }),
    ]);
    await checkControl();
    const before = await reader.call('thread/turns/list', { threadId: target, limit: 1 });
    const input = [{ type: 'text', text: offer.body, text_elements: [] }];
    if (adapterModule) {
      const { CodexQueueAdapter, codexQueueLocator } = await import(
        pathToFileURL(adapterModule).href
      );
      const adapterProfile = {
        id: randomUUID(),
        kind: 'codex-desktop',
        label: 'Fixture',
        threadId: target,
        socket: codexQueueLocator(profile),
        codexQueue: true,
      };
      const binding = {
        adapterId: adapterProfile.id,
        chatId: target,
        connectionId: randomUUID(),
        generation: 1,
        client: 'Codex',
      };
      const attempt = { id: offer.id, ids: [randomUUID()], meta: { owner: binding } };
      const create = () =>
        new CodexQueueAdapter(
          adapterProfile,
          () => {},
          async () => {
            throw new Error('This native fixture requires the shared owner');
          },
          undefined,
          undefined,
          async () => {
            navigations++;
          },
        );
      adapter = create();
      await adapter.start();
      assert.equal(adapter.status().state, 'ready');
      const sent = await adapter.deliver({
        nickname: 'Recipient',
        binding,
        deliveryAttempt: attempt,
        messageId: attempt.ids[0],
        presentMessage: () => ({ text: offer.body, deliveredAt: 0 }),
        beforeRelease: (body, host) => {
          attempt.meta.host = host;
          attempt.meta.payloadHash = contentHash(body);
        },
      });
      assert.equal(sent.state, 'queued');
      if (restore) {
        await adapter.stop();
        assert.equal((await read()).thread.status.type, 'notLoaded');
        adapter = create();
        await adapter.start();
      }
      adapter.observeDelivery(
        attempt,
        () => true,
        () => receipts++,
      );
      if (expectQueued) {
        await until(
          async () => navigations,
          (count) => count > 0,
        );
        assert.equal((await read()).thread.status.type, 'notLoaded');
        const queue = await reader.call('thread/queue/list', { threadId: target });
        const rows = queue.data.filter((r) => r.clientUserMessageId === offer.id);
        assert.equal(rows.length, 1);
        assert.deepEqual(rows[0].input, input);
        assert.equal(receipts, 0);
        console.log(
          JSON.stringify({
            mode: 'baseline',
            requestedNavigation: true,
            stillQueued: true,
            receipts,
          }),
        );
        return;
      }
    } else {
      const queued = await reader.call('thread/queue/add', {
        threadId: target,
        clientUserMessageId: offer.id,
        input,
      });
      assert.deepEqual(queued.queuedSubmission.input, input);
      assert.equal(queued.queuedSubmission.clientUserMessageId, offer.id);
      waker = await connect(socketPath);
      const resumed = await waker.call('thread/resume', { threadId: target });
      assert.equal(resumed.thread.id, target);
      await waker.close();
      waker = undefined;
    }
    await Promise.race([
      gate.seen.promise,
      delay(12000, null, { ref: false }).then(() => {
        throw new Error('Model did not see the queued body after short-lived resume');
      }),
    ]);
    const latest = () =>
      reader.call('thread/turns/list', { threadId: target, limit: 1, sortDirection: 'desc' });
    const active = (await until(latest, (v) => v.data[0]?.status === 'inProgress')).data[0];
    assert.notEqual(active.id, before.data[0]?.id);
    gate.release.resolve();
    await until(latest, (v) => v.data[0]?.id === active.id && v.data[0]?.status === 'completed');
    const items = await reader.call('thread/items/list', { threadId: target });
    assert.deepEqual(
      items.data.filter((r) => matches(r.item, offer.id, offer.body)).map((r) => r.turnId),
      [active.id],
    );
    const queue = await reader.call('thread/queue/list', { threadId: target });
    assert.ok(!queue.data.some((r) => r.clientUserMessageId === offer.id));
    const other = await reader.call('thread/items/list', { threadId: control });
    assert.ok(!other.data.some((r) => matches(r.item, offer.id, offer.body)));
    await checkControl();
    if (adapterModule) {
      assert.equal(navigations, 0);
      await until(
        async () => receipts,
        (count) => count === 1,
      );
    }
    console.log(
      JSON.stringify({
        mode: adapterModule
          ? restore
            ? 'restored NCF adapter'
            : 'fresh NCF adapter'
          : 'direct RPC',
        turnCompletedAfterDisconnect: true,
        independentTurnStillActive: true,
        signedGuiAttached: withGui || activateOnConnect,
        serverStartedByGuiConnection: activateOnConnect,
        osActivatedListener: launchdGui,
        copies: 1,
        receipts,
      }),
    );
  } finally {
    releaseControl.resolve();
    gate.release.resolve();
    try {
      await adapter?.stop();
      await waker?.close();
      await reader?.close();
    } finally {
      try {
        if (gui) {
          gui.stdin.end();
          const [code] = await guiExited;
          assert.equal(code, 0);
        }
      } finally {
        if (activateOnConnect) server.stdin.end();
        else server.kill();
        const [code] = await exited;
        if (activateOnConnect) assert.equal(code, 0);
      }
    }
  }
}
