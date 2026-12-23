import { randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';

// Create a disposable provider and profile. The fixture only accepts local test credentials.
const key = randomBytes(32).toString('hex');
const pending = new Map();
const used = new Set();
let requests = 0;
const log = (event, fields = {}) => console.log(JSON.stringify({ event, ...fields }));
const labelPattern = /^NCF-QA-HOLD-([A-Za-z0-9_-]{1,64})$/;

function userText(input) {
  if (typeof input === 'string') return [input];
  if (!Array.isArray(input)) return [];
  const messages = input.filter((item) => item?.role === 'user');
  return messages
    .flatMap(({ content }) =>
      typeof content === 'string'
        ? [content]
        : Array.isArray(content)
          ? content.filter((part) => part?.type === 'input_text').map((part) => part.text)
          : [],
    )
    .filter((text) => typeof text === 'string');
}

async function handle(req, res) {
  if (req.method !== 'POST' || req.url !== '/v1/responses') return res.writeHead(404).end();
  if (req.headers.authorization !== 'Bearer ' + key) return res.writeHead(401).end();
  let size = 0;
  const chunks = [];
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 8 * 1024 * 1024) return res.writeHead(413).end();
    chunks.push(chunk);
  }
  let body;
  try {
    body = JSON.parse(Buffer.concat(chunks));
  } catch {
    return res.writeHead(400).end();
  }
  if (body?.model !== 'gpt-5.1' || body.stream !== true) return res.writeHead(400).end();
  const texts = userText(body.input);
  let expected;
  try {
    expected = await readFile(expectedFile, 'utf8');
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  const label = labelPattern.exec(texts.at(-1) ?? '')?.[1];
  const number = ++requests;
  const response = {
    id: 'resp_' + randomUUID(),
    model: body.model,
    object: 'response',
    output: [],
    created_at: Math.floor(Date.now() / 1000),
    status: 'in_progress',
  };
  res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store' });
  let seq = 0;
  function emit(type, fields) {
    res.write(
      'event: ' +
        type +
        '\ndata: ' +
        JSON.stringify({ type, sequence_number: seq++, ...fields }) +
        '\n\n',
    );
  }
  emit('response.created', { response });
  log('request', { number, exactUserText: expected ? texts.includes(expected) : null });
  if (label && !used.has(label)) {
    used.add(label);
    const item = { type: 'reasoning', id: 'rs_' + randomUUID(), summary: [] };
    emit('response.output_item.added', { output_index: 0, item });
    const delta = () =>
      emit('response.reasoning_summary_text.delta', {
        item_id: item.id,
        output_index: 0,
        summary_index: 0,
        delta: '.',
      });
    const gate = Promise.withResolvers();
    const close = () => gate.resolve();
    pending.set(label, gate);
    res.once('close', close);
    delta();
    const interval = setInterval(delta, 1000);
    log('held', { number, label });
    await gate.promise;
    clearInterval(interval);
    pending.delete(label);
    res.off('close', close);
    if (res.destroyed) return log('closed', { number, label });
    item.summary.push({ type: 'summary_text', text: 'Fixture.' });
    emit('response.output_item.done', { output_index: 0, item });
    response.output.push(item);
  }
  const index = response.output.length;
  const message = { id: 'msg_' + randomUUID(), type: 'message', role: 'assistant', content: [] };
  const part = { type: 'output_text', text: 'NCF-QA-OK', annotations: [] };
  emit('response.output_item.added', { output_index: index, item: message });
  emit('response.content_part.added', {
    item_id: message.id,
    output_index: index,
    content_index: 0,
    part: { ...part, text: '' },
  });
  emit('response.output_text.delta', {
    item_id: message.id,
    output_index: index,
    content_index: 0,
    delta: part.text,
  });
  message.content.push(part);
  emit('response.output_text.done', {
    item_id: message.id,
    output_index: index,
    content_index: 0,
    text: part.text,
  });
  emit('response.content_part.done', {
    item_id: message.id,
    output_index: index,
    content_index: 0,
    part,
  });
  emit('response.output_item.done', { output_index: index, item: message });
  response.output.push(message);
  emit('response.completed', { response: { ...response, status: 'completed' } });
  res.end();
  log('completed', { number });
}

const server = createServer((req, res) => {
  handle(req, res).catch(() => res.destroy());
});
server.on('connect', (_, socket) => socket.destroy());
server.listen(0, '127.0.0.1');
await once(server, 'listening');
const base = 'http://127.0.0.1:' + server.address().port + '/v1';
const root = await mkdtemp(path.join(tmpdir(), 'ncf-model-trial-'));
const profile = path.join(root, 'profile');
const workspace = path.join(root, 'workspace');
const keyFile = path.join(root, 'fixture-key');
const expectedFile = path.join(root, 'expected-message.txt');
await Promise.all([
  mkdir(profile),
  mkdir(workspace),
  writeFile(keyFile, key, { mode: 0o600, flag: 'wx' }),
]);
await writeFile(
  path.join(profile, 'config.toml'),
  [
    'model = "gpt-5.1"',
    'model_provider = "fixture"',
    'approval_policy = "never"',
    'sandbox_mode = "read-only"',
    '[model_providers.fixture]',
    'name = "Fixture"',
    'base_url = "' + base + '"',
    'env_key = "FIXTURE_KEY"',
    'wire_api = "responses"',
    'supports_websockets = false',
    'request_max_retries = 0',
    'stream_max_retries = 0',
    '[analytics]',
    'enabled = false',
    '[feedback]',
    'enabled = false',
    '',
  ].join('\n'),
  { mode: 0o600, flag: 'wx' },
);
log('ready', { root, profile, workspace, keyFile, expectedFile });
const lines = createInterface({ input: process.stdin });
function stop() {
  lines.close();
  server.close();
  server.closeAllConnections();
}
lines.on('line', (command) => {
  if (command === 'quit') return stop();
  const label = /^release ([A-Za-z0-9_-]{1,64})$/.exec(command)?.[1];
  if (label && pending.has(label)) pending.get(label).resolve();
  else log('unknown_command_or_label');
});
lines.on('close', () => {
  server.close();
  server.closeAllConnections();
});
