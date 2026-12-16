import { execFile } from 'node:child_process';
import { constants } from 'node:fs';
import { open, unlink } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { z } from 'zod';
import {
  jobRecord,
  startProfileJob,
  refreshProfileJob,
  verifyMacInstallation,
  stopProfileJob,
  type ProfileJob,
} from './mac-profile-server.js';
import { deliveryFailure, deliveryStep, diagnosticFor } from './mac-delivery-failure.js';
import { atomicJson } from '../core/settings.js';
import type { DesktopSessionDelivery } from '../shared/desktop-session-delivery.js';
import { findMacCodex, macShortcutDirectory } from './codex-shortcut-mac.js';

const execute = promisify(execFile);
const setting = 'CODEX_APP_SERVER_WS_URL';
const settingReceipt = z
  .object({
    profile: z.string().min(1),
    url: z.string().startsWith('ws+unix://localhost/'),
  })
  .strict();
const managedProcess = z
  .object({
    pid: z.number().int().min(2).max(0x7fffffff),
    executable: z.string().refine(path.isAbsolute),
    profile: z.string().refine(path.isAbsolute),
    marker: z.uuid(),
    startedAt: z.string().regex(/^\d+:\d+$/),
  })
  .strict();
type ManagedProcess = z.infer<typeof managedProcess>;
const saved = settingReceipt.extend({
  previous: settingReceipt.optional(),
  managed: z.array(managedProcess).optional(),
  jobs: z.array(jobRecord).optional(),
});
export interface MacDeliveryHost {
  read(): Promise<string>;
  publish(url: string): Promise<void>;
  clear(): Promise<void>;
  chatgptRunning(): Promise<boolean>;
  start(
    profile: string,
    previous?: ProfileJob,
  ): Promise<{ url: string; managed?: ManagedProcess; job?: ProfileJob }>;
  refreshJob?(
    job: ProfileJob,
    url: string,
    stillSelected: () => Promise<boolean>,
  ): Promise<boolean>;
  stopJob?(job: ProfileJob): Promise<void>;
  stop(managed: ManagedProcess): Promise<void>;
}

const macDeliverySelector = {
  async read() {
    const [session, uid] = await Promise.all(
      ['managername', 'manageruid'].map((command) =>
        execute('/bin/launchctl', [command], { timeout: 3000 }),
      ),
    );
    if (session.stdout.trim() !== 'Aqua' || uid.stdout.trim() !== String(process.getuid!()))
      throw new Error('Expected the current macOS GUI login');
    try {
      return (
        await execute('/bin/launchctl', ['getenv', setting], { timeout: 3000 })
      ).stdout.trimEnd();
    } catch (error) {
      const failure = error as Error & { code?: number; stderr?: string };
      if (failure.code === 1 && !failure.stderr?.trim()) return '';
      throw error;
    }
  },
  async publish(url: string) {
    await execute('/bin/launchctl', ['setenv', setting, url], { timeout: 3000 });
  },
  async clear() {
    await execute('/bin/launchctl', ['unsetenv', setting], { timeout: 3000 });
  },
};

export function createMacDeliveryHost(appPath: string): MacDeliveryHost {
  const helper = path.join(appPath, 'build/assets/codex-mac-launcher');
  const processArgs = ({ pid, executable, profile, marker }: Omit<ManagedProcess, 'startedAt'>) => [
    String(pid),
    executable,
    profile,
    marker,
  ];
  async function stop(managed: ManagedProcess) {
    await execute(helper, ['--stop-delivery-process', ...processArgs(managed), managed.startedAt], {
      timeout: 10000,
    }).catch(() => {
      throw new Error('The managed delivery process has not confirmed exit');
    });
  }
  return {
    read: () => deliveryStep('readSetting', () => macDeliverySelector.read()),
    publish: (url) => deliveryStep('saveSetting', () => macDeliverySelector.publish(url)),
    clear: () => deliveryStep('saveSetting', () => macDeliverySelector.clear()),
    async chatgptRunning() {
      const { stdout } = await execute(helper, ['--chatgpt-running'], { timeout: 3000 });
      return z.enum(['running', 'closed']).parse(stdout.trim()) === 'running';
    },
    async start(profile, previous) {
      const install = await findMacCodex(true);
      if (!install) throw deliveryFailure('verifyInstall', 'INSTALLATION');
      await deliveryStep('verifyProfile', async () => {
        if ((await macShortcutDirectory(profile)) !== profile)
          throw deliveryFailure('verifyProfile', 'PROFILE_PATH');
        if (
          process.env.CODEX_SQLITE_HOME &&
          path.resolve(process.env.CODEX_SQLITE_HOME) !== profile
        )
          throw deliveryFailure('verifyProfile', 'DATABASE_LOCATION');
      });
      await verifyMacInstallation(install.desktop);
      return deliveryStep('startServer', () =>
        startProfileJob(install.desktop, profile, helper, previous),
      );
    },
    async refreshJob(job, url, stillSelected) {
      const install = await findMacCodex(true);
      if (!install || (await macShortcutDirectory(job.profile)) !== job.profile) return false;
      return refreshProfileJob(install.desktop, job, url, helper, stillSelected);
    },
    stopJob: (job) => deliveryStep('stopServer', () => stopProfileJob(job)),
    stop: (item) => deliveryStep('stopServer', () => stop(item)),
  };
}

export function createMacSessionDelivery(
  directory: string,
  selected: () => Promise<string | null>,
  host: MacDeliveryHost,
) {
  const file = path.join(directory, 'mac-session-delivery.json');
  async function transition(
    state: 'enabled' | 'ready',
    profile: string,
    selectorChanged: boolean,
  ): Promise<DesktopSessionDelivery> {
    // If live state is unavailable, retain restart guidance after a changed selector.
    const restart = selectorChanged && (await host.chatgptRunning().catch(() => true));
    return { state, scope: 'login', profile, ...(restart ? { restartRequired: true } : {}) };
  }
  async function receipt() {
    try {
      const handle = await open(
        file,
        constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
      );
      try {
        const info = await handle.stat();
        const uid = process.getuid?.();
        if (
          !info.isFile() ||
          (uid !== undefined && (info.uid !== uid || (info.mode & 0o077) !== 0))
        )
          throw new Error('The background delivery record is not private');
        return saved.parse(JSON.parse(await handle.readFile('utf8')));
      } finally {
        await handle.close();
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw error;
    }
  }
  let tail: Promise<unknown> = Promise.resolve();
  async function handle(
    action: 'status' | 'enable' | 'disable',
    expected?: string,
  ): Promise<DesktopSessionDelivery> {
    const record = await deliveryStep('readSetting', receipt);
    const current = await deliveryStep('readSetting', () => host.read());
    const prior = record?.previous?.url === current ? record.previous : record;
    if (action === 'disable' && prior && prior.profile === expected) {
      for (const job of record?.jobs ?? []) await host.stopJob!(job);
      for (const process of record?.managed ?? []) await host.stop(process);
      const changed = (await host.read()) === prior.url;
      if (changed) await host.clear();
      const remaining = await host.read();
      if (remaining === prior.url) throw deliveryFailure('saveSetting', 'SELECTOR_STILL_SET');
      await deliveryStep('saveSetting', () => unlink(file));
      if (remaining) return { state: 'conflict' };
      return transition('ready', prior.profile, changed);
    }
    if (current) {
      if (!prior || current !== prior.url) return { state: 'conflict' };
      if (action !== 'enable' || expected === prior.profile)
        return { state: 'enabled', scope: 'login', profile: prior.profile };
    }
    const profile = await deliveryStep('verifyProfile', selected);
    if (!profile)
      return {
        state: action === 'status' ? 'configuration-required' : 'unavailable',
      };
    if (action !== 'enable' || expected !== profile)
      return { state: 'ready', scope: 'login', profile };
    const previousJob = record?.jobs?.find((job) => job.profile === profile);
    const { url, managed: started, job } = await host.start(profile, previousJob);
    const jobs = [...(record?.jobs ?? []), ...(job && !previousJob ? [job] : [])];
    const managed = [...(record?.managed ?? []), ...(started ? [started] : [])];
    // Either side of an interrupted profile switch can still be disabled.
    let stillSelected: boolean;
    try {
      stillSelected = (await selected()) === profile && (await host.read()) === current;
      if (stillSelected) {
        await deliveryStep('saveSetting', () =>
          atomicJson(file, {
            profile,
            url,
            previous: current && prior ? { profile: prior.profile, url: prior.url } : undefined,
            managed,
            jobs,
          }),
        );
      }
    } catch (error) {
      if (job && !previousJob) await host.stopJob!(job);
      if (started) await host.stop(started);
      throw error;
    }
    if (!stillSelected) {
      if (job && !previousJob) await host.stopJob!(job);
      if (started) await host.stop(started);
      return handle('status');
    }
    await host.publish(url);
    if ((await host.read()) !== url) throw deliveryFailure('saveSetting', 'SELECTOR_CHANGED');
    if (current)
      await deliveryStep('saveSetting', () => atomicJson(file, { profile, url, managed, jobs }));
    return transition('enabled', profile, true);
  }
  function refresh() {
    const check = tail.then(async () => {
      const record = await receipt();
      const job = record?.jobs?.find((item) => item.profile === record.profile);
      if (!record || !job || !host.refreshJob || (await host.read()) !== record.url) return false;
      return host.refreshJob(job, record.url, async () => {
        const latest = await receipt();
        return (
          latest?.profile === job.profile &&
          latest.url === record.url &&
          latest.jobs?.some(
            (item) => item.profile === job.profile && item.marker === job.marker,
          ) === true &&
          (await host.read()) === record.url
        );
      });
    });
    tail = check.catch(() => {});
    return check;
  }
  const delivery = (action: 'status' | 'enable' | 'disable', expected?: string) => {
    const job = tail
      .then(() => handle(action, expected))
      .catch((error: unknown) => {
        const diagnostic = diagnosticFor(error);
        if (!diagnostic) throw error;
        return { state: 'unavailable' as const, diagnostic };
      });
    tail = job.catch(() => {});
    return job;
  };
  return Object.assign(delivery, { refresh });
}
