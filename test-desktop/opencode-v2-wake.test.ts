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
import { agentRows } from '../desktop/renderer/agents-table-model.js';
import { applicationStatus } from '../desktop/renderer/application-status.js';
import { registeredOpenCodeV2 } from '../desktop/renderer/i18n/opencode-runtime.js';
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
    const entry = () =>
      f.service
        .agentDirectories()
        .find((d) => d.local)!
        .agents.find((a) => a.nickname === 'Receiver')!;
    const ticket = await next();
    assert.equal(entry().delivery, 'automatic');
    assert.equal((await post('wake-check', ticket)).status, 204);
    assert.equal((await post('wake-result', ticket)).status, 204);
    assert.equal(entry().availability, 'unknown');
    assert.equal(entry().delivery, 'unknown');
    assert.equal((await post('wake-check', ticket)).status, 409);
    await send();
    const other = await next();
    assert.notEqual(other, ticket);
    assert.equal(entry().availability, 'unknown');
    assert.equal(
      f.service.snapshot().adapters.find((a) => a.id === binding.adapterId)?.capabilities.wakeIdle,
      false,
    );
    assert.equal(f.service.store.get(sent.id, 'in')?.state, 'ready');
    f.service.disconnect(binding.connectionId);
    assert.equal((await post('wake-check', other)).status, 409);
    assert.equal(f.host.prompts.length, 0);
  } finally {
    await reader.cancel();
  }
});

test('OpenCode presence follows the sole authenticated wake stream without a ping or a live location', async (t) => {
  const f = await openCodeV2ProductFixture(t, { timeoutMs: 10000 });
  const chat = f.host.addSession('ses_sleeping');
  await f.call(chat, 'agent_connect', { nickname: 'Sleeping' });
  const binding = f.service.store.bindingForNickname('Sleeping')!;
  const raw = () => f.service.adapters.get(binding.adapterId).status();
  await until(() => raw().state === 'ready');
  const snapshot = () => f.service.snapshot({ lanDiscovery: true });
  const check = (live: boolean) => {
    const s = snapshot();
    const entry = s.directories
      .find((d) => d.local)!
      .agents.find((a) => a.nickname === 'Sleeping')!;
    assert.equal(entry.availability, live ? 'online' : 'unknown');
    assert.equal(entry.delivery, live ? 'automatic' : 'unknown');
    assert.equal(agentRows(s).find((a) => a.nickname === 'Sleeping')!.online, live);
    assert.equal(applicationStatus('opencode-v2', s).summary, live ? 'connected' : 'notConfirmed');
    const ad = s.adapters.find((a) => a.id === binding.adapterId)!;
    assert.equal(ad.capabilities.wakeIdle, live);
    assert.equal(ad.state, live ? 'ready' : 'error');
    assert.equal(ad.error === null, live);
    assert.equal(registeredOpenCodeV2(s), live);
  };
  check(true);
  const { nodeUrl, nodeId, targetId, generation, credential } = f.provision;
  const open = (secret = credential) =>
    fetch(nodeUrl + '/integrations/opencode-v2/register', {
      method: 'POST',
      headers: { authorization: 'Bearer ' + secret, 'content-type': 'application/json' },
      body: JSON.stringify({ nodeId, targetId, generation, kind: 'wake-stream' }),
      signal: AbortSignal.timeout(15000),
    });
  const denied = await open('0'.repeat(64));
  assert.equal(denied.status, 401);
  await denied.body?.cancel();
  const first = await open();
  assert.equal(first.status, 200);
  try {
    await f.handle.dispose();
    await until(() => raw().state === 'error');
    check(true);
    const profile = f.service.settings.value.adapters.find((p) => p.id === binding.adapterId)!;
    assert.equal(
      f.service.opencodeV2.canWakeLocation(
        { ...profile, setupTargetId: 'foreign' },
        binding.connectionId,
      ),
      false,
    );
    assert.equal(
      f.service.opencodeV2.canWakeLocation({ ...profile, released: true }, binding.connectionId),
      false,
    );
    assert.equal(
      f.service.opencodeV2.canWakeLocation(
        { ...profile, openCodeV2ChatFingerprint: undefined },
        binding.connectionId,
      ),
      false,
    );
    // Public snapshots must not turn a wake route into an armed delivery target.
    assert.equal(raw().capabilities.wakeIdle, false);
    assert.equal(
      snapshot().adapters.find((a) => a.id === binding.adapterId)!.capabilities.receiveActive,
      false,
    );
    const second = await open();
    try {
      assert.equal(second.status, 200);
      check(false);
    } finally {
      await second.body?.cancel();
    }
    await until(() => registeredOpenCodeV2(snapshot()));
    check(true);
    assert.equal(f.host.prompts.length, 0);
    assert.equal(
      f.service.store.bindingForNickname('Sleeping')!.connectionId,
      binding.connectionId,
    );
  } finally {
    await first.body?.cancel();
  }
  await until(() => !registeredOpenCodeV2(snapshot()));
  check(false);
  assert.equal(f.host.prompts.length, 0);
});

import { startOpenCodeV2 } from '../desktop/integrations/opencode-v2.js';
import { OpenCodeV2HostFixture } from './fixtures/opencode-v2-host.js';

async function coldCompact(t: test.TestContext) {
  const f = await openCodeV2ProductFixture(t, { timeoutMs: 10000 });
  const chat = f.host.addSession('ses_compact_sleeping');
  await f.call(chat, 'agent_connect', { nickname: 'Receiver' });
  const binding = f.service.store.bindingForNickname('Receiver')!;
  await f.handle.dispose();
  await until(() => f.service.adapters.get(binding.adapterId).status().state === 'error');
  const sender = f.service.connect({ nickname: 'Sender', client: 'test' });
  if (sender.status !== 'connected') assert.fail();
  const { nodeUrl, nodeId, targetId, generation, credential } = f.provision;
  const control = new AbortController();
  t.after(() => control.abort());
  const post = (kind: string, ticket?: string, directory?: string) =>
    fetch(nodeUrl + '/integrations/opencode-v2/register', {
      method: 'POST',
      headers: { authorization: 'Bearer ' + credential, 'content-type': 'application/json' },
      body: JSON.stringify({ nodeId, targetId, generation, kind, ticket, directory }),
      signal: AbortSignal.any([control.signal, AbortSignal.timeout(15000)]),
    });
  const stream = await post('wake-stream');
  const reader = stream.body!.pipeThrough(new TextDecoderStream()).getReader();
  t.after(async () => {
    await reader.cancel().catch(() => {});
  });
  const request = await f.service.compactions.request(sender.binding, { agent: 'Receiver' });
  assert.equal(request.status, 'pending');
  let text = '';
  while (!text.trim() || !text.endsWith('\n')) {
    const part = await reader.read();
    assert.ok(!part.done);
    text += part.value;
  }
  const wake = JSON.parse(text);
  assert.equal(wake.sessionID, chat);
  assert.ok(!text.includes(request.operationId));
  const status = (waitMs = 500) =>
    f.service.compactions.request(sender.binding, { operationId: request.operationId, waitMs });
  return { ...f, chat, binding, sender, post, wake, status, request };
}
test('Compact wakes a closed location, waits for the exact receiver and leaves normal delivery armed', async (t) => {
  const f = await coldCompact(t);
  assert.equal((await f.post('wake-check', f.wake.ticket)).status, 204);
  assert.equal((await f.post('wake-result', f.wake.ticket, f.host.workspace)).status, 204);
  assert.equal((await f.status(0)).status, 'pending');
  const host = new OpenCodeV2HostFixture(f.host.workspace);
  host.context.options = f.host.context.options;
  host.sessions.set(f.chat, f.host.sessions.get(f.chat)!);
  host.addSession('ses_other');
  const calls: { sessionID: string; id: string }[] = [];
  Object.assign(host.context.session, {
    compact: async (input: { sessionID: string; id: string }) => {
      calls.push(input);
    },
  });
  const handle = await startOpenCodeV2(host.context, f.provision, { timeoutMs: 10000 });
  t.after(() => handle.dispose());
  await until(() => calls.length === 1);
  assert.equal(calls[0].sessionID, f.chat);
  assert.equal(calls[0].id, 'msg_' + f.request.operationId);
  assert.equal(host.prompts.length, 0);
  for (const [seq, phase] of ['started', 'ended'].entries()) {
    host.events.publish({
      type: ('session.compaction.' + phase) as 'session.compaction.started',
      id: 'evt_test' + seq,
      created: seq + 1,
      location: { directory: host.workspace },
      durable: { aggregateID: f.chat, seq: seq + 1, version: 1 },
      data: { sessionID: f.chat, inputID: calls[0].id, reason: 'manual' },
    });
  }
  assert.equal((await f.status(4000)).status, 'completed');
  assert.deepEqual(f.service.store.bindingForNickname('Receiver'), f.binding);
  const sent = await f.service.send({
    connectionId: f.sender.binding.connectionId,
    recipientNode: f.service.settings.value.nodeId,
    recipientNickname: 'Receiver',
    text: 'Actual task after Compact',
  });
  await until(() => f.service.store.get(sent.id, 'out')?.state === 'processed');
  assert.equal(f.service.store.get(sent.id, 'in')?.state, 'processed');
  assert.deepEqual(
    host.prompts.map((p) => p.sessionID),
    [f.chat],
  );
  assert.equal(calls.length, 1);
});
test('a failed Compact lookup is terminal without disabling the route for a normal incoming message', async (t) => {
  const f = await coldCompact(t);
  assert.equal((await f.post('wake-result', f.wake.ticket)).status, 204);
  assert.equal((await f.status()).status, 'failed');
  assert.equal((await f.post('wake-check', f.wake.ticket)).status, 409);
  assert.equal(
    f.service.snapshot().adapters.find((a) => a.id === f.binding.adapterId)?.capabilities.wakeIdle,
    true,
  );
});
test('a disconnected Compact target invalidates the wake ticket before relocation', async (t) => {
  const f = await coldCompact(t);
  f.service.disconnect(f.binding.connectionId);
  assert.equal((await f.post('wake-check', f.wake.ticket)).status, 409);
  await f.post('wake-result', f.wake.ticket, f.host.workspace);
  assert.equal((await f.status()).status, 'failed');
  assert.equal(f.host.prompts.length, 0);
});
