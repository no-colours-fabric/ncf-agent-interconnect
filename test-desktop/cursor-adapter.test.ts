import { formatAgentMessagePresentation } from '../desktop/core/message-presentation.js';
import { contentHash } from '../desktop/core/delivery-attempt.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { CursorHookAdapter, type EventInput } from '../desktop/core/adapters.js';
import { cursorIntegration } from '../desktop/core/cursor-integration.js';
import { NodeService } from '../desktop/core/service.js';
import { runCursorHook } from '../desktop/integrations/cursor-hook.js';
import type { ConnectResult } from '../desktop/core/agent-store.js';

const conversationId = '11111111-2222-4333-8444-555555555555';
type MessageEvent = Extract<EventInput, { message: unknown }>;

async function until(check: () => boolean): Promise<void> {
  const deadline = Date.now() + 5000;
  while (!check()) {
    if (Date.now() > deadline) throw new Error('Cursor delivery timed out');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

function event(isCurrent: () => boolean = () => true): MessageEvent {
  return {
    nickname: 'Получатель',
    messageId: randomUUID(),
    replyRef: 'r3',
    binding: {
      connectionId: randomUUID(),
      client: 'Cursor',
      chatId: conversationId,
      adapterId: randomUUID(),
      generation: 1,
    },
    message: {
      fromNode: randomUUID(),
      fromNickname: 'Автор',
      text: 'Проверка Cursor',
      files: [],
    },
    isCurrent,
  };
}

test('Cursor plugin commands use the installed Electron runtime on macOS and Windows', () => {
  const windows = cursorIntegration({
    executable: 'C:\\Program Files\\NCF Agent Interconnect\\NCF Agent Interconnect.exe',
    bridge:
      'C:\\Program Files\\NCF Agent Interconnect\\resources\\app.asar\\build\\integrations\\cursor.js',
    hook: "C:\\Users\\Owner's PC\\cursor-hook.js",
    nodeFile: 'C:\\Users\\Owner\\NCF\\node.json',
    platform: 'win32',
  });
  const windowsHooks = JSON.parse(
    windows.managedFiles!.find((file) => file.id === 'cursor-user-hooks')!.content,
  );
  assert.match(windowsHooks.hooks.stop[0].command, /^& \{ \$env:ELECTRON_RUN_AS_NODE='1'; /);
  assert.match(windowsHooks.hooks.stop[0].command, /\$input \| & /);
  assert.match(
    windowsHooks.hooks.stop[0].command,
    /\| ForEach-Object \{ \$_ \}; exit \$LASTEXITCODE \}$/,
  );
  assert.match(windowsHooks.hooks.stop[0].command, /Owner''s PC/);
  assert.equal(windowsHooks.hooks.stop[0].loop_limit, null);
  const windowsMcp = JSON.parse(windows.configuration);
  assert.equal(windowsMcp.mcpServers.ncf_agent_interconnect.env.ELECTRON_RUN_AS_NODE, '1');

  const mac = cursorIntegration({
    executable: '/Applications/NCF Agent Interconnect.app/Contents/MacOS/NCF Agent Interconnect',
    bridge:
      '/Applications/NCF Agent Interconnect.app/Contents/Resources/app.asar/build/integrations/cursor.js',
    hook: "/Users/owner's Mac/cursor-hook.js",
    nodeFile: '/Users/owner/Library/Application Support/NCF/Integrations/node.json',
    platform: 'darwin',
  });
  const macHooks = JSON.parse(
    mac.managedFiles!.find((file) => file.id === 'cursor-user-hooks')!.content,
  );
  const contextualTool = new RegExp(macHooks.hooks.preToolUse[0].matcher);
  assert.ok(contextualTool.test('MCP:ncf_agent_interconnect_agent_connect'));
  assert.ok(contextualTool.test('MCP:ncf_agent_interconnect_agent_rename'));
  assert.ok(!contextualTool.test('MCP:agent_send'));
  assert.ok(new RegExp(macHooks.hooks.beforeMCPExecution[0].matcher).test('MCP:agent_send'));
  assert.ok(new RegExp(macHooks.hooks.postToolUse[0].matcher).test('MCP:agent_send'));
  assert.match(macHooks.hooks.beforeSubmitPrompt[0].command, /^ELECTRON_RUN_AS_NODE=1 /);
  assert.match(macHooks.hooks.beforeSubmitPrompt[0].command, /owner'\\''s Mac/);
});

test(
  'Cursor Windows hook command preserves UTF-8 JSON, stdout and exit code through the host pipeline',
  { skip: process.platform !== 'win32' },
  async (t) => {
    const directory = await mkdtemp(path.join(os.tmpdir(), 'ncf-cursor-pipeline-'));
    t.after(() => rm(directory, { recursive: true, force: true }));
    const unicodeDirectory = path.join(directory, "путь 漢字 owner's");
    await mkdir(unicodeDirectory);
    const hook = path.join(unicodeDirectory, "owner's hook.cjs");
    const nodeFile = path.join(unicodeDirectory, "node's descriptor.json");
    const inputFile = path.join(unicodeDirectory, "hook input's 漢字.json");
    await writeFile(
      hook,
      [
        "process.stdin.setEncoding('utf8');",
        "let input = '';",
        "process.stdin.on('data', (chunk) => { input += chunk; });",
        "process.stdin.on('end', () => {",
        '  process.stdout.write(JSON.stringify({ input, runAsNode: process.env.ELECTRON_RUN_AS_NODE, event: process.argv.at(-1) }));',
        '  process.exit(Number(process.env.NCF_CURSOR_TEST_EXIT));',
        '});',
      ].join('\n'),
    );
    const setup = cursorIntegration({
      executable: process.execPath,
      bridge: path.join(directory, 'cursor.js'),
      hook,
      nodeFile,
      platform: 'win32',
    });
    const hooks = JSON.parse(
      setup.managedFiles!.find((file) => file.id === 'cursor-user-hooks')!.content,
    );
    const command = hooks.hooks.stop[0].command as string;
    const payload = '{"text":"Unicode Привет 漢字"}';
    await writeFile(inputFile, payload, 'utf8');
    const inputLiteral = "'" + inputFile.replaceAll("'", "''") + "'";
    const vendorCommand = `Get-Content -LiteralPath ${inputLiteral} -Raw -Encoding UTF8 | & { $input | ${command} }`;
    const invoke = (exitCode: number) =>
      new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve, reject) => {
        const child = spawn(
          'powershell.exe',
          ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', vendorCommand],
          {
            env: { ...process.env, NCF_CURSOR_TEST_EXIT: String(exitCode) },
            stdio: ['ignore', 'pipe', 'pipe'],
            windowsHide: true,
          },
        );
        let stdout = '';
        let stderr = '';
        child.stdout.setEncoding('utf8');
        child.stderr.setEncoding('utf8');
        child.stdout.on('data', (chunk) => {
          stdout += chunk;
        });
        child.stderr.on('data', (chunk) => {
          stderr += chunk;
        });
        child.on('error', reject);
        child.on('close', (code) => resolve({ code, stdout, stderr }));
      });
    for (const exitCode of [0, 23]) {
      const result = await invoke(exitCode);
      assert.equal(result.code, exitCode);
      assert.equal(result.stderr, '');
      const output = JSON.parse(result.stdout.trim()) as {
        input: string;
        runAsNode: string;
        event: string;
      };
      assert.deepEqual(JSON.parse(output.input), JSON.parse(payload));
      assert.equal(output.runAsNode, '1');
      assert.equal(output.event, 'stop');
    }
  },
);

test('Cursor hook adapter admits only the matching exact-chat follow-up confirmation', async () => {
  let idle = 0,
    presentationCalls = 0;
  const adapter = new CursorHookAdapter(
    {
      id: randomUUID(),
      label: 'Cursor',
      kind: 'cursor-hook',
      sessionId: conversationId,
    },
    () => {},
    () => {
      idle++;
    },
  );
  await adapter.start();
  assert.equal(adapter.status().state, 'error');
  const withoutWaiter = event();
  withoutWaiter.presentMessage = () => {
    presentationCalls++;
    return { text: 'must not be presented without a waiter', deliveredAt: 1 };
  };
  assert.equal((await adapter.deliver(withoutWaiter)).state, 'waiting');
  assert.equal(presentationCalls, 0);
  const abort = new AbortController();
  const wait = adapter.wait('completed', abort.signal);
  const exact = event();
  exact.presentMessage = () => {
    presentationCalls++;
    return { text: 'R-0011 Cursor body', deliveredAt: 1731846907000 };
  };
  const delivery = adapter.deliver(exact);
  const output = await wait;
  assert.equal(output.followup_message, 'R-0011 Cursor body');
  assert.equal(presentationCalls, 1);
  const promptHash = contentHash(output.followup_message!);
  assert.equal(adapter.acknowledge(contentHash(output.followup_message + 'x')), false);
  let settled = false;
  void delivery.then(() => {
    settled = true;
  });
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(settled, false);
  adapter.acknowledge(promptHash);
  assert.equal((await delivery).state, 'admitted');
  assert.ok(idle >= 2);
  await adapter.stop();
});

test('Cursor distinguishes identical same-second prompts with a stable Reply-To and ignores a stale callback', async () => {
  const adapter = new CursorHookAdapter(
    { id: randomUUID(), label: 'Cursor', kind: 'cursor-hook', sessionId: conversationId },
    () => {},
    () => {},
  );
  await adapter.start();
  const repeatedEvent = (deliveredAt: number) => {
    const input = event();
    input.replyRef = 'r0test';
    input.presentMessage = (repeated) => ({
      deliveredAt,
      text: formatAgentMessagePresentation(
        {
          locale: 'en-GB',
          timeZone: 'UTC',
          fromNickname: 'Sender',
          sentAt: '2026-01-01T12:00:00.000Z',
          deliveredAt,
          text: 'Identical',
          files: [],
          replyRef: input.replyRef,
        },
        repeated,
      ),
    });
    return input;
  };
  const first = repeatedEvent(1731846907100);
  const second = repeatedEvent(1731846907200);
  const wait = () => adapter.wait('completed', new AbortController().signal);
  const ready = wait();
  const delivery = adapter.deliver(first);
  const previous = (await ready).followup_message!;
  assert.equal(adapter.acknowledge(contentHash(previous)), true);
  assert.equal((await delivery).state, 'admitted');
  const next = wait();
  const nextDelivery = adapter.deliver(second);
  const nextText = (await next).followup_message!;
  assert.notEqual(nextText, previous);
  for (const text of [previous, nextText]) assert.match(text, /Reply-To "Sender": r0test/);
  assert.equal(nextText.replace(/Delivered:.+/, ''), previous.replace(/Delivered:.+/, ''));
  assert.equal(adapter.acknowledge(contentHash(previous)), true);
  assert.equal(adapter.acknowledge(contentHash(nextText)), true);
  assert.equal((await nextDelivery).state, 'admitted');
  await adapter.stop();
});

test('Cursor admission is revoked when the binding moves before native submission', async () => {
  let current = true;
  const adapter = new CursorHookAdapter(
    {
      id: randomUUID(),
      label: 'Cursor',
      kind: 'cursor-hook',
      sessionId: conversationId,
    },
    () => {},
    () => {},
  );
  await adapter.start();
  const wait = adapter.wait('completed', new AbortController().signal);
  const delivery = adapter.deliver(event(() => current));
  const output = await wait;
  const promptHash = contentHash(output.followup_message!);
  current = false;
  adapter.acknowledge(promptHash);
  assert.equal((await delivery).state, 'revoked');
  await adapter.stop();
});

test('Cursor recovery becomes ready only after the exact completed turn arms its waiter', async () => {
  const adapter = new CursorHookAdapter(
    {
      id: randomUUID(),
      label: 'Cursor',
      kind: 'cursor-hook',
      sessionId: conversationId,
    },
    () => {},
    () => {},
  );
  await adapter.start();
  adapter.recover();
  assert.equal(adapter.status().state, 'recovering');
  assert.deepEqual(await adapter.wait('aborted', new AbortController().signal), {});
  assert.equal(adapter.status().state, 'error');
  assert.equal((await adapter.deliver(event())).state, 'waiting');

  adapter.recover();
  const waiting = adapter.wait('completed', new AbortController().signal);
  assert.equal(adapter.status().state, 'ready');
  await adapter.stop();
  assert.deepEqual(await waiting, {});
});

async function openCursorClient(nodeFile: string) {
  const next = new Client({ name: 'Cursor', version: '1' });
  await next.connect(
    new StdioClientTransport({
      command: process.execPath,
      args: [
        '--import',
        'tsx',
        path.join(process.cwd(), 'desktop/integrations/cursor.ts'),
        '--node-file',
        nodeFile,
      ],
    }),
  );
  return next;
}

test('Cursor can discover tools before NCF starts and recover on the same stdio connection', async (t) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'ncf-cursor-start-order-'));
  const nodeFile = path.join(directory, 'Integrations', 'node.json');
  const upstream = new Client({ name: 'Cursor', version: '1' });
  const client = await openCursorClient(nodeFile);
  let service: NodeService | undefined;
  t.after(async () => {
    await upstream.close();
    await client.close();
    await service?.close();
    await rm(directory, { recursive: true, force: true });
  });
  const catalog = await client.listTools();
  const peers = () => client.callTool({ name: 'node_peers', arguments: {} });
  const missing = await peers();
  assert.equal(missing.isError, true);
  assert.match(JSON.stringify(missing.content), /connection file.*unavailable/i);

  service = new NodeService(directory);
  await service.open();
  await upstream.connect(
    new StreamableHTTPClientTransport(new URL(service.snapshot().mcpUrl), {
      requestInit: { headers: { authorization: 'Bearer ' + service.settings.value.localToken } },
    }),
  );
  const expected = await upstream.listTools();
  for (const tool of expected.tools) {
    if (tool.name === 'agent_connect' || tool.name === 'agent_rename')
      delete tool.inputSchema.properties?.contextToken;
  }
  assert.deepEqual(catalog, expected);
  assert.equal(client.getInstructions(), upstream.getInstructions());
  const expectedPeers = {
    localNode: {
      id: service.settings.value.nodeId,
      label: service.settings.value.nodeLabel,
      available: true,
    },
    peers: [],
  };
  assert.deepEqual((await peers()).structuredContent, expectedPeers);
  const correct = await readFile(nodeFile, 'utf8');
  await writeFile(nodeFile, JSON.stringify({ ...JSON.parse(correct), token: '0'.repeat(64) }));
  const denied = await peers();
  assert.equal(denied.isError, true);
  assert.match(JSON.stringify(denied.content), /authorization/i);
  assert.deepEqual(await client.listTools(), catalog);
  await writeFile(nodeFile, correct);
  assert.deepEqual((await peers()).structuredContent, expectedPeers);
});

test('Cursor plugin context is one-use and arbitrary owner prompts restore exact reactive delivery', async (t) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'ncf-cursor-adapter-'));
  let service = new NodeService(directory);
  await service.open();
  const nodeFile = path.join(directory, 'Integrations', 'node.json');
  let client = await openCursorClient(nodeFile);
  t.after(async () => {
    await client.close().catch(() => {});
    await service.close();
    await rm(directory, { recursive: true, force: true });
  });
  const tools = await client.listTools();
  const connectTool = tools.tools.find((tool) => tool.name === 'agent_connect');
  assert.ok(connectTool);
  assert.equal(Object.hasOwn(connectTool.inputSchema.properties ?? {}, 'contextToken'), false);
  const setup = service.clientInstructions('cursor');
  const configuration = JSON.parse(setup.configuration);
  assert.equal(configuration.mcpServers.ncf_agent_interconnect.command, process.execPath);
  assert.equal(configuration.mcpServers.ncf_agent_interconnect.env.ELECTRON_RUN_AS_NODE, '1');
  assert.equal(setup.managedFiles?.length, 1);
  assert.equal(
    JSON.parse(setup.managedFiles!.find((file) => file.id === 'cursor-user-hooks')!.content).hooks
      .stop[0].loop_limit,
    null,
  );
  const connectHook = await runCursorHook(nodeFile, 'preToolUse', {
    conversation_id: conversationId,
    workspace_roots: [path.join(directory, 'workspace')],
    tool_name: 'MCP:ncf_agent_interconnect_agent_connect',
    tool_input: { nickname: 'Курсор' },
  });
  assert.equal(connectHook.permission, 'allow');
  const argumentsWithContext = connectHook.updated_input as Record<string, unknown>;
  assert.match(String(argumentsWithContext.contextToken), /^[0-9a-f-]{36}$/);
  const connected = await client.callTool({
    name: 'agent_connect',
    arguments: argumentsWithContext,
  });
  assert.equal(connected.isError, undefined);
  const body = connected.structuredContent as ConnectResult;
  assert.equal(body.status, 'connected');
  if (body.status !== 'connected') throw new Error();
  assert.equal(
    (connected.structuredContent as { delivery: { automatic: boolean } }).delivery.automatic,
    false,
  );
  assert.equal(body.binding.chatId, conversationId);
  assert.equal(body.binding.client, 'Cursor');
  assert.equal(
    service.settings.value.adapters.find((profile) => profile.id === body.binding.adapterId)?.kind,
    'cursor-hook',
  );
  const direct = {
    recipientNode: service.settings.value.nodeId,
    recipientNickname: 'Recipient',
    text: 'One Cursor reply',
  };
  const target = configuration.mcpServers.ncf_agent_interconnect;
  const realCommand = [target.command, ...target.args].join(' ');
  const sendEvent = (chat: string, args: Record<string, unknown>, call: string = randomUUID()) => ({
    conversation_id: chat,
    tool_name: 'agent_send',
    tool_use_id: call,
    tool_input: JSON.stringify(args),
    mcp_server_name: 'user-ncf_agent_interconnect',
    command: realCommand,
  });
  // The Grok Build executor strips metadata from the returned MCP blocks.
  const bridgeText = async (event: ReturnType<typeof sendEvent>) => {
    const reported = await client.callTool({
      name: 'agent_send',
      arguments: JSON.parse(event.tool_input),
    });
    assert.equal(reported.isError, true);
    return (reported.content as { text: string }[])[0].text;
  };
  const complete = async (event: ReturnType<typeof sendEvent>, text: string) => {
    const post = await runCursorHook(nodeFile, 'postToolUse', {
      conversation_id: event.conversation_id,
      tool_name: 'MCP:agent_send',
      tool_use_id: event.tool_use_id,
      tool_input: JSON.parse(event.tool_input),
      tool_output: JSON.stringify({ content: [{ type: 'text', text }], isError: true }),
    });
    return post.updated_mcp_tool_output as
      { content: { text: string }[]; isError: boolean } | undefined;
  };
  const finish = async (event: ReturnType<typeof sendEvent>) => {
    const result = await complete(event, await bridgeText(event));
    return result && { isError: result.isError, data: JSON.parse(result.content[0].text) };
  };
  const prepare = (event: ReturnType<typeof sendEvent>) =>
    runCursorHook(nodeFile, 'beforeMCPExecution', event);
  const cycle = async (chat: string, args: Record<string, unknown>) => {
    const event = sendEvent(chat, args);
    assert.equal((await prepare(event)).permission, 'allow');
    const result = await finish(event);
    assert.ok(result);
    return result;
  };
  for (const changed of [
    { mcp_server_name: 'foreign' },
    { command: 'other' },
    { mcp_server_url: 'http://localhost:4321' },
  ]) {
    const event = { ...sendEvent(conversationId, direct), ...changed };
    assert.equal((await prepare(event)).permission, 'allow');
    assert.equal(await finish(event), undefined);
  }
  assert.equal(
    (await prepare(sendEvent(conversationId, { ...direct, connectionId: randomUUID() })))
      .permission,
    'deny',
  );
  // A rejected installation credential is distinguishable from a deadline in
  // the native log; neither credentials nor the message body enter that log.
  const staleFolder = path.join(directory, 'stale-hook');
  await mkdir(staleFolder);
  const staleFile = path.join(staleFolder, 'node.json');
  await copyFile(nodeFile, staleFile);
  await writeFile(path.join(staleFolder, 'cursor-send.key'), JSON.stringify('a'.repeat(64)));
  const log = t.mock.method(process.stderr, 'write', () => true);
  try {
    const denied = await runCursorHook(staleFile, 'beforeMCPExecution', {
      ...sendEvent(conversationId, direct),
      command: realCommand.replace(nodeFile, staleFile),
    });
    assert.equal(denied.permission, 'deny');
    assert.deepEqual(
      log.mock.calls.map((call) => call.arguments[0]),
      ['NCF Cursor beforeMCPExecution: HTTP 403\n'],
    );
  } finally {
    log.mock.restore();
  }
  const unknownId = randomUUID();
  const unknown = await cycle(randomUUID(), { ...direct, id: unknownId });
  assert.equal(unknown.data.status, 'send_chat_unbound');
  assert.equal(service.store.get(unknownId, 'out'), undefined);
  const secondChat = randomUUID();
  const secondConnect = await runCursorHook(nodeFile, 'preToolUse', {
    conversation_id: secondChat,
    tool_name: 'MCP:agent_connect',
    tool_input: { nickname: 'Cursor Two' },
  });
  assert.ok(
    !(
      await client.callTool({
        name: 'agent_connect',
        arguments: secondConnect.updated_input as Record<string, unknown>,
      })
    ).isError,
  );
  const grok = (chat: string) => ({
    ...sendEvent(
      chat,
      { ...direct, text: 'Grok alias' },
      'call-' + randomUUID() + '\nfc_' + randomUUID() + '_0',
    ),
    mcp_server_name: 'ncf_agent_interconnect',
    command: 'ncf_agent_interconnect',
  });
  const countAlias = (nickname: string) =>
    service.store
      .history(service.store.keyForNickname(nickname)!, 0, 200)
      .messages.filter((m) => m.direction === 'out' && m.envelope.text === 'Grok alias').length;
  const primary = grok(conversationId);
  const other = grok(secondChat);
  const plain = await bridgeText(primary);
  for (const changed of [
    { mcp_server_url: 'https://invalid.example' },
    { url: 'https://invalid.example' },
    { mcp_server_name: 'other' },
    { command: 'other' },
  ]) {
    const call = { ...grok(conversationId), ...changed };
    await prepare(call);
    assert.equal(await finish(call), undefined);
  }
  await Promise.all([prepare(primary), prepare(other)]);
  assert.equal(await complete(primary, plain), undefined);
  const [wireA, wireB] = await Promise.all([bridgeText(primary), bridgeText(other)]);
  assert.notEqual(wireA, wireB);
  assert.equal((await complete(primary, plain + ' AAAAAAAAAAAAAAAA'))?.content[0].text, plain);
  assert.equal(countAlias('Курсор'), 0);
  assert.equal(countAlias('Cursor Two'), 0);
  const acceptedB = await complete(other, wireB);
  assert.equal(acceptedB?.isError, false);
  assert.deepEqual(await complete(other, wireB), acceptedB);
  assert.equal((await complete(primary, wireB))?.isError, true);
  assert.equal(countAlias('Курсор'), 0);
  const acceptedA = await complete(primary, wireA);
  assert.equal(acceptedA?.isError, false);
  for (const [result, nickname] of [
    [acceptedA, 'Курсор'],
    [acceptedB, 'Cursor Two'],
  ] as const) {
    const success = JSON.parse(result!.content[0].text);
    assert.equal(success.accepted, true);
    assert.equal(service.store.get(success.id, 'out')?.envelope.fromNickname, nickname);
    assert.equal(countAlias(nickname), 1);
    assert.doesNotMatch(JSON.stringify(result), /witness|unavailable|contextToken|sendReceipt/);
  }
  const alteredAlias = grok(secondChat);
  await prepare(alteredAlias);
  const changedArgs = {
    ...alteredAlias,
    tool_input: JSON.stringify({ ...direct, text: 'different' }),
  };
  assert.equal(await complete(alteredAlias, await bridgeText(changedArgs)), undefined);
  assert.equal(countAlias('Cursor Two'), 1);
  const events = [sendEvent(conversationId, direct), sendEvent(secondChat, direct)];
  await Promise.all(events.map(prepare));
  const [two, one] = await Promise.all([finish(events[1]), finish(events[0])]);
  assert.equal(service.store.get(one!.data.id, 'out')?.envelope.fromNickname, 'Курсор');
  assert.equal(service.store.get(two!.data.id, 'out')?.envelope.fromNickname, 'Cursor Two');
  assert.notEqual(one!.data.id, two!.data.id);
  assert.deepEqual(await finish(events[0]), one);
  const altered = sendEvent(conversationId, direct);
  await prepare(altered);
  assert.equal(
    (await finish({ ...altered, tool_input: JSON.stringify({ ...direct, text: 'changed' }) }))?.data
      .status,
    'send_chat_changed',
  );
  const reused = await client.callTool({
    name: 'agent_connect',
    arguments: argumentsWithContext,
  });
  assert.equal(reused.isError, true);

  const renameTool = tools.tools.find((tool) => tool.name === 'agent_rename')!;
  assert.ok(!Object.hasOwn(renameTool.inputSchema.properties ?? {}, 'contextToken'));
  const connectionId = body.binding.connectionId;
  const renameArgs = { connectionId, nickname: 'Курсор-ревьюер' };
  const rename = (arguments_: Record<string, unknown>) =>
    client.callTool({ name: 'agent_rename', arguments: arguments_ });
  const renameHook = async (chatId: string) =>
    (
      await runCursorHook(nodeFile, 'preToolUse', {
        conversation_id: chatId,
        tool_name: 'MCP:ncf_agent_interconnect_agent_rename',
        tool_input: { ...renameArgs, contextToken: randomUUID() },
      })
    ).updated_input as Record<string, unknown>;
  assert.equal((await rename(renameArgs)).isError, true);
  assert.equal((await rename(await renameHook(randomUUID()))).isError, true);
  const connectForRename = await runCursorHook(nodeFile, 'preToolUse', {
    conversation_id: conversationId,
    workspace_roots: [path.join(directory, 'workspace')],
    tool_name: 'MCP:ncf_agent_interconnect_agent_connect',
    tool_input: { nickname: 'Курсор' },
  });
  assert.equal(
    (
      await rename({
        ...renameArgs,
        contextToken: (connectForRename.updated_input as Record<string, unknown>).contextToken,
      })
    ).isError,
    true,
  );
  const subject = await renameHook(conversationId);
  assert.equal((await rename({ ...subject, nickname: 'Changed request' })).isError, true);
  assert.equal((await rename(subject)).isError, true);
  assert.equal(service.store.assertOwner(connectionId).nickname, 'Курсор');
  const interruptedId = randomUUID();
  const interrupted = sendEvent(conversationId, { ...direct, id: interruptedId });
  await prepare(interrupted);
  const staleProof = await renameHook(conversationId);
  const profile = service.settings.value.adapters.find((a) => a.id === body.binding.adapterId)!;
  await service.installAdapter({ ...profile, workspace: path.join(directory, 'moved-workspace') });
  assert.equal((await rename(staleProof)).isError, true);
  assert.equal((await finish(interrupted))?.data.status, 'send_chat_changed');
  assert.equal(service.store.get(interruptedId, 'out'), undefined);
  await service.installAdapter(profile);
  const renameProof = await renameHook(conversationId);
  assert.deepEqual((await rename(renameProof)).structuredContent, {
    status: 'renamed',
    nickname: renameArgs.nickname,
  });
  assert.equal((await rename(renameProof)).isError, true);
  assert.deepEqual(service.store.assertOwner(connectionId).binding, body.binding);

  const sender = service.connect({ nickname: 'Автор', client: 'MCP' });
  if (sender.status !== 'connected') throw new Error();
  const firstWait = runCursorHook(nodeFile, 'stop', {
    conversation_id: conversationId,
    status: 'completed',
  });
  const first = await service.send({
    connectionId: sender.binding.connectionId,
    recipientNode: service.settings.value.nodeId,
    recipientNickname: 'Курсор-ревьюер',
    text: 'Первое сообщение',
  });
  const firstPrompt = await firstWait;
  assert.doesNotMatch(String(firstPrompt.followup_message), /NCF-Admission-ID/);
  const forged = await fetch(new URL('/integrations/cursor/hook', service.snapshot().mcpUrl), {
    method: 'POST',
    headers: {
      authorization: 'Bearer ' + service.settings.value.localToken,
      'content-type': 'application/json',
    },
    body: JSON.stringify({
      event: 'beforeSubmitPrompt',
      conversationId,
      promptHash: contentHash(String(firstPrompt.followup_message)),
    }),
  });
  assert.equal(forged.status, 403);
  assert.notEqual(service.store.get(first.id, 'in')?.state, 'processed');

  assert.match(String(firstPrompt.followup_message), /Первое сообщение/);
  await runCursorHook(nodeFile, 'beforeSubmitPrompt', {
    conversation_id: randomUUID(),
    prompt: firstPrompt.followup_message,
  });
  assert.notEqual(service.store.get(first.id, 'in')?.state, 'processed');
  await runCursorHook(nodeFile, 'beforeSubmitPrompt', {
    conversation_id: conversationId,
    prompt: firstPrompt.followup_message,
  });
  await until(() => service.store.get(first.id, 'in')?.state === 'processed');

  await runCursorHook(nodeFile, 'beforeSubmitPrompt', {
    conversation_id: conversationId,
    prompt: 'Проверь состояние подключения.',
  });
  assert.equal(service.adapters.get(body.binding.adapterId).status().state, 'recovering');
  const repeatedConnectHook = await runCursorHook(nodeFile, 'preToolUse', {
    conversation_id: conversationId,
    workspace_roots: [path.join(directory, 'workspace')],
    tool_name: 'MCP:ncf_agent_interconnect_agent_connect',
    tool_input: { nickname: 'Курсор-ревьюер' },
  });
  const repeatedConnect = await client.callTool({
    name: 'agent_connect',
    arguments: repeatedConnectHook.updated_input as Record<string, unknown>,
  });
  assert.equal(repeatedConnect.isError, undefined);
  assert.equal(
    (repeatedConnect.structuredContent as { delivery: { automatic: boolean } }).delivery.automatic,
    false,
  );
  assert.equal(service.adapters.get(body.binding.adapterId).status().state, 'recovering');
  const beforeRestartWait = runCursorHook(nodeFile, 'stop', {
    conversation_id: conversationId,
    status: 'completed',
  });
  await until(() => service.adapters.get(body.binding.adapterId).status().state === 'ready');

  await client.close();
  const originalBinding = service.store.assertOwner(body.binding.connectionId).binding;
  const originalStamp = service.store.sourceStamp('Курсор-ревьюер');
  await service.close();
  await beforeRestartWait;
  service = new NodeService(directory);
  client = await openCursorClient(nodeFile);
  assert.deepEqual(await client.listTools(), tools);
  const offline = await client.callTool({ name: 'node_peers', arguments: {} });
  assert.equal(offline.isError, true);
  assert.match(JSON.stringify(offline.content), /refused the connection/i);
  await service.open();
  assert.deepEqual(
    (await client.callTool({ name: 'node_peers', arguments: {} })).structuredContent,
    {
      localNode: {
        id: service.settings.value.nodeId,
        label: service.settings.value.nodeLabel,
        available: true,
      },
      peers: [],
    },
  );
  const listedCursor = (includeUnavailable = false) =>
    (
      service.listAgents({ includeUnavailable }) as {
        agents: { nickname: string; availability: string; delivery: string }[];
      }
    ).agents.find((agent) => agent.nickname === 'Курсор-ревьюер');
  assert.equal(service.adapters.get(body.binding.adapterId).status().state, 'error');
  assert.deepEqual(service.store.assertOwner(body.binding.connectionId).binding, originalBinding);
  assert.deepEqual(service.store.sourceStamp('Курсор-ревьюер'), originalStamp);
  assert.equal(listedCursor(), undefined);
  assert.equal(listedCursor(true)?.availability, 'unknown');
  assert.equal(listedCursor(true)?.delivery, 'unknown');

  await runCursorHook(nodeFile, 'beforeSubmitPrompt', {
    conversation_id: conversationId,
    prompt: 'Восстанови доставку.',
  });
  assert.equal(listedCursor(), undefined);
  const aborted = new AbortController();
  const armedWait = service.contexts.handleCursorHook(
    { event: 'stop', conversationId, status: 'completed' },
    aborted.signal,
  );
  await until(() => listedCursor()?.delivery === 'automatic');
  assert.equal(listedCursor()?.availability, 'online');
  assert.equal(listedCursor()?.delivery, 'automatic');
  aborted.abort();
  await armedWait;
  await until(() => listedCursor() === undefined);
  assert.equal(listedCursor(true)?.availability, 'unknown');
  assert.equal(listedCursor(true)?.delivery, 'unknown');

  const second = await service.send({
    connectionId: sender.binding.connectionId,
    recipientNode: service.settings.value.nodeId,
    recipientNickname: 'Курсор-ревьюер',
    text: 'После перезапуска',
  });
  assert.equal(service.store.get(second.id, 'in')?.state, 'ready');
  assert.equal(service.store.dispatchState(second.id), null);
  await runCursorHook(nodeFile, 'beforeSubmitPrompt', {
    conversation_id: randomUUID(),
    prompt: 'Это другой чат.',
  });
  assert.equal(service.adapters.get(body.binding.adapterId).status().state, 'error');
  await runCursorHook(nodeFile, 'beforeSubmitPrompt', {
    conversation_id: conversationId,
    prompt: 'Продолжи текущую задачу.',
  });
  assert.equal(service.adapters.get(body.binding.adapterId).status().state, 'recovering');
  assert.deepEqual(service.store.assertOwner(body.binding.connectionId).binding, originalBinding);
  assert.equal(service.store.dispatchState(second.id), null);
  const secondWait = runCursorHook(nodeFile, 'stop', {
    conversation_id: conversationId,
    status: 'completed',
  });
  await until(() => service.adapters.get(body.binding.adapterId).status().state === 'ready');
  const secondPrompt = await secondWait;
  assert.match(String(secondPrompt.followup_message), /После перезапуска/);
  assert.equal(listedCursor(), undefined);
  assert.notEqual(service.store.get(second.id, 'in')?.state, 'processed');
  await runCursorHook(nodeFile, 'beforeSubmitPrompt', {
    conversation_id: conversationId,
    prompt: secondPrompt.followup_message,
  });
  await until(() => service.store.get(second.id, 'in')?.state === 'processed');
  assert.deepEqual(service.store.assertOwner(body.binding.connectionId).binding, originalBinding);
  assert.deepEqual(service.store.sourceStamp('Курсор-ревьюер'), originalStamp);

  const afterRestart = async (text: string) => {
    const result = await cycle(conversationId, { ...direct, text });
    assert.equal(result.isError, false);
    const row = service.store.get(result.data.id, 'out');
    assert.equal(row?.envelope.fromNickname, 'Курсор-ревьюер');
    for (const [nickname, direction] of [
      ['Курсор-ревьюер', 'out'],
      ['Recipient', 'in'],
    ]) {
      const key = service.store.keyForNickname(nickname);
      assert.ok(key, nickname);
      const rows = service.store
        .history(key, 0, 200)
        .messages.filter((m) => m.direction === direction && m.envelope.text === text);
      assert.deepEqual(
        rows.map((m) => m.envelope.id),
        [result.data.id],
      );
    }
    assert.doesNotMatch(JSON.stringify(result), /sendReceipt|contextToken|ncfSendProof/);
  };
  await afterRestart('After Cursor starts before NCF');
  await service.stop();
  await service.start();
  await afterRestart('After NCF restart');
  await client.close();
  client = await openCursorClient(nodeFile);
  await afterRestart('After Cursor bridge restart');
});
