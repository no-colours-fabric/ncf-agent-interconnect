import * as asar from '@electron/asar';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';

const pkg = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'));
const targetArch = process.argv.find((arg) => arg.startsWith('--arch='))?.slice(7) ?? process.arch;
assert.ok(['arm64', 'x64'].includes(targetArch), 'Supported package architecture');
const release = new URL('../release/', import.meta.url),
  base = new URL(
    process.platform === 'darwin'
      ? `${targetArch === 'x64' ? 'mac' : 'mac-' + targetArch}/NCF Agent Interconnect.app/Contents/`
      : process.platform === 'win32'
        ? targetArch === 'arm64'
          ? 'win-arm64-unpacked/'
          : 'win-unpacked/'
        : 'linux-unpacked/',
    release,
  );
const { fileURLToPath } = await import('node:url');
const archive = fileURLToPath(
  new URL(process.platform === 'darwin' ? 'Resources/app.asar' : 'resources/app.asar', base),
);
const executable = fileURLToPath(
  new URL(
    process.platform === 'darwin'
      ? 'MacOS/NCF Agent Interconnect'
      : process.platform === 'win32'
        ? 'NCF Agent Interconnect.exe'
        : 'ncf-agent-interconnect',
    base,
  ),
);
const entries = asar.listPackage(archive).map((entry) => entry.replaceAll('\\', '/'));
if (process.platform === 'darwin') {
  assert.ok(entries.includes('/build/integrations/codex-shortcut-bridge.js'));
  const launcher = asar.extractFile(archive, 'build/assets/codex-mac-launcher');
  assert.equal(
    launcher.readUInt32BE(0),
    0xcafebabe,
    'Mac shortcut launcher contains a fat Mach-O binary',
  );
  assert.equal(launcher.readUInt32BE(4), 2, 'Mac shortcut launcher contains both architectures');
}
if (process.platform === 'win32') {
  const bridge = 'build/integrations/codex-windows-bridge.cjs';
  assert.ok(entries.includes('/' + bridge), 'Windows Codex bridge is packaged');
  assert.notEqual(
    asar.statFile(archive, path.normalize(bridge)).unpacked,
    true,
    'Bridge runs from its own ASAR',
  );
  assert.ok(entries.includes('/node_modules/ws/package.json'), 'Bridge can load bundled ws');
  assert.ok(
    entries.includes('/build/integrations/codex-windows-service.cjs'),
    'Standalone Windows service is packaged',
  );
  assert.ok(
    entries.includes('/build/main/desktop-session-delivery-windows.js'),
    'Windows service setup is packaged',
  );
  for (const filename of ['codex-stdio-shim.exe', 'codex-console-stop.exe', 'codex-win-pipe.exe']) {
    const filenameInPackage = 'build/assets/' + filename;
    assert.equal(asar.statFile(archive, path.normalize(filenameInPackage)).unpacked, true);
    const binary = await readFile(
      fileURLToPath(new URL('resources/app.asar.unpacked/' + filenameInPackage, base)),
    );
    assert.equal(binary.subarray(0, 2).toString('ascii'), 'MZ');
    const peHeader = binary.readUInt32LE(0x3c);
    assert.equal(binary.toString('ascii', peHeader, peHeader + 4), 'PE\0\0');
    assert.equal(binary.readUInt16LE(peHeader + 4), 0x8664, 'Windows shortcut helpers are x64');
  }
  const helper = fileURLToPath(
    new URL('resources/app.asar.unpacked/build/assets/codex-win-socket.exe', base),
  );
  assert.equal((await readFile(helper)).subarray(0, 2).toString('ascii'), 'MZ');
  const missingSocket = path.join(
    os.tmpdir(),
    randomUUID(),
    'app-server-control',
    'app-server-control.sock',
  );
  const probe = spawnSync(helper, [missingSocket], {
    timeout: 5000,
    windowsHide: true,
    encoding: 'utf8',
  });
  assert.ifError(probe.error);
  assert.ok(
    probe.status && probe.stdout.length === 0,
    'Rejects an unavailable Windows Codex socket',
  );
}
assert.ok(entries.includes('/build/integrations/opencode.js'));
assert.ok(entries.includes('/build/integrations/opencode-v2.js'));
assert.ok(entries.includes('/build/core/opencode-v2-adapter.js'));
assert.ok(entries.includes('/build/core/opencode-v2-auth.js'));
assert.ok(entries.includes('/build/integrations/aionui.js'));
assert.ok(entries.includes('/build/integrations/cursor.js'));
assert.ok(entries.includes('/build/integrations/cursor-hook.js'));
assert.ok(entries.includes('/build/main/preload.cjs'));
assert.ok(entries.includes('/build/renderer/index.html'));
assert.ok(entries.includes('/build/integrations/claude-code.js'));
for (const name of ['claude-native-content', 'claude-native-incoming', 'claude-native-plugin'])
  assert.ok(entries.includes('/build/core/' + name + '.js'));
assert.ok(entries.includes('/build/core/client-contexts.js'));
assert.ok(entries.includes('/node_modules/fast-srp-hap/LICENSE'));
assert.ok(!entries.includes('/build/core/store.js'));
assert.ok(!entries.some((entry) => /^\/(src|test-desktop|\.local)\//.test(entry)));
assert.equal(JSON.parse(asar.extractFile(archive, 'package.json').toString()).version, pkg.version);
async function sourceRevision() {
  const git = spawnSync('git', ['rev-parse', 'HEAD'], {
    cwd: fileURLToPath(new URL('..', import.meta.url)),
    encoding: 'utf8',
    windowsHide: true,
  });
  const archived = (await readFile(new URL('../SOURCE_REVISION', import.meta.url), 'utf8')).trim();
  const revision =
    process.env.GITHUB_SHA ??
    process.env.NCF_SOURCE_REVISION ??
    (/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i.test(archived)
      ? archived
      : git.status === 0
        ? git.stdout.trim()
        : null);
  if (revision && !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i.test(revision))
    throw new Error('Invalid source revision');
  return revision;
}
if (process.platform === 'darwin') {
  const architecture = spawnSync('lipo', ['-archs', executable], { encoding: 'utf8' });
  if (architecture.error) throw architecture.error;
  assert.equal(architecture.status, 0, 'Read packaged Mach-O architecture');
  assert.equal(architecture.stdout.trim(), targetArch === 'x64' ? 'x86_64' : 'arm64');
}
if (targetArch !== process.arch) {
  assert.equal(process.platform, 'darwin', 'Cross-architecture packaging is supported on macOS');
  const report = {
    version: pkg.version,
    sourceRevision: await sourceRevision(),
    platform: process.platform,
    arch: targetArch,
    hostArch: process.arch,
    packageLayout: true,
    executableArchitecture: true,
    runtimeExecuted: false,
    note: 'Packaged on macOS; this architecture was not run on target hardware.',
  };
  await writeFile(
    new URL(`verification-${targetArch}.json`, release),
    JSON.stringify(report, null, 2) + '\n',
  );
  console.log(JSON.stringify(report));
  process.exit(0);
}
const temporary = await mkdtemp(path.join(os.tmpdir(), 'interconnect-package-'));
try {
  const extracted = path.join(temporary, 'application');
  asar.extractAll(archive, extracted);
  const worker = path.join(extracted, 'verify-installed.mjs');
  await writeFile(
    path.join(extracted, 'verify-codex-package.mjs'),
    await readFile(new URL('verify-codex-package.mjs', import.meta.url)),
  );
  await writeFile(
    worker,
    `
import assert from 'node:assert/strict';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { readFile, mkdir } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import os from 'node:os';
import { syncBuiltinESMExports } from 'node:module';
os.networkInterfaces = () => ({ loopback: [{ address: '127.0.0.1', netmask: '255.0.0.0', family: 'IPv4', mac: '00:00:00:00:00:00', internal: true, cidr: '127.0.0.1/8' }] });
syncBuiltinESMExports();
import { NodeService } from './build/core/service.js';
import { verifyCodexPackage } from './verify-codex-package.mjs';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
const directory = path.resolve('../isolated-data'), service = new NodeService(directory), clients = [];
let host, cursorService, v2Cleanup, guard; const prompts = [];
try {
  assert.ok(process.versions.electron, 'Use the runtime shipped in the package');
  await service.open();
  const instructions = await service.userCall('instructions', { client: 'opencode' });
  const config = JSON.parse(instructions.configuration), plugin = await import(config.plugin[0]);
  assert.ok(config.plugin[0].includes('/isolated-data/Integrations/'));
  assert.ok(!config.plugin[0].includes(process.cwd()));
  const workspace = path.join(directory, 'workspace');
  host = await plugin.NCFAgentInterconnect({ directory: workspace, client: { session: {
    get: async options => ({ data: { id: options.path.id, directory: workspace } }),
    status: async () => ({ data: {} }),
    promptAsync: async options => { prompts.push({ id: options.path.id, text: options.body.parts[0].text }); return {}; }
  } } });
  const connectClient = async name => {
    const client = new Client({ name, version: 'package-verification' });
    await client.connect(new StreamableHTTPClientTransport(new URL(service.snapshot().mcpUrl), { requestInit: { headers: { authorization: 'Bearer ' + service.settings.value.localToken } } }));
    clients.push(client); return client;
  };
  const manual = await connectClient('Generic MCP'), opencode = await connectClient('opencode');
  const tools = await opencode.listTools(), schema = tools.tools.find(tool => tool.name === 'agent_connect').inputSchema;
  const sendSchema = tools.tools.find(tool => tool.name === 'agent_send').inputSchema;
  assert.ok(opencode.getInstructions().includes('Reply-To')); assert.ok(opencode.getInstructions().includes('agent_send'));
  assert.ok(sendSchema.properties.replyRef);
  assert.ok(opencode.getInstructions().includes('ncfai notify'));
  const cli = (await manual.callTool({ name: 'node_status', arguments: {} })).structuredContent.cli;
  assert.equal(cli.path, path.join(directory, 'Integrations', process.platform === 'win32' ? 'ncfai.cmd' : 'ncfai'));
  assert.ok((await readFile(cli.path)).length);
  assert.ok(cli.compact.usage.includes('ncfai compact'));
  assert.ok(schema.required.includes('nickname'));
  const wrong = await manual.callTool({name:'agent_connect',arguments:{name:'Incorrect'}});
  assert.equal(wrong.structuredContent.status,'invalid_arguments');
  assert.equal(wrong.structuredContent.executed,false);
  assert.ok(wrong.content[0].text.includes('nickname'));
  const help = await manual.callTool({name:'node_status',arguments:{tool:'agent_connect'}});
  assert.ok(help.structuredContent.examples[0].includes('nickname'));
  const cliBin = path.join(directory,'Integrations','bin');
  const launcher = path.join(cliBin,path.basename(cli.path));
  assert.ok((await readFile(launcher)).length);
  const smoke = await new Promise((resolve,reject)=>{
    const proc=spawn(process.platform==='win32'?process.env.ComSpec:launcher,process.platform==='win32'?['/d','/c','ncfai.cmd compact']:['compact'],{cwd:cliBin,windowsHide:true,timeout:15000});
    let output='';
    proc.stdout.on('data',x=>{output+=x});
    proc.on('error',reject);
    proc.on('close',code=>resolve({code,output}));
  });
  assert.equal(smoke.code,1);
  const badCli=JSON.parse(smoke.output);
  assert.equal(badCli.executed,false);
  assert.ok(badCli.example.includes('ncfai compact --agent'));
  assert.ok((await readFile(path.join(directory, 'Integrations', 'ncfai.mjs'))).length);
  assert.deepEqual(tools.tools.map(tool => tool.name).sort(), [
    'agent_clear_history', 'agent_compact', 'agent_connect', 'agent_disconnect', 'agent_history',
    'agent_read', 'agent_rename', 'agent_send', 'agents_list', 'attachment_receive', 'attachment_stage',
    'connection_events', 'node_peers', 'node_status',
  ]);
  assert.ok(tools.tools.find(tool => tool.name === 'agent_clear_history').inputSchema.properties.operationId);
  for (const tool of tools.tools) assert.equal(tool.annotations.destructiveHint, ['agent_connect', 'agent_clear_history'].includes(tool.name));
  for (const removed of ['client', 'chatId', 'adapterId', 'codexTarget']) assert.ok(!(removed in schema.properties));
  const first = (await manual.callTool({ name: 'agent_connect', arguments: { nickname: 'Package sender' } })).structuredContent;
  assert.equal(first.status, 'connected'); assert.equal(first.delivery.automatic, false);
  const output = { args: { nickname: 'Package recipient' } };
  await host['tool.execute.before']({ tool: 'ncf_agent_interconnect_agent_connect', sessionID: 'ses_packaged' }, output);
  const second = (await opencode.callTool({ name: 'agent_connect', arguments: output.args })).structuredContent;
  assert.equal(second.status, 'connected'); assert.equal(second.delivery.automatic, true);
  const missingAddress = await manual.callTool({ name: 'agent_send', arguments: { recipientNickname: 'Package recipient', text: 'Missing explicit node' } });
  assert.equal(missingAddress.isError, true); assert.equal(missingAddress.structuredContent.status,'invalid_arguments');
  assert.equal(missingAddress.structuredContent.executed,false);
  assert.ok(missingAddress.content[0].text.includes('agent_send('));
  const unsigned = await manual.callTool({name:'agent_send',arguments:{recipientNode:service.settings.value.nodeId,recipientNickname:'Package recipient',text:'No sender proof'}});
  assert.equal(unsigned.structuredContent.status,'send_chat_unverified');
  const message = await service.send({ connectionId: first.binding.connectionId, recipientNode: service.settings.value.nodeId, recipientNickname: 'Package recipient', text: 'The package runs without source files' });
  assert.equal(message.accepted, true); assert.equal(message.recipientNode, service.settings.value.nodeId); assert.ok(!('sent' in message));
  const deadline = Date.now() + 5000;
  while (service.store.dispatchState(message.id)?.state !== 'admitted') { if (Date.now() > deadline) throw new Error('Packaged integration did not deliver'); await new Promise(resolve => setTimeout(resolve, 10)); }
  assert.equal(prompts.length, 1); assert.equal(prompts[0].id, 'ses_packaged');
  const replyRef = prompts[0].text.match(/replyRef="(r0[0-9a-z]{4,10})"/)[1];
  const packagedLines = prompts[0].text.split(String.fromCharCode(10));
  assert.deepEqual(packagedLines.slice(0, 2), ['**Incoming NCF Agent Interconnect**', 'From: "Package sender"']);
  assert.match(packagedLines[2], /^Sent: .+$/); assert.match(packagedLines[3], /^Delivered: .+$/);
  assert.equal(packagedLines.slice(4).join(String.fromCharCode(10)), ['', 'The package runs without source files', '', 'Reply-To "Package sender": ' + replyRef, 'Use agent_send(replyRef="' + replyRef + '", text) to reply.'].join(String.fromCharCode(10))); assert.ok(!prompts[0].text.includes(second.binding.connectionId));
  const replyCall = {args:{replyRef,text:'Packaged compact reply'}};
  await host['tool.execute.before']({tool:'ncf_agent_interconnect_agent_send',sessionID:'ses_packaged'},replyCall);
  const reply = await opencode.callTool({name:'agent_send',arguments:replyCall.args});
  assert.ok(!reply.isError); const replyEnvelope = service.store.get(reply.structuredContent.id, 'out').envelope;
  assert.equal(replyEnvelope.toNode, service.settings.value.nodeId); assert.equal(replyEnvelope.toNickname, 'Package sender'); assert.equal(replyEnvelope.replyTo, null);
  while (service.snapshot().agents.find(agent => agent.nickname === 'Package recipient').unread) { if (Date.now() > deadline) throw new Error('Delivered message still unread'); await new Promise(resolve => setTimeout(resolve, 10)); } assert.deepEqual(service.snapshot().peers, []);
  assert.ok((await readFile(path.join(directory, 'Integrations/opencode.js'), 'utf8')).includes('tool.execute.before'));
  await host.event({ event: { type: 'server.instance.disposed' } });
  let releaseSessionApi;
  const sessionApiReady = new Promise(resolve => { releaseSessionApi = resolve; });
  const restartingHost = plugin.NCFAgentInterconnect({ directory: workspace, client: { session: {
    get: async options => { await sessionApiReady; return { data: { id: options.path.id, directory: workspace } }; },
    status: async () => ({ data: {} }),
    promptAsync: async options => { prompts.push({ id: options.path.id, text: options.body.parts[0].text }); return {}; }
  } } });
  let startupTimer;
  const hooksReady = await Promise.race([
    restartingHost.then(() => true),
    new Promise(resolve => { startupTimer = setTimeout(() => resolve(false), 2000); })
  ]);
  releaseSessionApi(); clearTimeout(startupTimer); host = await restartingHost;
  assert.equal(hooksReady, true, 'Packaged plugin startup must not wait for its host session API');
  const restored = await service.send({ connectionId: first.binding.connectionId, recipientNode: service.settings.value.nodeId, recipientNickname: 'Package recipient', text: 'After cold host restart without UI or connect tools' });
  const recoveryDeadline = Date.now() + 6000;
  while (service.store.get(restored.id, 'in')?.state !== 'processed') { if (Date.now() > recoveryDeadline) throw new Error('Packaged host did not restore the saved chat'); await new Promise(resolve => setTimeout(resolve, 10)); }
  assert.deepEqual(service.store.assertOwner(second.binding.connectionId).binding, second.binding);
  assert.equal(prompts.length, 2); assert.equal(prompts[1].id, 'ses_packaged');

  // The control runner may be extracted; Cursor's service and helpers must use the original ASAR.
  const packagedArchive = ${JSON.stringify(archive)};
  const ownedCore = await import(pathToFileURL(path.join(packagedArchive, 'build/core/service.js')).href);
  cursorService = new ownedCore.NodeService(path.join(directory, 'cursor-owned-node'));
  await cursorService.open();
  const cursorNodeFile = path.join(cursorService.directory, 'Integrations', 'node.json');
  const cursorInstructions = cursorService.clientInstructions('cursor');
  const aionInstructions = cursorService.clientInstructions('aionui');
  const cursorConfig = JSON.parse(cursorInstructions.configuration).mcpServers.ncf_agent_interconnect;
  const cursorBridge = path.join(packagedArchive, 'build/integrations/cursor.js');
  const cursorHook = path.join(packagedArchive, 'build/integrations/cursor-hook.js');
  const expectedCursorEnvironment = {
    ELECTRON_RUN_AS_NODE: '1',
    AIONUI_BASE_URL: '$' + '{env:AIONUI_BASE_URL}',
    AIONUI_USER_ID: '$' + '{env:AIONUI_USER_ID}',
    AIONUI_CONVERSATION_ID: '$' + '{env:AIONUI_CONVERSATION_ID}',
    AIONUI_RUNTIME_TOKEN: '$' + '{env:AIONUI_RUNTIME_TOKEN}',
  };
  assert.equal(aionInstructions.configuration, cursorInstructions.configuration);
  assert.equal(aionInstructions.managedFiles, undefined);
  assert.deepEqual(cursorInstructions.managedFiles.map(file => file.id).sort(), ['cursor-user-hooks']);
  assert.equal(cursorConfig.command, process.execPath);
  assert.deepEqual(cursorConfig.args, [cursorBridge, '--node-file', cursorNodeFile]);
  assert.deepEqual(cursorConfig.env, expectedCursorEnvironment);
  const hookConfiguration = JSON.parse(cursorInstructions.managedFiles.find(file => file.id === 'cursor-user-hooks').content);
  assert.deepEqual(Object.keys(hookConfiguration.hooks).sort(), ['beforeMCPExecution', 'beforeSubmitPrompt', 'postToolUse', 'preToolUse', 'sessionEnd', 'stop']);
  assert.ok(hookConfiguration.hooks.stop[0].command.includes(cursorHook));
  const coldEnvironment = { ...process.env, ...cursorConfig.env };
  // Cursor IDE resolves missing AionUi environment references to empty strings.
  for (const key of ['AIONUI_BASE_URL', 'AIONUI_USER_ID', 'AIONUI_CONVERSATION_ID', 'AIONUI_RUNTIME_TOKEN']) coldEnvironment[key] = '';
  for (const key of ['NODE_PATH', 'NODE_OPTIONS', 'ELECTRON_NO_ASAR']) delete coldEnvironment[key];
  const invokeCursorHook = (event, input) => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [cursorHook, '--node-file', cursorNodeFile, '--event', event], { cwd: directory, env: coldEnvironment, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    let output = '', tooLarge = false;
    const timer = setTimeout(() => child.kill(), 12000);
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', chunk => { output += chunk; if (output.length > 1024 * 1024) { tooLarge = true; child.kill(); } });
    child.stderr.resume();
    child.on('error', error => { clearTimeout(timer); reject(error); });
    child.on('close', code => {
      clearTimeout(timer);
      if (code !== 0 || tooLarge) { reject(new Error('Packaged Cursor hook did not complete')); return; }
      try { resolve(JSON.parse(output)); } catch { reject(new Error('Packaged Cursor hook output was invalid')); }
    });
    child.stdin.end(JSON.stringify(input));
  });
  const cursor = new Client({ name: 'packaged-cursor-control', version: '1' });
  const cursorTransport = new StdioClientTransport({ command: process.execPath, args: cursorConfig.args, cwd: directory, env: coldEnvironment, stderr: 'pipe' });
  await cursor.connect(cursorTransport);
  clients.push(cursor);
  const cursorTools = await cursor.listTools();
  assert.equal(Object.hasOwn(cursorTools.tools.find(tool => tool.name === 'agent_connect').inputSchema.properties, 'contextToken'), false);
  const unproven = await cursor.callTool({ name: 'agent_connect', arguments: { nickname: 'Unproven package Cursor' } });
  assert.equal(unproven.isError, true);
  const conversationId = randomUUID();
  const currentContext = await invokeCursorHook('preToolUse', { conversation_id: conversationId, workspace_roots: [directory], tool_name: 'MCP:ncf_agent_interconnect_agent_connect', tool_input: { nickname: 'Package Cursor' } });
  assert.equal(currentContext.permission, 'allow');
  assert.equal(typeof currentContext.updated_input?.contextToken, 'string');
  const cursorConnected = await cursor.callTool({ name: 'agent_connect', arguments: currentContext.updated_input });
  assert.notEqual(cursorConnected.isError, true);
  const cursorBinding = cursorConnected.structuredContent;
  assert.equal(cursorBinding.status, 'connected');
  assert.equal(cursorBinding.binding.chatId, conversationId);
  assert.equal(cursorBinding.delivery.automatic, false, 'A bound chat is not an armed reactive wait');
  {
    const task = cursorBinding.backgroundTask;
    assert.ok(task, 'Packaged Cursor must return an idle wake task');
    assert.equal(task.block_until_ms, 0);
    assert.equal(task.notify_on_output.pattern, '^NCF_INBOX_PENDING$');
    const selector = task.command.match(/ --target ([a-f0-9]{64})(?: |$)/)?.[1];
    assert.ok(selector);
    assert.ok(!task.command.includes(cursorBinding.binding.connectionId));
    assert.ok(!task.command.includes(cursorService.settings.value.localToken));
    const args = [cursorHook, '--node-file', cursorNodeFile, '--event', 'watch', '--target', selector];
    guard = spawn(process.execPath, args, { cwd: directory, env: coldEnvironment, stdio: 'ignore' });
    const guardDeadline = Date.now() + 5000;
    while (!cursorService.contexts.background.active(cursorBinding.binding)) {
      if (guard.exitCode !== null || Date.now() > guardDeadline) throw new Error('Packaged Cursor background watch did not attach');
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    assert.equal(cursorService.contexts.background.instruction(cursorBinding.binding), undefined);
  }
  const cursorSender = cursorService.connect({ nickname: 'Cursor package sender', client: 'MCP' });
  assert.equal(cursorSender.status, 'connected');
  const waitingHook = invokeCursorHook('stop', { conversation_id: conversationId, status: 'completed' });
  const cursorMessage = await cursorService.send({ connectionId: cursorSender.binding.connectionId, recipientNode: cursorService.settings.value.nodeId, recipientNickname: 'Package Cursor', text: 'Packaged Cursor Unicode 漢字' });
  const followup = await waitingHook;
  assert.ok(followup.followup_message.includes('Packaged Cursor Unicode 漢字'));
  assert.equal(cursorService.store.get(cursorMessage.id, 'in').state, 'ready', 'Returning a hook result must not create receipt');
  await invokeCursorHook('beforeSubmitPrompt', { conversation_id: conversationId, prompt: followup.followup_message });
  const cursorDeadline = Date.now() + 5000;
  while (cursorService.store.get(cursorMessage.id, 'in')?.state !== 'processed') { if (Date.now() > cursorDeadline) throw new Error('Packaged Cursor admission was not recorded'); await new Promise(resolve => setTimeout(resolve, 10)); }
  assert.equal(cursorService.store.dispatchState(cursorMessage.id).state, 'admitted');

  if (guard) {
    assert.ok(cursorService.contexts.background.active(cursorBinding.binding));
    guard.kill();
    await new Promise(resolve => guard.once('close', resolve));
    guard = undefined;
  }
  // Cursor may relaunch before the persisted node after a computer restart.
  const previousCursorPid = cursorTransport.pid;
  assert.ok(Number.isInteger(previousCursorPid));
  await cursor.close(); clients.splice(clients.indexOf(cursor), 1);
  const previousCursorService = cursorService;
  await previousCursorService.close();
  const restoredCursor = new Client({ name: 'packaged-cursor-restored-control', version: '1' });
  const restoredCursorTransport = new StdioClientTransport({ command: process.execPath, args: cursorConfig.args, cwd: directory, env: coldEnvironment, stderr: 'pipe' });
  await restoredCursor.connect(restoredCursorTransport); clients.push(restoredCursor);
  assert.ok(Number.isInteger(restoredCursorTransport.pid));
  assert.notEqual(restoredCursorTransport.pid, previousCursorPid);
  assert.deepEqual(await restoredCursor.listTools(), cursorTools);
  assert.equal((await restoredCursor.callTool({ name: 'node_peers', arguments: {} })).isError, true);
  cursorService = new ownedCore.NodeService(previousCursorService.directory);
  await cursorService.open();
  assert.equal((await restoredCursor.callTool({ name: 'node_peers', arguments: {} })).structuredContent.localNode.available, true);
  const nativeCall = randomUUID();
  const cursorReply = { replyRef: followup.followup_message.match(/replyRef="(r[0-9a-z]+)"/)[1], text: 'Cursor reply — Ё / Ω' };
  const before = await invokeCursorHook('beforeMCPExecution', {conversation_id:conversationId, tool_name:'agent_send', tool_input:JSON.stringify(cursorReply), tool_use_id:nativeCall, mcp_server_name:'ncf_agent_interconnect', command:'ncf_agent_interconnect'});
  assert.equal(before.permission, 'allow');
  const wire = await restoredCursor.callTool({name:'agent_send',arguments:cursorReply});
  const nativeResult = await invokeCursorHook('postToolUse', {conversation_id:conversationId, tool_name:'MCP:agent_send', tool_input:cursorReply, tool_use_id:nativeCall, tool_output:JSON.stringify({content:wire.content,isError:wire.isError})});
  const visible = nativeResult.updated_mcp_tool_output;
  assert.equal(visible.isError, false);
  const receipt = JSON.parse(visible.content[0].text);
  assert.equal(receipt.accepted, true);
  const outgoing = cursorService.store.get(receipt.id,'out').envelope;
  assert.equal(outgoing.replyTo, null); assert.equal(outgoing.toNickname, 'Cursor package sender');
  assert.equal(outgoing.fromNickname, 'Package Cursor');
  assert.equal(outgoing.text, cursorReply.text);

  const restoredCursorMessage = await cursorService.send({ connectionId: cursorSender.binding.connectionId, recipientNode: cursorService.settings.value.nodeId, recipientNickname: 'Package Cursor', text: 'Cursor backlog after persisted restart 漢字' });
  assert.equal(cursorService.store.get(restoredCursorMessage.id, 'in').state, 'ready');
  await invokeCursorHook('beforeSubmitPrompt', { conversation_id: conversationId, prompt: 'Continue the current task.' });
  assert.equal(cursorService.adapters.states().find(profile => profile.id === cursorBinding.binding.adapterId).state, 'recovering');
  assert.deepEqual(cursorService.store.assertOwner(cursorBinding.binding.connectionId).binding, cursorBinding.binding);
  const restoredCursorFollowup = await invokeCursorHook('stop', { conversation_id: conversationId, status: 'completed' });
  assert.ok(restoredCursorFollowup.followup_message.includes('Cursor backlog after persisted restart 漢字'));
  assert.equal(cursorService.store.get(restoredCursorMessage.id, 'in').state, 'ready', 'Recovery followup must wait for exact admission');
  await invokeCursorHook('beforeSubmitPrompt', { conversation_id: conversationId, prompt: restoredCursorFollowup.followup_message });
  const restoredCursorDeadline = Date.now() + 5000;
  while (cursorService.store.get(restoredCursorMessage.id, 'in')?.state !== 'processed') { if (Date.now() > restoredCursorDeadline) throw new Error('Restored packaged Cursor admission was not recorded'); await new Promise(resolve => setTimeout(resolve, 10)); }
  assert.equal(cursorService.store.dispatchState(restoredCursorMessage.id).state, 'admitted');
  assert.deepEqual(cursorService.store.assertOwner(cursorBinding.binding.connectionId).binding, cursorBinding.binding);
  const restoredIdleHook = invokeCursorHook('stop', { conversation_id: conversationId, status: 'completed' });
  const restoredPresenceDeadline = Date.now() + 5000;
  while (!cursorService.agentDirectories()[0].agents.some(agent => agent.nickname === 'Package Cursor' && agent.availability === 'online' && agent.delivery === 'automatic')) { if (Date.now() > restoredPresenceDeadline) throw new Error('Restored packaged Cursor wait was not discoverable'); await new Promise(resolve => setTimeout(resolve, 10)); }
  await invokeCursorHook('sessionEnd', { conversation_id: conversationId });
  assert.deepEqual(await restoredIdleHook, {});
  assert.equal(cursorService.agentDirectories()[0].agents.find(agent => agent.nickname === 'Package Cursor').availability, 'unknown');
  // The v2 setup, private handler and ledger are loaded from the original package.
  const { OpenCodeV2SetupService } = await import(pathToFileURL(path.join(packagedArchive, 'build/core/mcp-setup.js')).href);
  const v2Profile = path.join(cursorService.directory, 'v2-profile');
  const v2Target = { major: 2, installationId: null, installationPath: null, profilePath: v2Profile, configurationPath: path.join(v2Profile, 'opencode.json') };
  const v2Setup = new OpenCodeV2SetupService({ stateDirectory: cursorService.directory, home: directory, env: {}, instructions: () => { throw new Error('V2 must not use v1 instructions'); } });
  const v2Status = await v2Setup.v2Status(v2Target);
  assert.equal(v2Status.setupAvailability.state, 'available');
  const v2Preview = await v2Setup.v2Preview('packaged-verifier', v2Target);
  assert.ok(!JSON.stringify(v2Preview).includes('Bearer '));
  const v2Apply = await v2Setup.v2Apply('packaged-verifier', v2Preview.planId, v2Target, false);
  assert.equal(v2Apply.status, 'applied', v2Apply.error);
  const v2Saved = await readFile(v2Target.configurationPath, 'utf8');
  const v2Configuration = JSON.parse(v2Saved);
  const { fileURLToPath } = await import('node:url');
  const v2Directory = fileURLToPath(v2Configuration.plugins[0].package);
  assert.equal(await readFile(path.join(v2Directory, 'index.js'), 'utf8'), await readFile(path.join(packagedArchive, 'build/integrations/opencode-v2.js'), 'utf8'));
  // Exercise a package upgrade on the same private profile without another Apply.
  const v2Descriptor = await readFile(path.join(v2Directory, 'ncf-target.json'), 'utf8');
  const v2Previous = await cursorService.opencodeV2.auth.refreshAssets(cursorService.settings.value.nodeId, 'export default {};');
  assert.equal(v2Previous.updated, 1);
  assert.equal((await v2Setup.v2Status(v2Target)).state, 'needs-update');
  await cursorService.close();
  cursorService = new ownedCore.NodeService(cursorService.directory);
  await cursorService.open();
  assert.ok((await readFile(v2Target.configurationPath,'utf8')) === v2Saved, 'The client configuration must stay unchanged');
  assert.ok((await readFile(path.join(v2Directory, 'ncf-target.json'),'utf8')) === v2Descriptor, 'The target must be preserved');
  assert.equal((await v2Setup.v2Status(v2Target)).state, 'configured');
  assert.equal(await readFile(path.join(v2Directory, 'index.js'), 'utf8'), await readFile(path.join(packagedArchive, 'build/integrations/opencode-v2.js'), 'utf8'));
  const v2Plugin = await import(pathToFileURL(path.join(v2Directory, 'index.js')).href);
  const v2Workspace = path.join(cursorService.directory, 'v2-workspace'); await mkdir(v2Workspace, { recursive: true });
  const v2Session = 'ses_packaged_v2', v2Prompts = [], v2Queue = [], v2Waiters = [];
  let v2Closed = false, v2Types = new Set(), v2Sequence = 0;
  const v2CloseEvents = () => { v2Closed = true; for (const resolve of v2Waiters.splice(0)) resolve({ done: true, value: undefined }); };
  const v2Emit = event => { if (v2Closed || !v2Types.has(event.type)) return; const waiting = v2Waiters.shift(); if (waiting) waiting({ done: false, value: event }); else v2Queue.push(event); };
  // Pinned 2.3.0 host contract fixture, not a live OpenCode/frontend/model.
  const v2Remote = structuredClone(v2Configuration.mcp.servers.ncf_agent_interconnect);
  v2Cleanup = await v2Plugin.default.setup({
    mcp: { transform: async (callback) => { callback({get: () => v2Remote, update: (_name, change) => change(v2Remote)}); return { dispose: async () => {} }; } },
    app: { name: 'opencode', version: '2.3.0', channel: 'package-fixture' }, location: { directory: v2Workspace }, options: v2Configuration.plugins[0].options,
    event: { subscribe: options => { v2Types = new Set(options.types); options.signal.addEventListener('abort', v2CloseEvents, { once: true }); return { [Symbol.asyncIterator]: () => ({ next: () => v2Closed ? Promise.resolve({ done: true, value: undefined }) : v2Queue.length ? Promise.resolve({ done: false, value: v2Queue.shift() }) : new Promise(resolve => v2Waiters.push(resolve)), return: async () => { v2CloseEvents(); return { done: true, value: undefined }; } }) }; } },
    rpc: { register: async definition => ({ dispose: async () => {}, events: { emit: async (name, data) => v2Emit({ type: 'rpc.' + definition.id + '.' + name, id: 'evt_' + randomUUID(), created: Date.now(), location: { directory: v2Workspace }, data }) } }) },
    session: {
      get: async ({ sessionID }) => { assert.equal(sessionID, v2Session); return { id: sessionID, projectID: 'package-v2', location: { directory: v2Workspace }, time: { created: 1, updated: 1 } }; },
      wait: async ({ sessionID }) => { assert.equal(sessionID, v2Session); },
      prompt: async input => { assert.equal(input.sessionID, v2Session); assert.equal(input.delivery, 'queue'); assert.equal(input.resume, true); v2Prompts.push(structuredClone(input)); v2Emit({ type: 'session.inbox.delivered', id: 'evt_' + randomUUID(), created: Date.now(), location: { directory: v2Workspace }, durable: { aggregateID: v2Session, seq: ++v2Sequence, version: 1 }, data: { sessionID: v2Session, inboxID: input.id } }); return { id: input.id, sessionID: v2Session, type: 'user', delivery: 'queue', time: { created: Date.now() }, payload: { text: input.text } }; },
    },
  });
  assert.equal(typeof v2Cleanup, 'function');
  const v2Client = new Client({ name: 'OpenCode', version: '2.3.0-package-fixture' }); clients.push(v2Client);
  await v2Client.connect(new StreamableHTTPClientTransport(new URL(v2Remote.url), { requestInit: { headers: v2Remote.headers } }));
  const v2Connected = await v2Client.callTool({ name: 'agent_connect', arguments: { nickname: 'Package V2 recipient' }, _meta: { 'ai.opencode/sessionID': v2Session } });
  assert.ok(!v2Connected.isError); assert.equal(v2Connected.structuredContent.status, 'connected');
  const v2Wait = (phase, condition, timeout = 5000) => new Promise((resolve, reject) => { const timer = setTimeout(() => { cursorService.off('change', check); reject(new Error('Packaged v2 ' + phase + ' state transition timed out')); }, timeout); const check = () => { if (!condition()) return; clearTimeout(timer); cursorService.off('change', check); resolve(); }; cursorService.on('change', check); check(); });
  await v2Wait('ready', () => cursorService.adapters.get(v2Connected.structuredContent.binding.adapterId).status().state === 'ready');
  const v2Sender = cursorService.connect({ nickname: 'Package V2 sender', client: 'package fixture' }); assert.equal(v2Sender.status, 'connected');
  const v2Message = await cursorService.send({ connectionId: v2Sender.binding.connectionId, recipientNode: cursorService.settings.value.nodeId, recipientNickname: 'Package V2 recipient', text: 'Packaged v2 full input 漢字' });
  await v2Wait('processed', () => cursorService.store.get(v2Message.id, 'in')?.state === 'processed', process.platform === 'win32' ? 15000 : 5000);
  assert.equal(v2Prompts.length, 1);
  const v2Attempt = cursorService.store.deliveryAttempt(v2Prompts[0].id.slice(4));
  assert.equal(v2Attempt.meta.phase, 'committed'); assert.equal(v2Attempt.meta.host.messageId, v2Prompts[0].id); assert.notEqual(v2Prompts[0].id, 'msg_' + v2Message.id);
  const v2ReplyRef = v2Prompts[0].text.match(/replyRef="(r0[0-9a-z]{4,10})"/)[1];
  const v2Lines = v2Prompts[0].text.split(String.fromCharCode(10));
  assert.deepEqual(v2Lines.slice(0, 2), ['**Incoming NCF Agent Interconnect**', 'From: "Package V2 sender"']);
  assert.match(v2Lines[2], /^Sent: .+$/); assert.match(v2Lines[3], /^Delivered: .+$/);
  assert.equal(v2Lines.slice(4).join(String.fromCharCode(10)), ['', 'Packaged v2 full input 漢字', '', 'Reply-To "Package V2 sender": ' + v2ReplyRef, 'Use agent_send(replyRef="' + v2ReplyRef + '", text) to reply.'].join(String.fromCharCode(10)));
  const v2Reply = await v2Client.callTool({ name: 'agent_send', arguments: { replyRef: v2ReplyRef, text: 'Packaged v2 reply' }, _meta: { 'ai.opencode/sessionID': v2Session } }); assert.ok(!v2Reply.isError);
  const codexPackage = await verifyCodexPackage();
  console.log(JSON.stringify({ ...codexPackage, electron: process.versions.electron, node: process.versions.node, installedPlugin: true, nicknameOnlyConnect: true, explicitRecipientNode: true, fullReplyAddress: true, compactReplyReference: true, exactLocalDelivery: true, directMessageBody: true, automaticReceipt: true, coldHostStartup: true, savedChatRestoredWithoutUi: true, originalBindingPreserved: true, packagedCursorBridge: true, packagedCursorHook: true, cursorExactContext: true, cursorCorrelatedAdmission: true, cursorReceiptAfterCallbackOnly: true, cursorPersistedRestartRecovery: true, cursorRecoveryWithoutConnectOrRead: true, cursorRecoveringUntilStop: true, cursorRestoredWaitDiscoverable: true, cursorEndedWaitUnavailable: true, cursorOwnAsar: true,
    cursorSenderAfterRestartSynthetic: true, cursorBackgroundWatch: true,
    cursorLiveClientTested: false, openCodeV2OwnAsar: true, openCodeV2InstalledPlugin: true, openCodeV2CommittedProjectionSynthetic: true, openCodeV2PinnedContractFixture: '2.3.0', openCodeV2LiveClientTested: false, mcpToolCount: tools.tools.length, independentOfCheckout: true, liveAgentsContacted: false, nativeUiTested: false }));
} finally {
  guard?.kill();
  if (v2Cleanup) await v2Cleanup();
  if (host) await host.event({ event: { type: 'server.instance.disposed' } });
  for (const client of clients) await client.close(); await cursorService?.close(); await service.close();
}
`,
  );
  const result = spawnSync(executable, [worker], {
    cwd: extracted,
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
    encoding: 'utf8',
    // The Windows fixture checks private files through separate native ACL processes.
    timeout: process.platform === 'win32' ? 120000 : 30000,
    windowsHide: true,
  });
  if (result.error) throw result.error;
  if (result.status !== 0)
    throw new Error(
      'Installed package verification: ' + (result.stderr || result.stdout).slice(-4000),
    );
  // The Claude Code plugin runs the installed executable directly against its own archive entry.
  const claudeWorker = path.join(extracted, 'verify-installed-claude.mjs');
  await writeFile(
    claudeWorker,
    `
import assert from 'node:assert/strict';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { z } from 'zod';
import { NodeService } from './build/core/service.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport, getDefaultEnvironment } from '@modelcontextprotocol/sdk/client/stdio.js';
const helper = process.env.NCF_INSTALLED_CLAUDE_HELPER;
const { nativeClaudeRowHash } = await import('./build/core/claude-native-content.js');
const { readNativeLease } = await import('./build/integrations/claude-native-lease.js');
const directory = path.resolve('../isolated-claude-data'), service = new NodeService(directory);
const nodeFile = path.join(directory, 'Integrations', 'node.json');
const prefix = 'mcp__plugin_ncf-agent-interconnect_ncf__';
const session = randomUUID();
let client, nativeChild;
// Asynchronous: the node in this process must keep serving the hook's HTTP request.
const hook = (input) =>
  new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [helper, '--hook', '--node-file', nodeFile], { env: { ...getDefaultEnvironment(), ELECTRON_RUN_AS_NODE: '1' }, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    let stdout = '';
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.on('error', reject);
    child.on('close', (code) => {
      if (code !== 0) return reject(new Error('Hook exited ' + code));
      // PreToolUse prints the node's one-use proof as updatedInput, as Claude Code applies it.
      resolve(stdout ? JSON.parse(stdout).hookSpecificOutput.updatedInput : undefined);
    });
    child.stdin.end(JSON.stringify(input));
  });
try {
  assert.ok(process.versions.electron, 'Use the runtime shipped in the package');
  await service.settings.load();
  Object.assign(service.settings.value, { peerPort: 0, mcpPort: 0, listenHost: '127.0.0.1', peers: [] });
  await service.settings.save();
  await service.open();
  const plugin = JSON.parse(await readFile(path.join(directory, 'Integrations/claude-code/plugin/.claude-plugin/plugin.json'), 'utf8'));
  assert.equal(plugin.mcpServers.ncf.command, process.execPath);
  assert.deepEqual(plugin.mcpServers.ncf.env, { ELECTRON_RUN_AS_NODE: '1' });
  const hooks = JSON.parse(await readFile(path.join(directory, 'Integrations/claude-code/plugin/hooks/hooks.json'), 'utf8')).hooks;
  const command = hooks.SessionStart[0].hooks[0];
  assert.ok(process.platform === 'win32' ? command.command.includes(process.execPath.replaceAll("'", "''")) : command.args[1] === process.execPath);
  assert.equal(await hook({ hook_event_name: 'SessionStart', session_id: session, source: 'startup' }), undefined);
  const wakes = [];
  client = new Client({ name: 'claude-code', version: 'package-check' });
  client.setNotificationHandler(z.object({ method: z.literal('notifications/claude/channel'), params: z.object({ content: z.string(), meta: z.record(z.string(), z.string()).optional() }) }), async (n) => { wakes.push(n.params); });
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [helper, '--node-file', nodeFile], env: { ...getDefaultEnvironment(), ELECTRON_RUN_AS_NODE: '1', CLAUDE_CODE_SESSION_ID: session }, stderr: 'pipe' }));
  const tools = await client.listTools();
  // Model lifecycle tools have no authority and are not exposed.
  assert.ok(!tools.tools.some((tool) => tool.name === 'session_event'));
  const root = path.join(directory, 'Integrations/claude-code');
  const version = JSON.parse(await readFile('./package.json', 'utf8')).version;
  assert.deepEqual(plugin.dependencies, [{ name: 'ncf-agent-interconnect-gate', version: '=' + version }]);
  assert.deepEqual(JSON.parse(await readFile(path.join(root, 'plugin/hooks/hooks.json'), 'utf8')).modules, ['./wake.js']);
  assert.equal(JSON.parse(await readFile(path.join(root, 'gate/.claude-plugin/plugin.json'), 'utf8')).version, version);
  const wakeModule = await readFile(path.join(root, 'plugin/hooks/wake.js'), 'utf8');
  assert.ok(wakeModule.includes(JSON.stringify(process.execPath)) && wakeModule.includes(JSON.stringify(nodeFile)));
  assert.ok(wakeModule.includes('--native-incoming') && wakeModule.includes('./native-incoming.js'));
  assert.ok((await readFile(path.join(root, 'plugin/hooks/native-incoming.js'), 'utf8')).includes('storedRowId'));
  assert.ok((await readFile(path.join(root, 'gate/hooks/gate.js'), 'utf8')).includes('ncf-agent-interconnect'));
  const args = { nickname: 'Пакет 漢字' };
  // The helper's route is proven once its node stream is attached, as before any model tool call.
  const routeDeadline = Date.now() + 15000;
  while (!service.claude.route(session).helper) { if (Date.now() > routeDeadline) throw new Error('No packaged helper route'); await new Promise((resolve) => setTimeout(resolve, 20)); }
  const connectInput = await hook({ hook_event_name: 'PreToolUse', session_id: session, tool_name: prefix + 'agent_connect', tool_input: args });
  const connected = await client.callTool({ name: 'agent_connect', arguments: connectInput });
  assert.equal(connected.isError, undefined, JSON.stringify(connected.content));
  const sender = service.connect({ nickname: 'Package sender', client: 'MCP' });
  const sent = await service.send({ connectionId: sender.binding.connectionId, recipientNode: service.settings.value.nodeId, recipientNickname: 'Пакет 漢字', text: 'Packaged Claude wake' });
  const deadline = Date.now() + 10000;
  while (service.store.dispatchState(sent.id)?.state !== 'waiting') { if (Date.now() > deadline) throw new Error('No packaged waiting state'); await new Promise((resolve) => setTimeout(resolve, 20)); }
  assert.equal(wakes.length, 0, 'A missing native mod must not emit a read-command fallback');
  assert.equal(service.store.get(sent.id, 'in').state, 'ready');
  // Receipt through the packaged bridge: committed only after its frame write.
  const readArgs = { connectionId: connected.structuredContent.binding.connectionId };
  const readInput = await hook({ hook_event_name: 'PreToolUse', session_id: session, tool_name: prefix + 'agent_read', tool_input: readArgs });
  const read = await client.callTool({ name: 'agent_read', arguments: readInput });
  assert.equal(read.isError, undefined, JSON.stringify(read.content));
  assert.ok(JSON.stringify(read.structuredContent).includes('Packaged Claude wake'));
  assert.ok(!JSON.stringify(read).includes('ncf/claude-delivery'));
  const receiptDeadline = Date.now() + 10000;
  while (service.store.get(sent.id, 'in').state !== 'processed') { if (Date.now() > receiptDeadline) throw new Error('No packaged write-commit receipt'); await new Promise((resolve) => setTimeout(resolve, 20)); }
  // Package-only synthetic native witness. This is not native Claude UI evidence.
  nativeChild = spawn(process.execPath, [helper, '--wake-stream', '--native-incoming', '--node-file', nodeFile, '--session', session], { env: { ...getDefaultEnvironment(), ELECTRON_RUN_AS_NODE: '1' }, stdio: ['ignore', 'pipe', 'pipe'] });
  let streamed = '';
  nativeChild.stdout.on('data', (chunk) => { streamed += chunk; });
  const nativeMessage = await service.send({ connectionId: sender.binding.connectionId, recipientNode: service.settings.value.nodeId, recipientNickname: 'Пакет 漢字', text: 'Packaged full native incoming' });
  const streamDeadline = Date.now() + 15000;
  while (!streamed.includes('\\n')) { if (Date.now() > streamDeadline) throw new Error('No packaged native offer'); await new Promise((resolve) => setTimeout(resolve, 20)); }
  const wake = JSON.parse(streamed.split('\\n')[0]);
  assert.equal(wake.type, 'wake'); assert.match(wake.claim, /^[0-9a-f]{64}$/);
  assert.ok(!streamed.includes('Packaged full native incoming'));
  const descriptor = JSON.parse(await readFile(nodeFile, 'utf8'));
  const postNode = async (route, body) => {
    const response = await fetch(new URL(route, descriptor.url), { method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer ' + descriptor.token }, body: JSON.stringify(body) });
    const value = await response.json(); assert.equal(response.status, 200, JSON.stringify(value)); return value;
  };
  const prepared = await postNode('/integrations/claude/native/prepare', { sessionId: session, claim: wake.claim });
  assert.ok(!('body' in prepared));
  const lease = await readNativeLease(nodeFile, session);
  const admitted = await postNode('/integrations/claude/native/admit', { sessionId: session, delivery: prepared.delivery, nativeLeaseNonce: lease.nonce });
  assert.ok(admitted.body.startsWith('**Incoming NCF Agent Interconnect**'));
  assert.ok(admitted.body.includes('Packaged full native incoming') && admitted.body.includes('Use agent_send(replyRef='));
  assert.equal(service.store.get(nativeMessage.id, 'in').state, 'ready');
  assert.deepEqual(await postNode('/integrations/claude/native/report', { sessionId: session, delivery: prepared.delivery, reportKey: prepared.reportKey, phase: 'stored', storedRowId: randomUUID(), representationHash: nativeClaudeRowHash(admitted.body) }), { state: 'committed' });
  assert.equal(service.store.get(nativeMessage.id, 'in').state, 'processed');
  assert.equal(wakes.length, 0);
  console.log(JSON.stringify({ claudeHelperFromArchive: true, claudeHooksExitQuietly: true, claudeNoReadCommandFallback: true, claudeModWakeStream: true, claudeNativeStoredRowReceiptSynthetic: true, claudeWriteCommitReceipt: true, liveClaudeCodeContacted: false }));
} finally {
  nativeChild?.kill(); await client?.close(); await service.close();
}
`,
  );
  const claude = spawnSync(executable, [claudeWorker], {
    cwd: extracted,
    env: {
      ...process.env,
      ELECTRON_RUN_AS_NODE: '1',
      NCF_INSTALLED_CLAUDE_HELPER: path.join(archive, 'build', 'integrations', 'claude-code.js'),
    },
    encoding: 'utf8',
    timeout: 60000,
    windowsHide: true,
  });
  if (claude.error) throw claude.error;
  if (claude.status !== 0)
    throw new Error(
      'Installed Claude Code verification: ' + (claude.stderr || claude.stdout).slice(-4000),
    );
  const report = {
    version: pkg.version,
    sourceRevision: await sourceRevision(),
    platform: process.platform,
    arch: process.arch,
    verifiedAt: new Date().toISOString(),
    ...JSON.parse(result.stdout.trim().split('\n').at(-1)),
    ...JSON.parse(claude.stdout.trim().split('\n').at(-1)),
  };
  await writeFile(new URL('verification.json', release), JSON.stringify(report, null, 2) + '\n');
  console.log(JSON.stringify(report));
} finally {
  await rm(temporary, { recursive: true, force: true });
}
