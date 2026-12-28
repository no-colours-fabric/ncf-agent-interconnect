import { registerCliPath } from './cli-path.js';
import { nodeFailure } from '../integrations/claude-diagnostics.js';
import { errorCode } from '../integrations/diagnostic-codes.js';
import { observe, supportReport } from './support-report.js';
import type { McpSetupStatus } from '../shared/mcp-setup.js';
import type { DesktopSessionDelivery } from '../shared/desktop-session-delivery.js';
import { createMacDeliveryHost, createMacSessionDelivery } from './mac-session-delivery.js';
import {
  app,
  BrowserWindow,
  Menu,
  Tray,
  nativeImage,
  ipcMain,
  dialog,
  shell,
  clipboard,
} from 'electron';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import path from 'node:path';
import { mkdir, copyFile, appendFile } from 'node:fs/promises';
import { z } from 'zod';
import { traceCodex } from '../integrations/claude-diagnostics.js';
import { NodeService } from '../core/service.js';
import { inspectCodexSendHook } from '../core/codex-queue.js';
import { chatgptHookSettingsUrl } from '../shared/mcp-setup.js';
import { defaultMessageDisplayContext } from '../core/message-presentation.js';
import { wakeStockChat } from './codex-chat-wake.js';
import {
  macChatWake,
  macSetupConfigurations,
  runningMacCodexConfiguration,
  watchMacChatLaunches,
} from './codex-shortcut-mac.js';
import { StartupLifecycle } from './startup-lifecycle.js';
import { PairingApprovalWindow } from './pairing-approval-window.js';
import { LanSearchLifecycle } from './lan-search-lifecycle.js';
import { upgradeClientSettings } from '../core/mcp-setup.js';
import { createMcpSetupHandler } from './mcp-setup-ipc.js';
import {
  createApplicationDiscoveryHandler,
  createNativeDiscoveryFiles,
} from './application-discovery-ipc.js';
import { detectChatgptCompatibility } from './chatgpt-version.js';
import { watchMacChatgptInstallations } from './mac-chatgpt-installations.js';
import { watchWindowsChatgptInstallation } from './chatgpt-windows-installation-events.js';
import { isChatgptReleaseUrl } from '../shared/chatgpt-compatibility.js';
import { UiServiceAccess } from './ui-service-access.js';
import { hasCodexShortcutLaunchFlags } from '../shared/codex-shortcut.js';
import { pendingInstallationRestartNotice } from './installation-restart-notice.js';

const directory = path.dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(1);
const windowsSessionServiceCommand =
  process.platform === 'win32' && args.some((arg) => arg.startsWith('--chatgpt-service'));
const windowsShortcutLaunch = process.platform === 'win32' && hasCodexShortcutLaunchFlags(args);
const dataArg = args.indexOf('--data-dir');
const alternateUserData = dataArg >= 0 ? args[dataArg + 1] : undefined;
if (!windowsShortcutLaunch && !windowsSessionServiceCommand && alternateUserData)
  app.setPath('userData', path.resolve(alternateUserData));
app.setName('NCF Agent Interconnect');
const runningCodexConfiguration =
  process.platform === 'darwin' && !alternateUserData
    ? () =>
        runningMacCodexConfiguration(app.getAppPath(), app.getPath('home'), app.getPath('appData'))
    : undefined;
let window: BrowserWindow | null = null,
  tray: Tray | null = null,
  service: NodeService | null = null,
  quitting = false;
let trayRunning: boolean | undefined;
let opening: Promise<void> | null = null;
let pairingApprovalWindow: PairingApprovalWindow | undefined;
let acknowledgeInstallationRestart: (() => Promise<void>) | null = null;
let installationRestartRecording: Promise<void> | undefined;
const startup = new StartupLifecycle(showWindow);
const lanSearchLifecycle = new LanSearchLifecycle(async (isCurrent) => {
  const active = service,
    owner = window;
  await opening;
  if (
    !isCurrent() ||
    quitting ||
    !active?.running ||
    service !== active ||
    !owner ||
    window !== owner ||
    !isWindowVisible()
  )
    return;
  await active.userCall('startLanSearch', {});
});
function windowsDesktopDeliveryOptions() {
  return {
    userData: app.getPath('userData'),
    appExecutable: process.execPath,
    appPath: app.getAppPath(),
    appData: app.getPath('appData'),
    installed: app.isPackaged,
    alternateUserData: !!alternateUserData,
  };
}
if (windowsSessionServiceCommand) {
  if (
    !app.isPackaged ||
    args.length !== 1 ||
    !['--chatgpt-service', '--chatgpt-service-stop', '--chatgpt-service-disable'].includes(args[0])
  )
    app.exit(1);
  else
    void app
      .whenReady()
      .then(async () => {
        const native = await import('./desktop-session-delivery-windows.js');
        const options = windowsDesktopDeliveryOptions();
        const success =
          args[0] === '--chatgpt-service'
            ? await native.restoreWindowsDesktopSessionService(options)
            : await native.stopWindowsDesktopSessionService(
                options,
                args[0] === '--chatgpt-service-disable',
              );
        app.exit(success ? 0 : 20);
      })
      .catch(() => app.exit(20));
} else if (windowsShortcutLaunch) {
  // Shortcut arguments never start the hub or redirect to an alternate userData.
  if (!app.isPackaged) app.exit(1);
  else {
    void app
      .whenReady()
      .then(async () => {
        const { launchWindowsCodexFromArgs } = await import('./codex-shortcut-windows.js');
        const outcome = await launchWindowsCodexFromArgs(args, {
          userData: app.getPath('userData'),
          appExecutable: process.execPath,
          appPath: app.getAppPath(),
        });
        app.exit(outcome === 'launched' ? 0 : 1);
      })
      .catch(() => app.exit(1));
  }
} else if (!app.requestSingleInstanceLock()) app.quit();
else {
  app.on('second-instance', () => show());
  app.on('activate', () => show());
  app.on('window-all-closed', () => {});
  app.on('before-quit', (event) => {
    if (quitting) return;
    event.preventDefault();
    quitting = true;
    startup.stop();
    lanSearchLifecycle.close();
    pairingApprovalWindow?.close();
    void Promise.resolve(opening)
      .then(
        () => service?.close(),
        () => {},
      )
      .then(() => installationRestartRecording)
      .finally(() => {
        tray?.destroy();
        app.quit();
      });
  });
  void app
    .whenReady()
    .then(async () => {
      if (quitting) return;
      const data = app.getPath('userData');
      await mkdir(data, { recursive: true, mode: 0o700 });
      let recordUpgrade: (() => Promise<void>) | null = null;
      if (app.isPackaged) {
        acknowledgeInstallationRestart = await Promise.resolve()
          .then(async () => {
            const originalFs = createRequire(import.meta.url)(
              'original-fs',
            ) as typeof import('node:fs');
            recordUpgrade = await pendingInstallationRestartNotice(
              data,
              app.getAppPath(),
              originalFs.promises.stat,
              'client-upgrade',
            ).catch((error) => {
              nodeFailure(data, 'setup.upgrade.marker.failed', errorCode(error));
              return null;
            });
            return pendingInstallationRestartNotice(
              data,
              app.getAppPath(),
              originalFs.promises.stat,
            );
          })
          .catch(() => null);
      }
      if (quitting) return;
      const image = nativeImage
        .createFromPath(
          path.join(
            directory,
            process.platform === 'darwin' ? '../assets/trayTemplate.png' : '../assets/icon.png',
          ),
        )
        .resize({ width: 22, height: 22 });
      if (process.platform === 'darwin') image.setTemplateImage(true);
      tray = new Tray(image);
      tray.setToolTip('NCF Agent Interconnect — messaging node');
      service = new NodeService(data, {
        messageDisplayContext: () => defaultMessageDisplayContext(app.getSystemLocale()),
        runningCodexConfiguration,
        runningCodexConfigurations:
          process.platform === 'darwin' && !alternateUserData
            ? () =>
                macSetupConfigurations(
                  app.getAppPath(),
                  app.getPath('home'),
                  app.getPath('appData'),
                )
            : undefined,
        wakeCodexChat: alternateUserData
          ? undefined
          : process.platform === 'darwin'
            ? macChatWake(app.getAppPath(), app.getPath('home'), app.getPath('appData'))
            : ['win32', 'linux'].includes(process.platform)
              ? wakeStockChat
              : undefined,
        lanDiscovery: process.env.NCF_DISABLE_LAN_DISCOVERY === '1' ? undefined : {},
      });
      if (process.platform === 'win32' && app.isPackaged && !alternateUserData) {
        void import('./desktop-session-delivery-windows.js')
          .then(async (native) => {
            if (quitting) return;
            const options = windowsDesktopDeliveryOptions();
            const stopWatching = native.watchWindowsDesktopSessionLaunches(options, () =>
              service?.desktopChatGptLaunched(),
            );
            app.once('before-quit', stopWatching);
            await native.restoreWindowsDesktopSessionService(options);
          })
          .catch(() => {});
      }
      let presentationPending = false;
      service.on('change', () => {
        pairingApprovalWindow?.sync();
        if (presentationPending) return;
        presentationPending = true;
        setImmediate(() => {
          presentationPending = false;
          if (quitting) return;
          updateTray();
          window?.webContents.send('interconnect:change');
        });
      });
      await startup.start(
        () =>
          (opening = service!.open().then(async () => {
            if (!quitting && app.isPackaged && !alternateUserData && service?.running)
              await registerCliPath(data, app.getPath('home')).catch((error) =>
                nodeFailure(data, 'setup.cli.path.failed', errorCode(error)),
              );
            if (quitting || !recordUpgrade || !service?.running) return;
            const node = service;
            try {
              await upgradeClientSettings(
                {
                  stateDirectory: data,
                  instructions: (client) => node.clientInstructions(client),
                },
                (client, status, error) => {
                  if (status === 'failed' || status === 'conflict')
                    nodeFailure(data, 'setup.upgrade.' + client + '.' + status, errorCode(error));
                },
              );
              await recordUpgrade();
            } catch (error) {
              nodeFailure(data, 'setup.upgrade.marker.failed', errorCode(error));
            }
          })),
        () => {
          updateTray();
          setupIpc();
        },
        !process.argv.includes('--background') && !app.getLoginItemSettings().wasOpenedAtLogin,
      );
    })
    .catch(async (e) => {
      startup.stop();
      lanSearchLifecycle.close();
      if (quitting) return;
      quitting = true;
      const message = (e as Error).stack ?? String(e);
      await appendFile(
        path.join(app.getPath('userData'), 'startup-error.log'),
        message + '\n',
      ).catch(() => {});
      dialog.showErrorBox('NCF Agent Interconnect', (e as Error).message);
      app.quit();
    });
}
function updateTray(): void {
  if (quitting || !service || !tray) return;
  const running = service.running;
  const unread = service.store.totalUnread();
  tray.setToolTip(
    `NCF Agent Interconnect — ${running ? 'running' : 'stopped'}${unread ? `, new messages: ${unread}` : ''}`,
  );
  if (trayRunning === running) return;
  trayRunning = running;
  tray.setContextMenu(
    Menu.buildFromTemplate([
      { label: running ? 'Node running' : 'Node stopped', enabled: false },
      { label: 'Open app', click: () => show() },
      { label: 'Settings and MCP setup', click: () => show('settings') },
      {
        label: running ? 'Stop messaging' : 'Start messaging',
        click: () => {
          void service!
            .userCall(running ? 'stop' : 'start')
            .catch((e) => dialog.showErrorBox('Messaging node', (e as Error).message));
        },
      },
      { type: 'separator' },
      { label: 'Quit', click: () => app.quit() },
    ]),
  );
  tray.removeAllListeners('double-click');
  tray.on('double-click', () => show());
  if (process.platform === 'darwin') {
    tray.removeAllListeners('click');
    tray.on('click', () => show());
  }
}
function show(tab?: string): void {
  startup.requestOpen(tab);
}
function isWindowVisible(): boolean {
  return !!window && !window.isDestroyed() && window.isVisible() && !window.isMinimized();
}
function windowVisibilityChanged(): void {
  if (quitting) return;
  lanSearchLifecycle.setVisible(isWindowVisible());
  if (window && !window.isDestroyed()) window.webContents.send('interconnect:change');
}
function showWindow(tab?: string): void {
  if (quitting || !service) return;
  if (window && !window.isDestroyed()) {
    window.show();
    window.focus();
    if (tab) window.webContents.send('interconnect:navigate', tab);
    return;
  }
  window = new BrowserWindow({
    width: 1240,
    height: 820,
    minWidth: 900,
    minHeight: 620,
    title: 'NCF Agent Interconnect',
    backgroundColor: '#f5f7fa',
    show: false,
    webPreferences: {
      preload: path.join(directory, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webSecurity: true,
    },
  });
  const owner = window;
  const visibilityChanged = () => {
    if (window === owner) windowVisibilityChanged();
  };
  owner.on('show', visibilityChanged);
  owner.on('hide', visibilityChanged);
  owner.on('minimize', visibilityChanged);
  owner.on('restore', visibilityChanged);
  window.webContents.setWindowOpenHandler(({ url }) => {
    if (url === chatgptHookSettingsUrl || isChatgptReleaseUrl(url, process.platform))
      void shell.openExternal(url).catch(() => {});
    return { action: 'deny' };
  });
  window.webContents.on('will-navigate', (event) => event.preventDefault());
  window.on('close', (event) => {
    if (!quitting) {
      event.preventDefault();
      window?.hide();
    }
  });
  window.on('closed', () => {
    if (window !== owner) return;
    window = null;
    windowVisibilityChanged();
  });
  window.once('ready-to-show', () => {
    if (!quitting) window?.show();
  });
  void window.loadFile(path.join(directory, '../renderer/index.html'), { hash: tab ?? '' });
}
function setupIpc(): void {
  pairingApprovalWindow = new PairingApprovalWindow({
    preload: path.join(directory, 'preload.cjs'),
    renderer: path.join(directory, '../renderer/index.html'),
    next: () => (!quitting && service?.running ? service.network.approvalHost.next() : undefined),
    displayed: (id) => !!service?.running && service.network.approvalHost.displayed(id),
    decide: async (id, decision) => {
      if (service?.running) await service.network.approvalHost.decide(id, decision);
    },
  });
  pairingApprovalWindow.sync();
  const userData = app.getPath('userData');
  nodeFailure(userData, 'app.start.' + app.getVersion().toLowerCase());
  const access = new UiServiceAccess(
    () => service,
    () => quitting,
  );
  let refreshProfile: (() => Promise<boolean>) | undefined;
  const refreshDelivery = async () => {
    if (quitting || !refreshProfile) return;
    const diagnostics = path.join(userData, 'Integrations');
    try {
      if (await refreshProfile()) traceCodex(diagnostics, 'desktop.refresh-requested');
    } catch {
      traceCodex(diagnostics, 'desktop.refresh-failed');
    }
  };
  const mcpSetup = createMcpSetupHandler({
    onStatusFailure: (client, error) =>
      nodeFailure(userData, 'setup.mcpsetupstatus.' + client, errorCode(error)),
    runningCodexConfiguration,
    codexSendHookStatus: async (configuration) => {
      const status = await inspectCodexSendHook(
        configuration,
        access.current().codexSendCommand(),
        (reason) => traceCodex(path.join(userData, 'Integrations'), 'hook.probe-' + reason),
      );
      traceCodex(path.join(userData, 'Integrations'), 'hook.status-' + status);
      return status;
    },
    createDesktopDelivery:
      !app.isPackaged || alternateUserData
        ? undefined
        : process.platform === 'darwin'
          ? (selected) => {
              const delivery = createMacSessionDelivery(
                userData,
                selected,
                createMacDeliveryHost(app.getAppPath()),
              );
              refreshProfile = delivery.refresh;
              return delivery;
            }
          : process.platform === 'win32'
            ? (selected) => {
                const handler = import('./desktop-session-delivery-windows.js').then((native) =>
                  native.createWindowsDesktopSessionDeliveryHandler(
                    windowsDesktopDeliveryOptions(),
                    selected,
                  ),
                );
                return async (action, expected) => (await handler)(action, expected);
              }
            : undefined,
    instructions: (client) => access.current().clientInstructions(client),
    dialog,
    window: () => window,
    stateDirectory: userData,
    openPath: (filename) => shell.openPath(filename),
    codexShortcut: {
      platform: process.platform,
      installed: app.isPackaged,
      alternateUserData: !!alternateUserData,
      userData,
      appExecutable: process.execPath,
      appPath: app.getAppPath(),
      appData: app.getPath('appData'),
      home: app.getPath('home'),
      desktop: app.getPath('desktop'),
      boundProfiles: () => {
        const node = access.current();
        const profiles = node.settings.value.adapters;
        return node.store.list().flatMap(({ binding }) => {
          if (binding?.client !== 'Codex') return [];
          const profile = profiles.find(
            (item) =>
              item.id === binding.adapterId &&
              item.kind === 'codex-desktop' &&
              item.threadId === binding.chatId,
          );
          return [profile ?? {}];
        });
      },
      reveal: (filename) => shell.showItemInFolder(filename),
      dialog,
    },
  });
  if (process.platform === 'darwin' && !alternateUserData) {
    const stopWatching = watchMacChatLaunches(app.getAppPath(), () => {
      void refreshDelivery().then(() => {
        if (!quitting) service?.desktopChatGptLaunched();
      });
    });
    app.once('before-quit', stopWatching);
    void refreshDelivery();
  }
  const discoveryFiles = createNativeDiscoveryFiles();
  let detectedChatgpt: string | undefined;
  const applicationDiscovery = createApplicationDiscoveryHandler({
    files: discoveryFiles,
    chatgptCompatibility: async (installs) => {
      const result = await detectChatgptCompatibility(discoveryFiles, process.platform, installs);
      detectedChatgpt = result.version;
      return result;
    },
    watchChatgptInstallations:
      process.platform === 'darwin'
        ? (changed) =>
            watchMacChatgptInstallations(
              ['/Applications', path.join(app.getPath('home'), 'Applications')],
              changed,
            )
        : process.platform === 'win32'
          ? (changed) => ({
              update() {},
              close: watchWindowsChatgptInstallation(changed),
            })
          : undefined,
    onChatgptInstallationsChanged: () => {
      void refreshDelivery();
      if (!quitting && window && !window.isDestroyed())
        window.webContents.send('interconnect:application-discovery-change');
    },
    dialog,
    window: () => window,
    stateDirectory: userData,
  });
  app.once('before-quit', applicationDiscovery.close);
  ipcMain.handle('interconnect:call', async (event, method: unknown, raw: unknown) => {
    if (
      !window ||
      event.sender !== window.webContents ||
      event.senderFrame !== window.webContents.mainFrame ||
      typeof method !== 'string'
    )
      throw new Error('Invalid operation source');
    if (method === 'copyDiagnostics') {
      z.object({}).strict().parse(raw);
      const read = <T>(name: string, data: unknown) =>
        observe(async () => {
          const response = await mcpSetup(name, data, String(event.sender.id));
          return response.handled ? (response.result as T) : undefined;
        });
      const [setup, delivery] = await Promise.all([
        read<McpSetupStatus>('mcpSetupStatus', { client: 'codex' }),
        read<DesktopSessionDelivery>('desktopSessionDelivery', { action: 'status' }),
      ]);
      const report = supportReport(userData, {
        version: app.getVersion(),
        chatgpt: detectedChatgpt,
        setup,
        delivery,
        running: service?.running,
        adapters: await observe(async () => service?.adapters.states()),
      });
      await clipboard.writeText(report);
      return { copied: (await clipboard.readText()).replaceAll('\r\n', '\n') === report };
    }
    if (method === 'windowState') {
      access.current();
      z.object({}).strict().parse(raw);
      return {
        visible: isWindowVisible(),
        installationRestartPending: acknowledgeInstallationRestart !== null,
      };
    }
    if (method === 'acknowledgeInstallationRestart') {
      z.object({}).strict().parse(raw);
      const acknowledge = acknowledgeInstallationRestart;
      if (acknowledge) {
        installationRestartRecording ??= acknowledge().catch(() => {});
        await installationRestartRecording;
        acknowledgeInstallationRestart = null;
      }
      return { acknowledged: true };
    }
    const discoveryResult = await applicationDiscovery(method, raw, String(event.sender.id));
    if (discoveryResult.handled) return discoveryResult.result;
    const setupResult = await access
      .waitFor(() => mcpSetup(method, raw, String(event.sender.id)))
      .catch((error) => {
        const client = (raw as { client?: unknown })?.client;
        nodeFailure(
          userData,
          'setup.' + method.toLowerCase() + '.' + (typeof client === 'string' ? client : 'unknown'),
          errorCode(error),
        );
        throw error;
      });
    if (setupResult.handled) return setupResult.result;
    if (method === 'appVersion') return app.getVersion();
    if (method === 'copy') {
      const { text } = z.object({ text: z.string().max(100000) }).parse(raw);
      clipboard.writeText(text);
      return { copied: true };
    }
    if (method === 'loginState')
      return { supported: app.isPackaged, openAtLogin: app.getLoginItemSettings().openAtLogin };
    if (method === 'setLogin') {
      const { enabled } = z.object({ enabled: z.boolean() }).parse(raw);
      if (!app.isPackaged) throw new Error('Start at login is available after installing the app');
      app.setLoginItemSettings({ openAtLogin: enabled, args: ['--background'] });
      return { openAtLogin: app.getLoginItemSettings().openAtLogin };
    }
    if (method === 'pickExportFolder') {
      const exportWindow = window;
      const result = await access.waitFor(() =>
        dialog.showOpenDialog(exportWindow, {
          properties: ['openDirectory', 'createDirectory'],
        }),
      );
      if (result.canceled) return null;
      return access.current().userCall('exportRoots', { add: result.filePaths });
    }
    if (method === 'removeExportFolder') {
      const { folder } = z
        .object({ folder: z.string().min(1) })
        .strict()
        .parse(raw);
      return access.current().userCall('exportRoots', { remove: folder });
    }
    if (method === 'openAttachment' || method === 'saveAttachment') {
      const { messageId, fileId, direction } = z
        .object({
          messageId: z.uuid(),
          fileId: z.string().regex(/^[a-f0-9]{64}$/),
          direction: z.enum(['in', 'out']).optional(),
        })
        .parse(raw);
      const attachmentWindow = window;
      return access.current().withUserAttachment(
        messageId,
        fileId,
        async (file, local, assertCurrent) => {
          access.current();
          if (method === 'openAttachment') {
            assertCurrent();
            const error = await shell.openPath(local);
            if (error) throw new Error(error);
            return { opened: true };
          }
          const destination = await access.waitFor(() =>
            dialog.showSaveDialog(attachmentWindow, {
              defaultPath: file.name,
            }),
          );
          if (destination.filePath) {
            assertCurrent();
            await copyFile(local, destination.filePath);
          }
          return { saved: !!destination.filePath };
        },
        direction,
      );
    }
    if (
      ![
        'aionUiStatus',
        'aionUiInstructions',
        'aionUiPair',
        'aionUiCancelPair',
        'aionUiDisconnect',
        'snapshot',
        'startLanSearch',
        'stopLanSearch',
        'ackLanSearch',
        'history',
        'chatHistory',
        'instructions',
        'accessCode',
        'connectPeer',
        'removePeer',
        'requestPeerApproval',
        'peerApprovalProgress',
        'cancelPeerApproval',
        'registerAgent',
        'renameAgent',
        'clearAgents',
        'saveAttachmentLimit',
        'receivedAttachmentUsage',
        'removeReceivedAttachments',
        'saveNode',
        'stop',
        'start',
        'send',
      ].includes(method)
    )
      throw new Error('This operation is not allowed by the interface');
    if (method === 'startLanSearch' || method === 'stopLanSearch') {
      z.object({}).strict().parse(raw);
      lanSearchLifecycle.supersede();
    }
    return access
      .current()
      .userCall(method, raw, { requesterSession: String(event.sender.id) })
      .catch((error) => {
        nodeFailure(userData, 'ui.' + method.toLowerCase(), errorCode(error));
        throw error;
      });
  });
}
