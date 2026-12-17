import assert from 'node:assert/strict';
import test from 'node:test';
import path from 'node:path';
import { codexSendHookState } from '../desktop/core/codex-queue.js';

test('only ChatGPT’s current, enabled, matching profile hook can confirm sending permission', () => {
  const cwd = path.resolve('work'),
    sourcePath = path.join(cwd, 'config.toml');
  const command = 'fixture codex-send-hook.js';
  const hook = {
    sourcePath,
    eventName: 'preToolUse',
    handlerType: 'command',
    command,
    enabled: true,
    matcher: '^mcp__ncf_agent_interconnect__agent_(connect|send)$',
    trustStatus: 'untrusted',
  };
  const row = { cwd, errors: [], hooks: [hook] };
  const inspect = (rows: unknown[]) => codexSendHookState({ data: rows }, sourcePath, command);
  const status = (change: Partial<typeof hook>) =>
    inspect([{ ...row, hooks: [{ ...hook, ...change }] }]);
  const reasons: string[] = [];
  for (const hooks of [
    [],
    [{ ...hook, matcher: 'other' }],
    [{ ...hook, command: 'other' }],
    [hook, hook],
  ])
    assert.equal(
      codexSendHookState(
        { data: [{ ...row, hooks }] },
        sourcePath,
        command,
        process.platform,
        (reason) => reasons.push(reason),
      ),
      'unknown',
    );
  assert.deepEqual(reasons, ['missing', 'matcher', 'command', 'duplicate']);
  assert.equal(status({}), 'review');
  assert.equal(status({ trustStatus: 'modified' }), 'review');
  assert.equal(status({ trustStatus: 'trusted' }), 'trusted');
  assert.equal(status({ trustStatus: 'managed' }), 'trusted');
  assert.equal(status({ enabled: false, trustStatus: 'trusted' }), 'disabled');
  assert.equal(status({ trustStatus: 'future-value' }), 'unknown');
  for (const change of [
    { sourcePath: path.join(path.dirname(cwd), 'home', 'config.toml') },
    { command: 'different codex-send-hook.js' },
    { eventName: 'postToolUse' },
    { matcher: '.*' },
    { matcher: '^mcp__ncf_agent_interconnect__agent_send$' },
  ])
    assert.equal(status(change), 'unknown');
  for (const rows of [
    [],
    [row, row],
    [{ ...row, cwd: path.dirname(cwd) }],
    [{ ...row, errors: ['read error'] }],
    [{ ...row, hooks: [hook, hook] }],
  ])
    assert.equal(inspect(rows), 'unknown');
});

test('Windows hook inspection accepts verbatim paths only for the selected drive and profile', () => {
  const cwd = String.raw`C:\Users\Person\.codex`;
  const config = path.win32.join(cwd, 'config.toml');
  const verbatim = path.win32.toNamespacedPath(cwd.toLowerCase());
  const row = {
    cwd: verbatim,
    errors: [],
    hooks: [
      {
        sourcePath: path.win32.join(verbatim, 'config.toml'),
        command: 'fixture',
        eventName: 'preToolUse',
        handlerType: 'command',
        enabled: true,
        trustStatus: 'trusted',
        matcher: '^mcp__ncf_agent_interconnect__agent_(connect|send)$',
      },
    ],
  };
  const state = (selected: string) =>
    codexSendHookState({ data: [row] }, selected, 'fixture', 'win32');
  assert.equal(state(config), 'trusted');
  assert.equal(state(config.replace('C:', 'D:')), 'unknown');
  assert.equal(state(config.replace('.codex', '.codex-work')), 'unknown');
});
