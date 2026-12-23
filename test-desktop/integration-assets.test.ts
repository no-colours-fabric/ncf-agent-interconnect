import assert from 'node:assert/strict';
import test from 'node:test';
import { lstat, mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { NodeService } from '../desktop/core/service.js';
import { publishManagedFile } from '../desktop/core/integration-assets.js';
import { SettingsFile } from '../desktop/core/settings.js';

async function directory(t: test.TestContext) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'ncf-refresh-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}
test('node startup refreshes changed NCF assets and leaves matching files, grants and client settings intact', async (t) => {
  const root = await directory(t);
  const settings = new SettingsFile(root);
  await settings.load();
  settings.value.mcpPort = 0;
  settings.value.peerPort = 0;
  await settings.save();
  const start = async () => {
    const node = new NodeService(root, {
      codexSockets: () => [],
      lanDiscovery: { interfaces: () => [] },
    });
    try {
      await node.open();
      for (const client of ['codex', 'cursor', 'aionui'] as const) {
        const instructions = node.clientInstructions(client);
        const entry = client === 'codex' ? 'codex-send-hook.ts' : 'cursor.ts';
        if (process.platform !== 'win32' || client !== 'codex')
          assert.ok(JSON.stringify(instructions).includes(entry), client);
      }
    } finally {
      await node.close();
    }
  };
  await start();
  const dir = path.join(root, 'Integrations');
  const targets = [
    'opencode.ts',
    'send-hash.ts',
    'claude-code/plugin/hooks/wake.js',
    'claude-code/gate/hooks/gate.js',
    'ncfai.mjs',
    process.platform === 'win32' ? 'ncfai.cmd' : 'ncfai',
  ].map((name) => path.join(dir, name));
  const contents = () => Promise.all(targets.map((file) => readFile(file)));
  const identity = () =>
    Promise.all(targets.map(async (file) => (await lstat(file, { bigint: true })).ino));
  const original = await contents();
  const untouched = path.join(dir, 'notifications', 'existing');
  await mkdir(path.dirname(untouched), { recursive: true });
  await writeFile(untouched, 'permission fixture');
  for (const file of targets) await writeFile(file, 'previous package');
  await start();
  assert.deepEqual(await contents(), original);
  const stamps = await identity();
  await start();
  assert.deepEqual(await identity(), stamps);
  assert.equal(await readFile(untouched, 'utf8'), 'permission fixture');
});
test('a managed file cannot be published through a redirected directory or traversal', async (t) => {
  const root = await directory(t),
    outside = await directory(t);
  await symlink(
    outside,
    path.join(root, 'plugin'),
    process.platform === 'win32' ? 'junction' : 'dir',
  );
  await assert.rejects(publishManagedFile(root, 'plugin/hooks/hook.js', 'fixture'));
  await assert.rejects(publishManagedFile(root, '../escape', 'fixture'));
  assert.deepEqual(await readdir(outside), []);
});
