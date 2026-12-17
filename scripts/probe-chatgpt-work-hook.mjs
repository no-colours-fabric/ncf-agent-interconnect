// Run an isolated loopback model, synthetic MCP and the real packaged NCF hook.
// No working profile, credentials, ChatGPT service or NCF node is used.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { mkdtemp, mkdir, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';

const [cli, app, mode = 'nested'] = process.argv.slice(2);
if (
  !cli ||
  !app ||
  !path.isAbsolute(cli) ||
  !path.isAbsolute(app) ||
  !['direct', 'nested'].includes(mode)
)
  throw Error(
    'Usage: node scripts/probe-chatgpt-work-hook.mjs <absolute codex CLI> <absolute NCF executable> [direct|nested]',
  );
const win = process.platform === 'win32';
const hook = path.resolve(
  path.dirname(app),
  win ? 'resources' : '../Resources',
  'app.asar/build/integrations/codex-send-hook.js',
);
const root = await realpath(await mkdtemp(path.join(tmpdir(), 'ncf-hook-')));
const profile = path.join(root, 'profile'),
  cwd = path.join(root, 'Work fixture'),
  dir = path.join(root, 'Integrations');
const quote = (s) => "'" + s.replaceAll("'", win ? "''" : "'\\''") + "'";
const argv = [app, hook, dir].map(quote).join(' ');
const command = win
  ? 'powershell.exe -NoProfile -NonInteractive -EncodedCommand ' +
    Buffer.from(
      "$env:ELECTRON_RUN_AS_NODE='1'; $OutputEncoding=[System.Text.UTF8Encoding]::new($false); [Console]::OutputEncoding=$OutputEncoding; [Console]::InputEncoding=$OutputEncoding; [Console]::In.ReadToEnd() | & " +
        argv +
        '; exit $LASTEXITCODE',
      'utf16le',
    ).toString('base64')
  : 'ELECTRON_RUN_AS_NODE=1 ' + argv;
const token = randomBytes(32).toString('hex'),
  key = randomBytes(32).toString('hex');
const hooks = [],
  calls = [],
  events = [];
let step = 0,
  child,
  exit;
const server = createServer(async (req, res) => {
  try {
    if (req.method !== 'POST') return res.writeHead(405).end();
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = JSON.parse(Buffer.concat(chunks).toString());
    if (req.url === '/integrations/codex/connect') {
      if (
        req.headers.authorization !== 'Bearer ' + token ||
        req.headers['x-ncf-codex-hook'] !== key
      )
        return res.writeHead(403).end();
      hooks.push(body);
      return res.writeHead(200, { 'content-type': 'application/json' }).end('{}');
    }
    if (req.url === '/mcp') {
      if (body.id === undefined) return res.writeHead(202).end();
      let result = {};
      if (body.method === 'initialize')
        result = {
          protocolVersion: '2025-06-18',
          serverInfo: { name: 'test', version: '1' },
          capabilities: { tools: {} },
        };
      if (body.method === 'server/discover')
        result = {
          supportedVersions: ['2026-07-28'],
          serverInfo: { name: 'test', version: '1' },
          capabilities: { tools: {} },
        };
      if (body.method === 'tools/list')
        result = {
          tools: [
            {
              name: 'agent_connect',
              description: 'Local fixture',
              inputSchema: {
                type: 'object',
                properties: { nickname: { type: 'string' } },
                required: ['nickname'],
              },
            },
          ],
        };
      if (body.method === 'tools/call') {
        calls.push(body.params);
        result = { content: [{ type: 'text', text: 'fixture' }] };
      }
      if (body.params?._meta?.['io.modelcontextprotocol/protocolVersion'] === '2026-07-28')
        result.resultType = 'complete';
      return res
        .writeHead(200, { 'content-type': 'application/json' })
        .end(JSON.stringify({ jsonrpc: '2.0', id: body.id, result }));
    }
    if (req.url !== '/v1/responses') return res.writeHead(404).end();
    const response = {
      id: 'resp_' + step,
      object: 'response',
      model: 'gpt-5.1',
      output: [],
      created_at: Math.floor(Date.now() / 1000),
      status: 'in_progress',
    };
    const item = step++
      ? {
          id: 'msg_test',
          type: 'message',
          role: 'assistant',
          content: [{ type: 'output_text', text: 'done' }],
          status: 'completed',
        }
      : {
          id: 'fc_test',
          call_id: 'call_test',
          status: 'completed',
          ...(mode === 'direct'
            ? {
                type: 'function_call',
                namespace: 'mcp__ncf_agent_interconnect',
                name: 'agent_connect',
                arguments: '{"nickname":"Test"}',
              }
            : {
                type: 'custom_tool_call',
                name: 'exec',
                input:
                  'text(await tools.mcp__ncf_agent_interconnect__agent_connect({nickname:"Test"}))',
              }),
        };
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    for (const [sequence_number, e] of [
      { type: 'response.created', response },
      { type: 'response.output_item.done', output_index: 0, item },
      {
        type: 'response.completed',
        response: { ...response, status: 'completed', output: [item] },
      },
    ].entries())
      res.write(
        'event: ' + e.type + '\ndata: ' + JSON.stringify({ ...e, sequence_number }) + '\n\n',
      );
    res.end();
  } catch {
    res.destroy();
  }
});
server.on('connect', (_, socket) => socket.destroy());
try {
  for (const p of [profile, cwd, dir]) await mkdir(p);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const url = 'http://127.0.0.1:' + server.address().port;
  await writeFile(path.join(dir, 'node.json'), JSON.stringify({ url: url + '/mcp', token }), {
    mode: 0o600,
  });
  await writeFile(path.join(dir, 'codex-send.key'), JSON.stringify(key), { mode: 0o600 });
  const config = [
    'model_provider="fixture"',
    'model="gpt-5.1"',
    'approval_policy="never"',
    '[features]',
    'code_mode=' + (mode === 'nested'),
    '[model_providers.fixture]',
    'name="fixture"',
    'base_url="' + url + '/v1"',
    'env_key="FIXTURE_KEY"',
    'wire_api="responses"',
    'supports_websockets=false',
    'request_max_retries=0',
    'stream_max_retries=0',
    '[mcp_servers.ncf_agent_interconnect]',
    'url="' + url + '/mcp"',
    'tools.agent_connect.approval_mode="approve"',
    '[[hooks.PreToolUse]]',
    'matcher="^mcp__ncf_agent_interconnect__agent_(connect|send)$"',
    '[[hooks.PreToolUse.hooks]]',
    'type="command"',
    'command=' + JSON.stringify(command),
    'timeout=30',
    '[projects.' + JSON.stringify(cwd) + ']',
    'trust_level="trusted"',
    '[analytics]',
    'enabled=false',
    '[feedback]',
    'enabled=false',
    '',
  ].join('\n');
  await writeFile(path.join(profile, 'config.toml'), config, { mode: 0o600 });
  const env = {
    HOME: root,
    USERPROFILE: root,
    APPDATA: root,
    LOCALAPPDATA: root,
    CODEX_HOME: profile,
    TMPDIR: root,
    TEMP: root,
    TMP: root,
    PATH: process.env.PATH,
    LANG: 'en_US.UTF-8',
    FIXTURE_KEY: 'fixture-only',
    HTTP_PROXY: url,
    HTTPS_PROXY: url,
    ALL_PROXY: url,
    NO_PROXY: '127.0.0.1,localhost',
  };
  if (win)
    for (const name of ['SystemRoot', 'COMSPEC', 'PATHEXT', 'WINDIR'])
      if (process.env[name]) env[name] = process.env[name];
  child = spawn(
    cli,
    [
      ...(path.basename(cli).startsWith('codex-app-server') ? [] : ['app-server']),
      '--listen',
      'stdio://',
    ],
    { cwd, env, stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true },
  );
  exit = once(child, 'close').catch(() => {});
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  let id = 0;
  const timer = setTimeout(() => child.kill(), 60000);
  timer.unref();
  async function next(match) {
    for (;;) {
      const line = await lines.next();
      if (line.done) throw Error('App Server exited');
      const msg = JSON.parse(line.value);
      if (['hook/started', 'hook/completed'].includes(msg.method))
        events.push(msg.params.run.status);
      if (match(msg)) return msg;
    }
  }
  async function rpc(method, params) {
    child.stdin.write(JSON.stringify({ id: ++id, method, params }) + '\n');
    const reply = await next((m) => m.id === id);
    if (reply.error) throw Error(method + ' failed: ' + reply.error.code);
    return reply.result;
  }
  const initialized = await rpc('initialize', {
    clientInfo: { name: 'ncf_work_probe', version: '1' },
    capabilities: { experimentalApi: true },
  });
  child.stdin.write('{"method":"initialized"}\n');
  assert.ok(
    path.relative(await realpath(initialized.codexHome), await realpath(profile)) === '',
    'Unexpected profile',
  );
  const getHook = async () =>
    (await rpc('hooks/list', { cwds: [cwd] })).data[0].hooks.find((h) => h.command === command);
  const h = await getHook();
  assert.ok(
    h &&
      path.relative(
        await realpath(h.sourcePath),
        await realpath(path.join(profile, 'config.toml')),
      ) === '',
    'Isolated hook missing',
  );
  await rpc('config/batchWrite', {
    edits: [
      {
        keyPath: 'hooks.state',
        value: { [h.key]: { trusted_hash: h.currentHash } },
        mergeStrategy: 'upsert',
      },
    ],
    reloadUserConfig: true,
  });
  const trust = (await getHook()).trustStatus;
  const threadId = (await rpc('thread/start', { cwd })).thread.id;
  const turn = (
    await rpc('turn/start', {
      threadId,
      input: [{ type: 'text', text: 'fixture', text_elements: [] }],
    })
  ).turn.id;
  await next((m) => m.method === 'turn/completed' && m.params.turn.id === turn);
  const meta = calls[0]?._meta;
  const same =
    hooks.length === 1 &&
    calls.length === 1 &&
    hooks[0].call === meta?.callId &&
    hooks[0].turn === turn &&
    hooks[0].thread === threadId &&
    hooks[0].nickname === 'Test' &&
    meta?.['x-codex-turn-metadata']?.thread_id === threadId &&
    meta['x-codex-turn-metadata'].turn_id === turn;
  console.log(
    JSON.stringify({
      mode,
      trust,
      events,
      hookPosts: hooks.length,
      toolCalls: calls.length,
      matched: same,
    }),
  );
  assert.ok(
    same && trust === 'trusted' && events.join(',') === 'running,completed',
    'Hook verification failed',
  );
} finally {
  if (child) {
    child.kill();
    await exit;
  }
  server.closeAllConnections();
  server.close();
  await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 250 });
}
