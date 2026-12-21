import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdir, mkdtemp, realpath, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  openCodeV2Fingerprint,
  wakeOpenCodeLocation,
} from '../desktop/integrations/opencode-v2.js';

async function fixture(t: test.TestContext, workspaceID?: string) {
  const base = await realpath(await mkdtemp(path.join(tmpdir(), 'ncf-location-')));
  t.after(() => rm(base, { recursive: true, force: true }));
  const main = path.join(base, 'main');
  const saved = path.join(base, 'saved');
  const moved = path.join(base, 'other #1');
  await mkdir(main);
  const data = {
    id: 'ses_target',
    projectID: 'repo',
    time: { created: 123, busy: 41, idle: 42, archived: 0 },
    location: { directory: saved, workspaceID },
  };
  const input = {
    ticket: 'ticket',
    sessionID: data.id,
    workspace: saved,
    previousGeneration: 'old',
    fingerprint: openCodeV2Fingerprint(
      'target',
      'old',
      saved,
      workspaceID,
      data.projectID,
      data.id,
      data.time.created,
    ),
  };
  const locations: string[] = [];
  const moves: string[] = [];
  const config = {
    allow: true,
    project: 'repo',
    current: true,
    changeWhileLoading: false,
    projects: [{ id: 'repo', canonical: main, vcs: 'git' }],
  };
  const api = async (route: string, move?: string) => {
    if (route === '/api/session/ses_target') return { data: structuredClone(data) };
    if (route === '/api/project') return config.projects;
    if (route.startsWith('/api/location?')) {
      const directory = new URL(route, 'http://localhost').searchParams.get('location[directory]');
      assert.ok(directory);
      locations.push(directory);
      if (config.changeWhileLoading) data.location.directory = moved;
      return { directory, project: { id: config.project } };
    }
    assert.equal(route, '/api/session/ses_target/move');
    assert.ok(move);
    moves.push(move);
    data.location.directory = move;
  };
  const wake = () =>
    wakeOpenCodeLocation(
      input,
      'target',
      'new',
      api,
      () => config.current,
      async () => config.allow,
    );
  return { saved, main, moved, data, input, config, wake, locations, moves };
}

test('wake loads only the saved session location, following a host move without changing the session', async (t) => {
  const f = await fixture(t);
  await mkdir(f.saved);
  assert.equal(await f.wake(), f.saved);
  await mkdir(f.moved);
  f.data.location.directory = f.moved;
  assert.equal(await f.wake(), f.moved);
  assert.deepEqual(f.locations, [f.saved, f.moved]);
  assert.deepEqual(f.moves, []);
});
test('a missing worktree permits one move of the same idle chat to its verified Git project', async (t) => {
  const f = await fixture(t);
  assert.equal(await f.wake(), f.main);
  assert.equal(await f.wake(), f.main);
  assert.deepEqual(f.moves, [f.main]);
});
test('reject a different, replaced or archived chat before loading a location', async (t) => {
  const f = await fixture(t);
  f.data.id = 'ses_wrong';
  await assert.rejects(f.wake(), /V2_SESSION_MISMATCH/);
  f.data.id = f.input.sessionID;
  f.data.time.created++;
  await assert.rejects(f.wake(), /V2_SESSION_MISMATCH/);
  f.data.time.created--;
  f.data.projectID = 'other';
  await assert.rejects(f.wake(), /V2_SESSION_MISMATCH/);
  f.data.projectID = 'repo';
  f.data.time.archived = 300;
  await assert.rejects(f.wake(), /V2_SESSION_MISMATCH/);
  assert.deepEqual(f.locations, []);
  assert.deepEqual(f.moves, []);
});
test('no relocation on a stale ticket, busy session, different project or concurrent move', async (t) => {
  const f = await fixture(t);
  f.config.allow = false;
  await assert.rejects(f.wake(), /V2_SCOPE_UNAVAILABLE/);
  f.config.allow = true;
  f.data.time.busy = 100;
  await assert.rejects(f.wake(), /V2_SESSION_MISMATCH/);
  f.data.time.idle = 101;
  f.config.project = 'other';
  await assert.rejects(f.wake(), /V2_SESSION_MISMATCH/);
  f.config.project = 'repo';
  f.config.changeWhileLoading = true;
  await assert.rejects(f.wake(), /V2_SESSION_MISMATCH/);
  assert.deepEqual(f.moves, []);
});
test('do not substitute a remote workspace, ambiguous repository or redirected path', async (t) => {
  const remote = await fixture(t, 'remote');
  await assert.rejects(remote.wake(), /V2_LOCATION_UNAVAILABLE/);
  const f = await fixture(t);
  f.config.projects.push({ ...f.config.projects[0] });
  await assert.rejects(f.wake(), /V2_LOCATION_UNAVAILABLE/);
  f.config.projects = [];
  await assert.rejects(f.wake(), /V2_LOCATION_UNAVAILABLE/);
  await symlink(f.main, f.saved, process.platform === 'win32' ? 'junction' : 'dir');
  await assert.rejects(f.wake(), /V2_LOCATION_UNAVAILABLE/);
  assert.deepEqual(f.locations, []);
  assert.deepEqual(f.moves, []);
});

import { until } from './aionui-fixture.js';
import { openCodeV2ProductFixture } from './fixtures/opencode-v2-host.js';

test('a late plugin gets a content-free notification, never a receipt or a move after disconnect', async (t) => {
  const f = await openCodeV2ProductFixture(t, { timeoutMs: 10000 });
  const chat = f.host.addSession('ses_cold');
  await f.call(chat, 'agent_connect', { nickname: 'Receiver' });
  const binding = f.service.store.bindingForNickname('Receiver')!;
  await f.handle.dispose();
  await until(() => f.service.adapters.get(binding.adapterId).status().state === 'error');
  const sender = f.service.connect({ nickname: 'Sender', client: 'test' });
  if (sender.status !== 'connected') assert.fail();
  const send = () =>
    f.service.send({
      connectionId: sender.binding.connectionId,
      recipientNode: f.service.settings.value.nodeId,
      recipientNickname: 'Receiver',
      text: 'private body',
    });
  const sent = await send();
  const { nodeUrl, nodeId, targetId, generation, credential } = f.provision;
  const controller = new AbortController();
  t.after(() => controller.abort());
  const post = (kind: string, ticket?: string) =>
    fetch(nodeUrl + '/integrations/opencode-v2/register', {
      method: 'POST',
      headers: { authorization: 'Bearer ' + credential, 'content-type': 'application/json' },
      body: JSON.stringify({ nodeId, targetId, generation, kind, ticket }),
      signal: AbortSignal.any([controller.signal, AbortSignal.timeout(12000)]),
    });
  const result = await post('wake-stream');
  assert.equal(result.status, 200);
  const reader = result.body!.pipeThrough(new TextDecoderStream()).getReader();
  try {
    const next = async () => {
      let line = '';
      while (!line.trim() || !line.endsWith('\n')) {
        const part = await reader.read();
        assert.ok(!part.done);
        line += part.value;
      }
      assert.ok(!line.includes('private body'));
      const value = JSON.parse(line);
      assert.equal(value.sessionID, chat);
      return value.ticket as string;
    };
    const ticket = await next();
    assert.equal((await post('wake-check', ticket)).status, 204);
    assert.equal((await post('wake-result', ticket)).status, 204);
    assert.equal((await post('wake-check', ticket)).status, 409);
    await send();
    const other = await next();
    assert.notEqual(other, ticket);
    assert.equal(f.service.store.get(sent.id, 'in')?.state, 'ready');
    f.service.disconnect(binding.connectionId);
    assert.equal((await post('wake-check', other)).status, 409);
    assert.equal(f.host.prompts.length, 0);
  } finally {
    await reader.cancel();
  }
});
