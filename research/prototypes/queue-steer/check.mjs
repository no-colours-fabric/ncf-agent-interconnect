import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { EventEmitter, once } from 'node:events';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { formatAgentMessagePresentation } from '../../../desktop/core/message-presentation.ts';
import { OwnerQueueSteer } from './owner.mjs';

const binary = process.argv[2];
assert.ok(binary && path.isAbsolute(binary), 'Pass an absolute bundled Codex CLI path');
const input = (text) => [{ type: 'text', text, text_elements: [] }];
const text = formatAgentMessagePresentation({
  fromNickname: 'Источник',
  text: '始𠀀\n'.repeat(16384),
  sentAt: '2026-01-01T00:00:00Z',
  deliveredAt: 1767225600000,
  locale: 'ru-RU',
  timeZone: 'UTC',
  files: [],
  replyRef: 'r1',
});
const launchdGui = process.argv.includes('--launchd-gui');
const activateOnConnect = launchdGui || process.argv.includes('--on-demand-gui');
const directOutbox = process.argv.includes('--direct-outbox');
const singleOwner = directOutbox || process.argv.includes('--single-owner');
if (singleOwner) assert.ok(!process.argv.includes('--short-lived-wake'));
const root = await realpath(
  await mkdtemp(path.join(activateOnConnect ? '/private/tmp' : tmpdir(), 'ncf-js-owner-')),
);
const profile = path.join(root, 'profile');
const home = path.join(root, 'home');
const workspace = path.join(root, 'workspace');
const gate = Promise.withResolvers();
const followingRequest = Promise.withResolvers();
const finishTurn = Promise.withResolvers();
let busyControl = 'Hold this independent control turn ' + randomUUID();
let releaseControl = Promise.withResolvers();
let controlSeen = Promise.withResolvers();
const detachedGate = {
  seen: Promise.withResolvers(),
  release: Promise.withResolvers(),
  body: null,
};
const clients = [];
let liveServers = 0;
let peakServers = 0;
const modelRequests = [];
const server = createServer(async (req, res) => {
  if (req.method !== 'POST' || req.url !== '/v1/responses') {
    res.writeHead(403).end();
    return;
  }
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  modelRequests.push(JSON.parse(Buffer.concat(chunks).toString()));
  const response = {
    id: 'resp_' + randomUUID(),
    model: 'gpt-5.1',
    object: 'response',
    output: [],
    created_at: 1767225600,
    status: 'in_progress',
  };
  res.writeHead(200, { 'Content-Type': 'text/event-stream' });
  let sequence = 0;
  const emit = (type, fields) =>
    res.write(
      'event: ' +
        type +
        '\ndata: ' +
        JSON.stringify({ type, sequence_number: sequence++, ...fields }) +
        '\n\n',
    );
  emit('response.created', { response });
  const firstRequest = modelRequests.length === 1;
  const receivesMessage = containsText(modelRequests.at(-1).input, text);
  const holdsControl = containsText(modelRequests.at(-1).input, busyControl);
  const holdsDetached =
    detachedGate.body !== null && containsText(modelRequests.at(-1).input, detachedGate.body);
  if (firstRequest || receivesMessage || holdsControl || holdsDetached) {
    const item = { type: 'reasoning', id: 'rs_' + randomUUID(), summary: [] };
    emit('response.output_item.added', { output_index: 0, item });
    const delta = () =>
      emit('response.reasoning_summary_text.delta', {
        item_id: item.id,
        output_index: 0,
        summary_index: 0,
        delta: '.',
      });
    delta();
    const timer = setInterval(delta, 250);
    if (receivesMessage) followingRequest.resolve();
    if (holdsControl) controlSeen.resolve();
    if (holdsDetached) detachedGate.seen.resolve();
    const release = holdsDetached
      ? detachedGate.release
      : holdsControl
        ? releaseControl
        : firstRequest
          ? gate
          : finishTurn;
    await Promise.race([release.promise, once(res, 'close')]);
    clearInterval(timer);
    if (res.destroyed) return;
    item.summary.push({ type: 'summary_text', text: 'Fixture.' });
    emit('response.output_item.done', { output_index: 0, item });
    response.output.push(item);
  }
  emit('response.completed', { response: { ...response, status: 'completed' } });
  res.end();
});
server.on('connect', (_, socket) => socket.destroy());

async function startClient(env) {
  if (singleOwner) assert.equal(liveServers, 0);
  const child = spawn(binary, ['app-server', '--stdio'], { cwd: workspace, env });
  peakServers = Math.max(peakServers, ++liveServers);
  const history = [];
  const changes = new EventEmitter();
  let stderr = '',
    id = 0,
    closed = false;
  const exit = once(child, 'close').then(() => {
    liveServers--;
    closed = true;
    changes.emit('message');
  });
  child.stderr.on('data', (chunk) => {
    stderr = (stderr + chunk).slice(-2000);
  });
  createInterface({ input: child.stdout }).on('line', (line) => {
    const event = JSON.parse(line);
    history.push(event);
    changes.emit('message', event);
  });
  async function wait(predicate, after = 0) {
    const signal = AbortSignal.timeout(30000);
    while (!closed) {
      const result = history.slice(after).find(predicate);
      if (result) return result;
      await once(changes, 'message', { signal });
    }
    throw new Error('Fixture CLI exited: ' + stderr);
  }
  async function request(method, params) {
    const requestId = ++id;
    child.stdin.write(JSON.stringify({ id: requestId, method, params }) + '\n');
    const result = await wait((e) => e.id === requestId);
    if (result.error) throw new Error(method + ': ' + result.error.message);
    return result.result;
  }
  async function close() {
    if (closed) return;
    child.stdin.end();
    const kill = setTimeout(() => child.kill(), 2000);
    try {
      await exit;
    } finally {
      clearTimeout(kill);
    }
  }
  clients.push({ close });
  await request('initialize', {
    clientInfo: { name: 'ncf_isolated_js_owner', version: '1' },
    capabilities: { experimentalApi: true },
  });
  child.stdin.write(JSON.stringify({ method: 'initialized', params: {} }) + '\n');
  return { request, wait, changes, history, close };
}

const matches = (item, id, body) =>
  item?.type === 'userMessage' &&
  item.clientId === id &&
  item.content.length === 1 &&
  item.content[0].type === 'text' &&
  item.content[0].text === body;
const containsText = (value, body) =>
  value === body ||
  (value && typeof value === 'object' && Object.values(value).some((v) => containsText(v, body)));
const list = async (rpc, threadId, method) => (await rpc.request(method, { threadId })).data;
const enqueue = (client, threadId, clientUserMessageId, body) =>
  client.request('thread/queue/add', { threadId, clientUserMessageId, input: input(body) });
const completed = (id) => (e) => e.method === 'turn/completed' && e.params.turn.id === id;

try {
  await Promise.all([home, profile, workspace].map((dir) => mkdir(dir)));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const url = 'http://127.0.0.1:' + server.address().port;
  const env = {
    HOME: home,
    CODEX_HOME: profile,
    USERPROFILE: home,
    APPDATA: home,
    LOCALAPPDATA: home,
    XDG_CONFIG_HOME: home,
    XDG_DATA_HOME: home,
    XDG_CACHE_HOME: home,
    TMPDIR: root,
    TMP: root,
    TEMP: root,
    PATH: process.env.PATH,
    LANG: 'en_US.UTF-8',
    FIXTURE_KEY: 'fixture-only',
    NO_PROXY: '127.0.0.1,localhost',
    no_proxy: '127.0.0.1,localhost',
  };
  if (process.env.SystemRoot) env.SystemRoot = process.env.SystemRoot;
  for (const key of ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY'])
    env[key] = env[key.toLowerCase()] = url;
  await writeFile(
    path.join(profile, 'config.toml'),
    [
      'model = "gpt-5.1"',
      'model_provider = "fixture"',
      'approval_policy = "never"',
      'sandbox_mode = "read-only"',
      '[model_providers.fixture]',
      'name = "Fixture"',
      'base_url = "' + url + '/v1"',
      'env_key = "FIXTURE_KEY"',
      'wire_api = "responses"',
      'supports_websockets = false',
      'request_max_retries = 0',
      'stream_max_retries = 0',
      '[analytics]',
      'enabled = false',
      '[feedback]',
      'enabled = false',
      ...(singleOwner ? ['[features]', 'wake_on_agent_messages = true'] : []),
    ].join('\n'),
  );
  const owner = await startClient(env);
  const sender = singleOwner ? owner : await startClient(env);
  if (singleOwner) {
    const config = await owner.request('config/read', { includeLayers: false, cwd: workspace });
    assert.equal(config.config.features.wake_on_agent_messages, true);
  }
  const target = (await owner.request('thread/start', { cwd: workspace })).thread.id;
  const other = (await owner.request('thread/start', { cwd: workspace })).thread.id;
  const turn = (await owner.request('turn/start', { threadId: target, input: input('Reason.') }))
    .turn.id;
  await owner.wait(
    (e) => e.method === 'item/reasoning/summaryTextDelta' && e.params.turnId === turn,
  );
  const controlTurn = (
    await owner.request('turn/start', {
      threadId: other,
      input: input('Independent control chat.'),
    })
  ).turn.id;
  await owner.wait(completed(controlTurn));
  const id = randomUUID(),
    ordinary = randomUUID();
  let steers = 0;
  const handler = new OwnerQueueSteer((method, params) => {
    if (method === 'turn/steer') steers++;
    return owner.request(method, params);
  });
  handler.expect({ threadId: target, turnId: turn, clientUserMessageId: id, input: input(text) });
  const dispatched = Promise.withResolvers();
  // Enter the handler exclusively from a real owner notification. Replay the notification
  // concurrently as a control. There is no synthetic wake-up if the owner emits nothing.
  owner.changes.on('message', (e) => {
    if (e?.method !== 'thread/queue/changed' || e.params.threadId !== target) return;
    Promise.all([handler.queueChanged(target), handler.queueChanged(target)])
      .then(async () => {
        const rows = await list(owner, target, 'thread/queue/list');
        if (steers && !rows.some((r) => r.clientUserMessageId === id)) dispatched.resolve();
      })
      .catch(dispatched.reject);
  });
  const controlRow = await enqueue(sender, target, ordinary, text);
  if (singleOwner) {
    // The trusted offer has another ID. This row exercises the unmodified queue API.
    await assert.rejects(
      owner.request('thread/queue/start', {
        threadId: target,
        queuedSubmissionId: controlRow.queuedSubmission.id,
      }),
      /thread already has an active or pending turn/,
    );
    assert.equal(
      (await list(owner, target, 'thread/items/list')).some((r) => matches(r.item, ordinary, text)),
      false,
    );
  }
  await enqueue(sender, target, id, text);
  await Promise.race([
    dispatched.promise,
    new Promise((_, reject) => {
      setTimeout(() => reject(new Error('No owner event completed dispatch')), 35000).unref();
    }),
  ]);
  assert.equal(steers, 1);
  const outstanding = await list(owner, target, 'thread/queue/list');
  assert.deepEqual(
    outstanding.map((r) => r.clientUserMessageId),
    [ordinary],
  );
  assert.equal(owner.history.some(completed(turn)), false);
  // Remove the human control before releasing the gate, so normal idle draining cannot admit it.
  assert.equal(
    (
      await sender.request('thread/queue/delete', {
        threadId: target,
        queuedSubmissionId: outstanding[0].id,
      })
    ).deleted,
    true,
  );
  const admitted = (e) =>
    e.method === 'item/completed' &&
    e.params.threadId === target &&
    e.params.turnId === turn &&
    matches(e.params.item, id, text);
  if (!owner.history.some(admitted)) {
    await owner.wait(
      (e) =>
        admitted(e) || (e.method === 'item/reasoning/summaryTextDelta' && e.params.turnId === turn),
      owner.history.length,
    );
  }
  const beforeRelease = owner.history.some(admitted);
  gate.resolve();
  await owner.wait(admitted);
  await Promise.race([
    followingRequest.promise,
    new Promise((_, reject) => {
      setTimeout(
        () => reject(new Error('No model request contained the full envelope')),
        30000,
      ).unref();
    }),
  ]);
  assert.equal(owner.history.some(completed(turn)), false);
  const beforeTurnEnd = (await list(owner, target, 'thread/items/list')).filter(
    (r) => r.turnId === turn && matches(r.item, id, text),
  );
  assert.equal(beforeTurnEnd.length, 1);
  finishTurn.resolve();
  await owner.wait(completed(turn));
  assert.ok(owner.history.findIndex(admitted) < owner.history.findIndex(completed(turn)));
  const saved = (await list(owner, target, 'thread/items/list')).filter((r) =>
    matches(r.item, id, text),
  );
  assert.equal(saved.length, 1);
  assert.equal(saved[0].turnId, turn);
  assert.equal(
    (await list(owner, other, 'thread/items/list')).some((r) => matches(r.item, id, text)),
    false,
  );
  assert.ok(modelRequests.some((request) => containsText(request.input, text)));
  console.log(
    JSON.stringify({
      nativeQueueEvent: true,
      steerCalls: steers,
      fullMessage: true,
      originalTurn: true,
      savedCopies: saved.length,
      otherChatCopies: 0,
      humanQueuePreserved: true,
      modelSawFullMessage: true,
      completedItemBeforeGateRelease: beforeRelease,
      savedWhileOriginalTurnStillActive: beforeTurnEnd.length,
    }),
  );

  const secondTarget = (await owner.request('thread/start', { cwd: workspace })).thread.id;
  const seed = await owner.request('turn/start', {
    threadId: secondTarget,
    input: input('Persist this second cold chat.'),
  });
  await owner.wait(completed(seed.turn.id));
  await owner.close();

  function coldOffer(threadId) {
    const id = randomUUID();
    const body = formatAgentMessagePresentation({
      fromNickname: 'Источник',
      text: 'Проверка пробуждения\n' + id,
      sentAt: '2026-01-01T00:00:00Z',
      deliveredAt: 1767225600000,
      locale: 'ru-RU',
      timeZone: 'UTC',
      files: [],
      replyRef: 'r1',
    });
    return { threadId, id, body };
  }
  const backlog = coldOffer(target);
  // Seed a durable native backlog with one owner, then shut it down before the restart.
  const stager = singleOwner ? await startClient(env) : sender;
  await enqueue(stager, backlog.threadId, backlog.id, backlog.body);
  if (singleOwner) await stager.close();
  const reopened = await startClient(env);
  await reopened.request('thread/resume', { threadId: other });
  const control = await reopened.request('turn/start', {
    threadId: other,
    input: input(busyControl),
  });
  await reopened.wait(
    (e) => e.method === 'item/reasoning/summaryTextDelta' && e.params.turnId === control.turn.id,
  );
  async function checkColdWake(offer, trigger) {
    const { threadId, id, body } = offer;
    const before = await reopened.request('thread/read', { threadId, includeTurns: false });
    assert.equal(before.thread.id, threadId);
    assert.equal(before.thread.status.type, 'notLoaded');
    const rows = await list(reopened, threadId, 'thread/queue/list');
    assert.equal(rows.length, 1);
    assert.equal(rows[0].clientUserMessageId, id);
    assert.deepEqual(rows[0].input, input(body));
    if (singleOwner) {
      await assert.rejects(
        reopened.request('thread/queue/start', { threadId, queuedSubmissionId: rows[0].id }),
        /resume the thread before starting a queued message/,
      );
      const after = await reopened.request('thread/read', { threadId, includeTurns: false });
      assert.equal(after.thread.status.type, 'notLoaded');
      console.log(
        JSON.stringify({
          stockQueue: trigger,
          wakeOnAgentMessages: true,
          loadedAfterQueueStart: false,
          queueNotificationsBeforeResume: reopened.history.filter(
            (e) => e.method === 'thread/queue/changed' && e.params.threadId === threadId,
          ).length,
        }),
      );
    }
    const offset = reopened.history.length;
    await reopened.request('thread/resume', { threadId });
    const admitted = await reopened.wait(
      (e) =>
        e.method === 'item/completed' &&
        e.params.threadId === threadId &&
        matches(e.params.item, id, body),
      offset,
    );
    const turnId = admitted.params.turnId;
    await reopened.wait(completed(turnId), offset);
    const starts = reopened.history
      .slice(offset)
      .filter((e) => e.method === 'turn/started' && e.params.threadId === threadId);
    assert.deepEqual(
      starts.map((e) => e.params.turn.id),
      [turnId],
    );
    const history = await list(reopened, threadId, 'thread/items/list');
    assert.deepEqual(
      history.filter((r) => matches(r.item, id, body)).map((r) => r.turnId),
      [turnId],
    );
    assert.equal((await list(reopened, threadId, 'thread/queue/list')).length, 0);
    assert.ok(modelRequests.some((request) => containsText(request.input, body)));
    assert.equal(reopened.history.some(completed(control.turn.id)), false);
    assert.equal(
      (await list(reopened, other, 'thread/items/list')).some((r) => matches(r.item, id, body)),
      false,
    );
    console.log(
      JSON.stringify({
        cold: trigger,
        startedTurns: 1,
        savedCopies: 1,
        queueEmpty: true,
        modelSawFullMessage: true,
        independentTurnStillActive: true,
      }),
    );
  }
  // The first address models a pending NCF dispatch recovered on startup. The second
  // arrives on the running owner. Neither action depends on the sleeping agent.
  await checkColdWake(backlog, 'startup with pending dispatch');
  const incoming = coldOffer(secondTarget);
  const receipt = await enqueue(reopened, incoming.threadId, incoming.id, incoming.body);
  assert.equal(receipt.queuedSubmission.clientUserMessageId, incoming.id);
  await checkColdWake(incoming, 'fresh enqueue acknowledgement');
  releaseControl.resolve();
  await reopened.wait(completed(control.turn.id));
  if (singleOwner) {
    assert.equal(peakServers, 1);
    console.log(
      JSON.stringify({ peakAppServers: peakServers, ownerTransport: 'stdio', gui: false }),
    );
  }
  if (directOutbox) {
    const { checkDirectOutbox } = await import('./check-direct-outbox.mjs');
    busyControl = 'Hold the direct delivery control ' + randomUUID();
    releaseControl = Promise.withResolvers();
    await checkDirectOutbox({
      target,
      other,
      workspace,
      profile,
      busyControl,
      releaseControl,
      input,
      list,
      matches,
      completed,
      modelSaw: (body) => modelRequests.some((request) => containsText(request.input, body)),
      restart: async () => {
        await reopened.close();
        return startClient(env);
      },
    });
    assert.equal(peakServers, 1);
  }
  if (process.argv.includes('--short-lived-wake')) {
    await reopened.close();
    const { checkDisconnectedWake } = await import('./check-disconnected-wake.mjs');
    const adapterModule = process.argv
      .find((arg) => arg.startsWith('--adapter='))
      ?.slice('--adapter='.length);
    const expectQueued = process.argv.includes('--expect-queued');
    for (const restore of adapterModule && !expectQueued ? [false, true] : [false]) {
      const offer = coldOffer(target);
      busyControl = 'Independent reasoning control ' + randomUUID();
      releaseControl = Promise.withResolvers();
      controlSeen = Promise.withResolvers();
      Object.assign(detachedGate, {
        body: offer.body,
        seen: Promise.withResolvers(),
        release: Promise.withResolvers(),
      });
      await checkDisconnectedWake({
        binary,
        env,
        profile,
        target,
        control: other,
        busyControl,
        releaseControl,
        controlSeen,
        offer,
        gate: detachedGate,
        matches,
        adapterModule,
        restore,
        expectQueued,
        withGui: process.argv.includes('--gui'),
        activateOnConnect,
        launchdGui,
      });
    }
  }
} finally {
  detachedGate.release.resolve();
  releaseControl.resolve();
  gate.resolve();
  finishTurn.resolve();
  await Promise.allSettled(clients.map((c) => c.close()));
  server.closeAllConnections();
  server.close();
  await rm(root, { recursive: true, force: true });
}
