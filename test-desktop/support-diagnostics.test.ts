import test from 'node:test';
import assert from 'node:assert/strict';
import {
  mkdtemp,
  rm,
  writeFile,
  appendFile,
  readFile,
  link,
  unlink,
  truncate,
  stat,
} from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { supportReport, observe } from '../desktop/main/support-report.js';
import { nodeFailure, traceCodex } from '../desktop/integrations/claude-diagnostics.js';
import { runCodexSendHook } from '../desktop/integrations/codex-send-hook.js';

async function fixture(t: test.TestContext) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'ncf-report-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dir = path.join(root, 'Integrations');
  const file = path.join(dir, 'Diagnostics', 'support.jsonl');
  return { root, dir, file };
}
test('support report separates observed hook status, registration, verification and desktop delivery without private data', async (t) => {
  const { root, dir, file } = await fixture(t);
  nodeFailure(root, 'app.start.3.2.0-alpha-4-20261216t200000');
  nodeFailure(root, 'mcp.agent_connect.connect_chat_unverified');
  nodeFailure(root, 'cursor.after.bridge-missing');
  nodeFailure(root, 'background.enable.verifyprofile', 'DESKTOP_DATA');
  nodeFailure(root, 'node.problem', 'PRIVATE');
  nodeFailure(root, 'mcp.agent_connect.private');
  traceCodex(dir, 'connect.no-matching-hook');
  await runCodexSendHook(dir, { tool_name: 'PRIVATE', tool_input: { nickname: 'PRIVATE' } });
  const stored = await readFile(file, 'utf8');
  assert.doesNotMatch(stored, /private/i);
  await appendFile(
    file,
    'bad row\n' +
      JSON.stringify({
        at: new Date().toISOString(),
        event: 'node.problem',
        code: 'PRIVATE',
        message: 'PRIVATE',
      }) +
      '\n' +
      JSON.stringify({ at: new Date().toISOString(), event: 'PRIVATE' }) +
      '\n',
  );
  const report = supportReport(root, {
    version: '3.2.0-alpha-4-20261216T200000',
    chatgpt: '26.1212.4238.0',
    running: true,
    setup: {
      client: 'codex',
      remembered: true,
      state: 'configured',
      codexSendHook: 'review',
      files: [
        {
          id: 'configuration',
          path: path.join(root, 'PRIVATE', 'config.toml'),
          state: 'configured',
          error: 'PRIVATE',
        },
      ],
    },
    delivery: {
      state: 'unavailable',
      diagnostic: { operation: 'verifyProfile', code: 'DESKTOP_DATA' },
    },
  });
  for (const expected of [
    'hook.trust=review',
    'hook.invalid-tool_name',
    'connect.no-matching-hook',
    'verifyProfile code=DESKTOP_DATA',
    'mcp.agent_connect.connect_chat_unverified',
    'cursor.after.bridge-missing',
    '26.1212.4238.0',
    'background.enable.verifyprofile DESKTOP_DATA',
    'profile=custom',
  ])
    assert.ok(report.includes(expected), expected);
  assert.doesNotMatch(report, /private|nickname|pid|bad row/i);
  assert.ok(!report.includes(root));
});
test('both report logs keep the first event and subsequent appends after reaching 4 MiB', async (t) => {
  const { root, file, dir } = await fixture(t);
  const chat = path.join(dir, 'Diagnostics', 'chatgpt.jsonl');
  nodeFailure(root, 'node.problem');
  traceCodex(dir, 'hook.status-trusted');
  for (const [log, event] of [
    [file, () => nodeFailure(root, 'cursor.before.key')],
    [chat, () => traceCodex(dir, 'hook.status-review')],
  ] as const) {
    await truncate(log, 4 * 1024 * 1024);
    await link(log, log + '.link');
    event();
    assert.equal((await stat(log)).size, 4 * 1024 * 1024);
    await unlink(log + '.link');
    event();
    event();
    assert.ok((await stat(log)).size < 1024);
    const records = (await readFile(log, 'utf8'))
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line).event);
    assert.deepEqual(
      records,
      Array(2).fill(log === file ? 'cursor.before.key' : 'hook.status-review'),
    );
  }
  const report = supportReport(root, { version: '3.2.0' });
  assert.match(report, /hook.status-review/);
  assert.match(report, /cursor.before.key/);
  assert.doesNotMatch(report, /node.problem|hook.status-trusted/);
});
test('bounded report retains new failures at capacity and refuses linked files', async (t) => {
  const { root, file } = await fixture(t);
  nodeFailure(root, 'node.problem');
  await truncate(file, 4 * 1024 * 1024);
  nodeFailure(root, 'mcp.agent_send.send_chat_changed');
  for (let i = 0; i < 80; i++) nodeFailure(root, 'http.reject.403');
  nodeFailure(root, 'cursor.before.key');
  const report = () => supportReport(root, { version: 'untrusted' });
  assert.equal(report().match(/http.reject.403/g)?.length, 59);
  assert.match(report(), /cursor.before.key/);
  await link(file, file + '.link');
  const saved = await readFile(file);
  nodeFailure(root, 'http.reject.401');
  assert.deepEqual(await readFile(file), saved);
  assert.doesNotMatch(report(), /cursor.before.key/);
  await unlink(file);
  await writeFile(file, 'broken\n');
  assert.doesNotMatch(report(), /broken/);
});
test('support probes are bounded even when the host never responds', async () => {
  assert.equal(await observe(() => new Promise(() => {}), 10), undefined);
  assert.equal(
    await observe(async () => {
      throw new Error('PRIVATE');
    }),
    undefined,
  );
});
