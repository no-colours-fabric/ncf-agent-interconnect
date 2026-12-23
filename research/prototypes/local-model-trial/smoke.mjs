import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { EventEmitter, once } from 'node:events';
import { readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';

const binary = process.argv[2];
assert.ok(
  binary && path.isAbsolute(binary),
  'Supply the absolute path to the installed vendor CLI',
);
function observe(child) {
  const events = [];
  const changes = new EventEmitter();
  let failure;
  child.once('error', (error) => {
    failure = error;
    changes.emit('change');
  });
  child.once('close', (code) => {
    failure ??= new Error('Child exited, code ' + code);
    changes.emit('change');
  });
  createInterface({ input: child.stdout }).on('line', (line) => {
    try {
      events.push(JSON.parse(line));
      changes.emit('change');
    } catch {}
  });
  return async (predicate) => {
    const signal = AbortSignal.timeout(30000);
    for (;;) {
      const found = events.find(predicate);
      if (found) return found;
      if (failure) throw failure;
      await once(changes, 'change', { signal });
    }
  };
}
const fixture = spawn(process.execPath, [fileURLToPath(new URL('model.mjs', import.meta.url))], {
  stdio: ['pipe', 'pipe', 'inherit'],
});
const modelEvent = observe(fixture);
const fixtureExit = once(fixture, 'close');
let cli, cliExit, root;
try {
  const ready = await modelEvent((e) => e.event === 'ready');
  root = ready.root;
  await writeFile(ready.expectedFile, 'NCF-QA-HOLD-SMOKE', { flag: 'wx' });
  const env = {
    HOME: root,
    USERPROFILE: root,
    CODEX_HOME: ready.profile,
    APPDATA: root,
    LOCALAPPDATA: root,
    XDG_CONFIG_HOME: root,
    XDG_CACHE_HOME: root,
    XDG_DATA_HOME: root,
    TMPDIR: root,
    TEMP: root,
    TMP: root,
    FIXTURE_KEY: await readFile(ready.keyFile, 'utf8'),
    NO_PROXY: 'localhost,127.0.0.1',
    no_proxy: 'localhost,127.0.0.1',
  };
  for (const name of ['PATH', 'SystemRoot', 'ComSpec', 'WINDIR', 'PATHEXT', 'LANG'])
    if (process.env[name]) env[name] = process.env[name];
  cli = spawn(binary, ['app-server', '--listen', 'stdio://'], {
    cwd: ready.workspace,
    env,
    stdio: ['pipe', 'pipe', 'ignore'],
  });
  const event = observe(cli);
  cliExit = new Promise((resolve) => cli.once('close', resolve));
  let requestId = 0;
  async function rpc(method, params) {
    const id = ++requestId;
    cli.stdin.write(JSON.stringify({ id, method, params }) + '\n');
    const result = await event((e) => e.id === id);
    assert.ok(!result.error, method + ': ' + JSON.stringify(result.error));
    return result.result;
  }
  await rpc('initialize', {
    clientInfo: { name: 'ncf_model_smoke', version: '1' },
    capabilities: { experimentalApi: true },
  });
  cli.stdin.write('{"method":"initialized","params":{}}\n');
  const threadId = (await rpc('thread/start', { cwd: ready.workspace })).thread.id;
  const turnId = (
    await rpc('turn/start', {
      threadId,
      input: [{ type: 'text', text: 'NCF-QA-HOLD-SMOKE', text_elements: [] }],
    })
  ).turn.id;
  await modelEvent((e) => e.event === 'held' && e.label === 'SMOKE');
  await modelEvent((e) => e.event === 'request' && e.exactUserText === true);
  await event((e) => e.method === 'item/reasoning/summaryTextDelta' && e.params.turnId === turnId);
  fixture.stdin.write('release SMOKE\n');
  await event(
    (e) =>
      e.method === 'item/completed' &&
      e.params.turnId === turnId &&
      e.params.item.type === 'agentMessage' &&
      e.params.item.text === 'NCF-QA-OK',
  );
  const finished = await event((e) => e.method === 'turn/completed' && e.params.turn.id === turnId);
  assert.equal(finished.params.turn.status, 'completed');
  console.log(
    JSON.stringify({
      localModel: true,
      inputExact: true,
      reasoningHeld: true,
      assistantTextExact: true,
      sameTurnCompleted: true,
    }),
  );
} finally {
  if (cliExit) {
    cli.stdin.end();
    const fallback = setTimeout(() => cli.kill(), 2000);
    try {
      await cliExit;
    } finally {
      clearTimeout(fallback);
    }
  }
  fixture.stdin.end('quit\n');
  await fixtureExit;
  if (root) await rm(root, { recursive: true, force: true });
}
