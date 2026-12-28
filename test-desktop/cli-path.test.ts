import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { mkdtemp, rm, readFile, writeFile, symlink } from 'node:fs/promises';
import { registerShellPath } from '../desktop/main/cli-path.js';
import { publishNotifier } from '../desktop/core/notifier.js';

for (const shell of ['bash', 'zsh', 'fish', 'sh']) {
  test(
    'CLI PATH is stable on relaunch under ' + shell,
    { skip: process.platform === 'win32' },
    async (t) => {
      const home = await mkdtemp(path.join(tmpdir(), "NCF Dana's $home "));
      t.after(() => rm(home, { recursive: true, force: true }));
      const root = path.join(home, 'Integrations'),
        bin = path.join(root, 'bin');
      await publishNotifier(root);
      const file = path.join(
        home,
        shell === 'bash'
          ? '.bash_profile'
          : shell === 'zsh'
            ? '.zshrc'
            : shell === 'fish'
              ? '.config/fish/conf.d/ncfai.fish'
              : '.profile',
      );
      if (shell !== 'fish') await writeFile(file, '# user preference');
      await registerShellPath(home, bin, shell, {});
      const first = await readFile(file, 'utf8');
      assert.ok(first.includes('NCF Agent Interconnect CLI'));
      if (shell !== 'fish') assert.ok(first.startsWith('# user preference\n'));
      await registerShellPath(home, bin, shell, {});
      assert.equal(await readFile(file, 'utf8'), first);
      if (shell === 'fish' || (shell === 'zsh' && process.platform !== 'darwin')) return;
      const output = execFileSync(
        '/bin/' + shell,
        ['-c', '. "$NCF_TEST_FILE"; . "$NCF_TEST_FILE"; command -v ncfai; echo "$PATH"'],
        { env: { HOME: home, NCF_TEST_FILE: file, PATH: '/usr/bin:/bin' }, encoding: 'utf8' },
      );
      assert.deepEqual(output.trim().split('\n'), [
        path.join(bin, 'ncfai'),
        '/usr/bin:/bin:' + bin,
      ]);
    },
  );
}
test(
  'CLI update will not follow a shell profile symlink',
  { skip: process.platform === 'win32' },
  async (t) => {
    const home = await mkdtemp(path.join(tmpdir(), 'ncf-path-'));
    t.after(() => rm(home, { recursive: true, force: true }));
    const file = path.join(home, 'other');
    await writeFile(file, 'original');
    await symlink(file, path.join(home, '.profile'));
    await assert.rejects(registerShellPath(home, path.join(home, 'bin'), 'sh', {}));
    assert.equal(await readFile(file, 'utf8'), 'original');
  },
);
