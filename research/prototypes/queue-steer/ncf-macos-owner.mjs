import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstat, realpath } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';

const execute = promisify(execFile);
const cli =
  '/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex';
const key = 'CODEX_APP_SERVER_WS_URL';

// The NCF settings owner calls enable only on explicit Apply, saves its receipt,
// and uses that receipt on disable. Importing this module has no side effects.
const macLoginEnvironment = {
  async read() {
    const [session, uid] = await Promise.all(
      ['managername', 'manageruid'].map((command) => execute('/bin/launchctl', [command])),
    );
    if (session.stdout.trim() !== 'Aqua' || uid.stdout.trim() !== String(process.getuid())) {
      throw new Error('Expected the current user’s macOS GUI login session');
    }
    try {
      return (await execute('/bin/launchctl', ['getenv', key])).stdout.trimEnd();
    } catch (error) {
      if (error.code === 1 && !error.stderr?.trim()) return '';
      throw error;
    }
  },
  async write(url) {
    await execute('/bin/launchctl', ['setenv', key, url]);
  },
  async clear() {
    await execute('/bin/launchctl', ['unsetenv', key]);
  },
};

async function requirePrivateDirectory(directory, uid, forbiddenBits) {
  const entry = await lstat(directory);
  if (
    !entry.isDirectory() ||
    entry.uid !== uid ||
    entry.mode & forbiddenBits ||
    (await realpath(directory)) !== directory
  )
    throw new Error('Unsafe control directory');
}

async function localEndpoint(profile, reportedPath) {
  const dir = path.join(profile, 'app-server-control');
  const socket = path.join(dir, 'app-server-control.sock');
  if (reportedPath !== socket) throw new Error('Daemon reported a different profile');
  const uid = process.getuid();
  await requirePrivateDirectory(dir, uid, 0o022);
  const alias = await lstat(socket);
  const target = await realpath(socket);
  if (alias.isSymbolicLink()) {
    const privateDir = path.join(await realpath('/tmp'), 'codex-daemon-' + uid);
    await requirePrivateDirectory(privateDir, uid, 0o077);
    const name = createHash('sha256').update(socket).digest('hex');
    if (target !== path.join(privateDir, name)) throw new Error('Unexpected daemon socket alias');
  } else if (target !== socket) throw new Error('Unexpected daemon socket path');
  const node = await lstat(target);
  if (alias.uid !== uid || node.uid !== uid || !node.isSocket() || node.mode & 0o077) {
    throw new Error('Unsafe daemon socket');
  }
  const url = new URL('ws+unix://localhost' + target + ':/rpc');
  if (url.pathname !== target + ':/rpc' || url.search || url.hash) {
    throw new Error('Socket path cannot be represented by this desktop build');
  }
  return url.href;
}

export async function enableMacOwner({
  profile,
  login = macLoginEnvironment,
  receipt,
  env = process.env,
}) {
  if (process.platform !== 'darwin' || !path.isAbsolute(profile))
    throw new Error('Expected a local Mac profile');
  const home = await realpath(profile);
  const current = await login.read();
  if (current && !(receipt?.owned && receipt.profile === home && receipt.url === current)) {
    // A previously configured endpoint may be in active use. Preserve it.
    return { status: 'existing-setting' };
  }
  const args = ['app-server', 'daemon', 'start'];
  const { stdout } = await execute(cli, args, {
    env: { ...env, CODEX_HOME: home },
    cwd: home,
    timeout: 30000,
  });
  const daemon = JSON.parse(stdout);
  if (
    !['alreadyRunning', 'started'].includes(daemon.status) ||
    !daemon.cliVersion ||
    daemon.cliVersion !== daemon.appServerVersion
  )
    throw new Error('Compatible daemon not ready');
  const url = await localEndpoint(home, daemon.socketPath);
  if ((current && url !== current) || (await login.read()) !== current)
    return { status: 'existing-setting' };
  if (!current) await login.write(url);
  if ((await login.read()) !== url) throw new Error('Endpoint publication unconfirmed');
  return {
    status: 'ready',
    daemonStatus: daemon.status,
    receipt: { owned: true, profile: home, url },
  };
}

export async function disableMacOwner({ login = macLoginEnvironment, receipt }) {
  if (!receipt?.owned || (await login.read()) !== receipt.url) return false;
  await login.clear();
  // Current GUI clients retain their existing connection until they quit.
  return true;
}
