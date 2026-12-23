// Process-level test for a disposable, local-only node. Never connect to the working profile.
import { strict as assert } from 'node:assert';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { LoggingMessageNotificationSchema } from '@modelcontextprotocol/sdk/types.js';
import { Observer } from './grok-build-output-watch-20261220.mjs';

const self = fileURLToPath(import.meta.url);
if (process.argv[1] === self) {
  assert.ok(process.send && process.env.NCF_LAB && process.env.HOME === process.env.NCF_LAB);
  const [{ url, token }] = await once(process, 'message');
  const address = new URL(url);
  assert.equal(address.origin, 'http://127.0.0.1:' + address.port);
  assert.equal(address.pathname, '/mcp');
  const client = new Client(
    { name: 'isolated-event-receiver', version: '1' },
    { capabilities: {} },
  );
  let pending = false;
  client.setNotificationHandler(LoggingMessageNotificationSchema, ({ params }) => {
    const event = params.data;
    if (event?.type === 'message_ready') process.send({ ready: event.messageId });
  });
  await client.connect(
    new StreamableHTTPClientTransport(address, {
      requestInit: { headers: { authorization: 'Bearer ' + token } },
    }),
  );
  process.on('message', async (data) => {
    if (data === 'wake' && !pending) {
      pending = true;
      process.stdout.write('NCF_READY 1\n');
    }
    if (data === 'reset') pending = false;
    if (data === 'end') {
      await client.close();
      process.disconnect();
    }
  });
  process.send('listening');
}

export async function signalTest({ s, root, chatId, active, send, hook, ack, until, sender }) {
  assert.ok(root.startsWith(process.env.NCF_LAB));
  const events = [],
    ids = new Set();
  const obs = new Observer({
    conversationId: chatId,
    shellId: 42,
    config: { pattern: '^NCF_READY [0-9]+$', reason: 'Incoming message' },
    registry: { enqueue: (e) => events.push(e) },
  });
  const child = spawn(process.execPath, [self], { stdio: ['ignore', 'pipe', 'inherit', 'ipc'] });
  const end = once(child, 'close');
  let output = '',
    listening = false;
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk) => {
    output += chunk;
    obs.observe(chunk);
  });
  // The fixture stands in for a node-side routing decision. It never forwards message content.
  child.on('message', (m) => {
    if (m === 'listening') {
      listening = true;
      return;
    }
    const record = s.store.get(m.ready, 'in');
    ids.add(m.ready);
    if (record?.envelope.toNickname !== 'Receiver' || s.store.dispatchState(m.ready) || active())
      return;
    const owner = s.store
      .list()
      .find((o) => o.key === s.store.messageOwnerKey(m.ready, 'in'))?.binding;
    if (owner?.chatId === chatId) child.send('wake');
  });
  try {
    child.send({ url: s.snapshot().mcpUrl, token: s.settings.value.localToken });
    await until(() => listening);
    await delay(250);
    const other = s.connect({ client: 'Fixture', nickname: 'Sibling' });
    assert.equal(other.status, 'connected');
    const sibling = await s.send({
      connectionId: sender.binding.connectionId,
      recipientNode: s.settings.value.nodeId,
      recipientNickname: 'Sibling',
      text: 'other',
    });
    await until(() => ids.has(sibling.id));
    await delay(125);
    assert.equal(output, '');
    const first = await send();
    await until(() => events.length === 1);
    assert.equal(events[0].conversationId, chatId);
    assert.equal(events[0].payload.reason, 'task_progress');
    const second = await send();
    await until(() => ids.has(second.id));
    await delay(250);
    assert.equal(output, 'NCF_READY 1\n');
    for (const msg of [first, second]) {
      assert.equal(s.store.get(msg.id, 'in').state, 'ready');
      assert.equal(s.store.dispatchState(msg.id), null);
    }
    console.log('PASS: sibling silent, two ready records, one signal, no premature receipt');
    // Stand in for the app rearming stop after a wake, without running a model.
    for (const msg of [first, second]) await ack(msg.id, hook(false));
    child.send('reset');
    const normal = hook(false);
    await until(active);
    const third = await send();
    await ack(third.id, normal);
    await until(() => ids.has(third.id));
    await delay(250);
    assert.equal(output, 'NCF_READY 1\n');
    assert.equal(s.store.get(sibling.id, 'in').state, 'ready');
    console.log('PASS: synthetic rearm, normal stop delivered, no additional signal or agent_read');
  } finally {
    obs.finish();
    if (child.connected) child.send('end');
    const timer = setTimeout(() => child.kill(), 2500);
    await end;
    clearTimeout(timer);
  }
}
