import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { lstat, mkdir, open, readFile, unlink, writeFile } from 'node:fs/promises';
import { constants } from 'node:fs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { z } from 'zod';
import { macControlSocket, macProfileSocketName, verifyMacServer } from '../core/codex-queue.js';
import { macShortcutDirectory } from './codex-shortcut-mac.js';
import { deliveryFailure, deliveryStep } from './mac-delivery-failure.js';

const execute = promisify(execFile);
export const jobRecord = z
  .object({ profile: z.string().refine(path.isAbsolute), marker: z.uuid() })
  .strict();
export type ProfileJob = z.infer<typeof jobRecord>;
const label = (job: ProfileJob) => 'com.nocoloursfabric.chat-delivery.' + job.marker;
const domain = () => 'gui/' + process.getuid!();
const control = (profile: string) => path.join(profile, 'app-server-control');
const file = (job: ProfileJob) => path.join(control(job.profile), 'ncf-desktop.plist');
const xml = (s: string) =>
  s.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');

// launchd evaluates the signed package's manifest on every fresh process launch.
// A running process remains attached to its original executable across an app update.
const startPackage = [
  'set -eu',
  'umask 077',
  'unset CODEX_SQLITE_HOME CODEX_CLI_PATH CODEX_APP_SERVER_WS_URL CODEX_APP_SERVER_USE_LOCAL_DAEMON',
  'app="$1"; pkg="$app/Contents/Resources/codex-cli"',
  '/usr/bin/codesign --verify --strict -R=\'anchor apple generic and certificate leaf[subject.OU] = "2DC432GLL2"\' "$app"',
  'rel=$(/usr/bin/plutil -extract entrypoint raw -o - "$pkg/codex-package.json")',
  'case "$rel" in ""|/*|../*|*/../*|*/..) exit 65;; esac',
  'entry=$(/bin/realpath "$pkg/$rel")',
  'case "$entry" in "$pkg"/*) ;; *) exit 65;; esac',
  'exec "$entry" app-server --listen "unix://$2"',
].join('\n');

function jobDefinition(job: ProfileJob, desktop: string) {
  const args = [
    '/bin/sh',
    '-c',
    startPackage,
    'ncf-profile-server',
    desktop,
    path.join(control(job.profile), macProfileSocketName),
  ];
  return (
    '<?xml version="1.0" encoding="UTF-8"?><plist version="1.0"><dict>' +
    '<key>Label</key><string>' +
    label(job) +
    '</string><key>ProgramArguments</key><array>' +
    args.map((s) => '<string>' + xml(s) + '</string>').join('') +
    '</array><key>EnvironmentVariables</key><dict><key>CODEX_HOME</key><string>' +
    xml(job.profile) +
    '</string><key>NCF_MAC_DELIVERY_OWNER</key><string>' +
    job.marker +
    '</string></dict><key>WorkingDirectory</key><string>' +
    xml(job.profile) +
    '</string><key>RunAtLoad</key><true/><key>KeepAlive</key><true/>' +
    '<key>ThrottleInterval</key><integer>10</integer><key>Umask</key><integer>63</integer></dict></plist>'
  );
}

export async function verifyMacInstallation(desktop: string) {
  await deliveryStep('verifyInstall', () =>
    execute(
      '/usr/bin/codesign',
      [
        '--verify',
        '--strict',
        '-R=anchor apple generic and certificate leaf[subject.OU] = "2DC432GLL2"',
        desktop,
      ],
      { timeout: 20000 },
    ),
  );
}

async function launchctl(args: string[]) {
  return execute('/bin/launchctl', args, { timeout: 10000, maxBuffer: 256 * 1024 });
}

async function jobStatus(job: ProfileJob) {
  try {
    const result = await launchctl(['print', domain() + '/' + label(job)]);
    // Never return launchd output: it can contain inherited environment variables.
    const configPath = /^\s*path = (.+)$/m.exec(result.stdout)?.[1]?.trim();
    if (configPath !== file(job)) throw deliveryFailure('verifyOwner', 'JOB_PATH');
    return {
      pid: Number(/^\s*pid = (\d+)$/m.exec(result.stdout)?.[1]),
      exit: /^\s*last exit code = (\d+)$/m.exec(result.stdout)?.[1],
    };
  } catch (e) {
    if (Number((e as NodeJS.ErrnoException).code) === 113) return null;
    throw e;
  }
}

async function readDefinition(profile: string) {
  const filename = path.join(control(profile), 'ncf-desktop.plist');
  let handle;
  try {
    handle = await open(filename, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw error;
  }
  try {
    const st = await handle.stat();
    if (
      !st.isFile() ||
      st.uid !== process.getuid!() ||
      st.mode & 0o077 ||
      st.nlink !== 1 ||
      st.size > 32768
    )
      throw deliveryFailure('verifyOwner', 'JOB_FILE');
    const contents = await handle.readFile('utf8');
    const marker = /<key>NCF_MAC_DELIVERY_OWNER<\/key><string>([a-f0-9-]+)<\/string>/.exec(
      contents,
    )?.[1];
    const job = jobRecord.safeParse({ profile, marker });
    if (!job.success) throw deliveryFailure('verifyOwner', 'JOB_FILE');
    return { job: job.data, contents };
  } finally {
    await handle.close();
  }
}

export async function stopProfileJob(job: ProfileJob) {
  const directory = control(job.profile);
  if ((await macShortcutDirectory(directory)) !== directory)
    throw deliveryFailure('verifyOwner', 'PROFILE');
  const saved = await readDefinition(job.profile);
  if (saved && saved.job.marker !== job.marker) throw deliveryFailure('verifyOwner', 'JOB_FILE');
  if (await jobStatus(job)) {
    if (!saved) throw deliveryFailure('verifyOwner', 'JOB_FILE');
    await launchctl(['bootout', domain() + '/' + label(job)]);
    const deadline = Date.now() + 10000;
    while (await jobStatus(job)) {
      if (Date.now() >= deadline) throw deliveryFailure('stopServer', 'EXIT_TIMEOUT');
      await delay(75);
    }
  }
  if (saved) await unlink(file(job));
}

export async function startProfileJob(
  desktop: string,
  profile: string,
  helper: string,
  previous?: ProfileJob,
) {
  const directory = control(profile);
  await mkdir(directory, { mode: 0o700, recursive: true });
  if ((await macShortcutDirectory(directory)) !== directory)
    throw deliveryFailure('verifyOwner', 'PROFILE');
  const alias = path.join(directory, macProfileSocketName);
  const saved = await readDefinition(profile);
  const job = saved?.job ?? previous ?? { profile, marker: randomUUID() };
  if (previous && previous.marker !== job.marker) throw deliveryFailure('verifyOwner', 'JOB_FILE');
  const definition = jobDefinition(job, desktop);
  const created = !saved;
  if (saved) {
    if (saved.contents !== definition) throw deliveryFailure('verifyOwner', 'JOB_FILE');
  } else {
    const existing = await lstat(alias).catch((e: NodeJS.ErrnoException) => {
      if (e.code !== 'ENOENT') throw e;
    });
    if (existing) throw deliveryFailure('verifyOwner', 'SOCKET_IN_USE');
    await writeFile(file(job), definition, { flag: 'wx', mode: 0o600 });
  }
  try {
    if (!(await jobStatus(job))) await launchctl(['bootstrap', domain(), file(job)]);
    const deadline = Date.now() + 15000;
    let socket: string | undefined;
    do {
      const live = await jobStatus(job);
      if (live?.exit && live.exit !== '0' && !live.pid)
        throw deliveryFailure('startServer', 'EXIT_' + live.exit);
      if (live && live.pid > 0) {
        try {
          socket = await macControlSocket(profile, macProfileSocketName);
        } catch (e) {
          if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
        }
        if (socket) {
          await deliveryStep('verifyOwner', () =>
            execute(
              helper,
              [
                '--verify-profile-listener',
                String(live!.pid),
                desktop,
                profile,
                job.marker,
                socket!,
              ],
              { timeout: 3000 },
            ),
          );
          await deliveryStep('connectServer', () => verifyMacServer(profile, socket!));
          const url = new URL('ws+unix://localhost' + socket + ':/rpc');
          if (url.pathname !== socket + ':/rpc' || url.search || url.hash)
            throw deliveryFailure('connectServer', 'SOCKET_URL');
          return { url: url.href, job };
        }
      }
      await delay(100);
    } while (Date.now() < deadline);
    throw deliveryFailure('startServer', 'SOCKET_TIMEOUT');
  } catch (e) {
    if (created) await stopProfileJob(job);
    throw e;
  }
}

// A launchd job survives replacement of ChatGPT.app. Its KeepAlive policy will
// re-read the signed package manifest after the current server finishes its turns.
export async function refreshProfileJob(
  desktop: string,
  job: ProfileJob,
  url: string,
  helper: string,
  stillSelected: () => Promise<boolean>,
) {
  const saved = await readDefinition(job.profile);
  if (!saved || saved.contents !== jobDefinition(job, desktop)) return false;
  const live = await jobStatus(job);
  if (!live || !(live.pid > 1)) return false;
  const socket = await macControlSocket(job.profile, macProfileSocketName);
  if (url !== 'ws+unix://localhost' + socket + ':/rpc') return false;
  const args = [
    '--refresh-profile-listener',
    String(live.pid),
    desktop,
    job.profile,
    job.marker,
    socket,
  ];
  const start = (await execute(helper, [...args, 'inspect'], { timeout: 3000 })).stdout.trim();
  if (!/^\d+:\d+$/.test(start)) return false;
  const installed = async () => {
    const manifest = path.join(desktop, 'Contents/Resources/codex-cli/codex-package.json');
    return JSON.parse(await readFile(manifest, 'utf8')).version as unknown;
  };
  const expected = await installed();
  if (typeof expected !== 'string' || !/^\d+\.\d+\.\d+(?:[-+][.a-zA-Z0-9-]+)?$/.test(expected))
    return false;
  const current = await verifyMacServer(job.profile, socket);
  if (!current || current === expected) return false;
  await verifyMacInstallation(desktop);
  if (
    (await installed()) !== expected ||
    (await jobStatus(job))?.pid !== live.pid ||
    !(await stillSelected())
  )
    return false;
  await execute(helper, [...args, start], { timeout: 3000 });
  return true;
}
