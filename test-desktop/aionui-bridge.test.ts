import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import {
  StdioClientTransport,
  getDefaultEnvironment,
} from '@modelcontextprotocol/sdk/client/stdio.js';
import { aionRuntimeContext } from '../desktop/integrations/aionui.js';
import { aionFixture, until } from './aionui-fixture.js';
import { ownStdio, temporaryNode } from './aionui-lifecycle.js';

test('bundled stdio bridge injects current context, hides it from the model and forwards real MCP exchange', async (t) => {
  const f = await aionFixture(t);
  const service = await temporaryNode(f.scope, 'ncf-aionui-bridge-isolated-');
  const directory = service.directory;
  const client = new Client({ name: 'fixture-AionUi-backend', version: 'fixture' });
  const helper = fileURLToPath(new URL('../desktop/integrations/aionui.ts', import.meta.url));
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [
      '--import',
      'tsx',
      helper,
      '--node-file',
      path.join(directory, 'Integrations', 'node.json'),
    ],
    env: {
      ...getDefaultEnvironment(),
      AIONUI_BASE_URL: f.coreUrl,
      AIONUI_USER_ID: f.state.userId,
      AIONUI_CONVERSATION_ID: 'fixture-chat-b',
      AIONUI_RUNTIME_TOKEN: f.runtimeToken,
    },
    stderr: 'pipe',
  });
  const childExited = ownStdio(f.scope, client, transport);
  let stderr = '';
  f.scope.file({
    label: 'stdio credential output assertions',
    close: async () => {
      assert.ok(!stderr.includes(f.runtimeToken));
      assert.ok(!stderr.includes(f.session));
      assert.ok(childExited(), 'The owned stdio helper must exit before removing test data');
    },
  });
  await service.userCall('aionUiPair', { url: f.url, code: f.code });
  await f.scope.start('stdio MCP connect', () => client.connect(transport));
  transport.stderr?.on('data', (chunk) => {
    stderr += chunk.toString();
  });
  assert.ok(client.getInstructions()?.includes('Reply-To'));
  assert.ok(client.getInstructions()?.includes('ncfai notify'));
  assert.ok(client.getInstructions()?.includes('accepted: true, end the turn immediately'));
  const tools = await client.listTools();
  const connect = tools.tools.find((tool) => tool.name === 'agent_connect')!;
  assert.ok(!('contextToken' in connect.inputSchema.properties!));
  const result = await client.callTool({
    name: 'agent_connect',
    arguments: { nickname: 'Мост 漢字', contextToken: '11111111-1111-4111-8111-111111111111' },
  });
  assert.ok(!result.isError);
  const connected = result.structuredContent as {
    binding: { chatId: string; connectionId: string };
    delivery: { automatic: boolean };
  };
  assert.equal(connected.binding.chatId, 'fixture-chat-b');
  assert.equal(connected.delivery.automatic, true);
  const outgoing = await client.callTool({
    name: 'agent_send',
    arguments: {
      recipientNode: service.settings.value.nodeId,
      recipientNickname: 'Destination',
      text: 'AionUi exact sender',
    },
  });
  assert.ok(!outgoing.isError, JSON.stringify(outgoing));
  assert.equal(
    service.store.get((outgoing.structuredContent as { id: string }).id, 'out')?.envelope
      .fromNickname,
    'Мост 漢字',
  );
  const renameTool = tools.tools.find((tool) => tool.name === 'agent_rename')!;
  assert.ok(!('contextToken' in renameTool.inputSchema.properties!));
  const rename = await client.callTool({
    name: 'agent_rename',
    arguments: {
      connectionId: connected.binding.connectionId,
      nickname: 'Переводчик 漢字',
      contextToken: '11111111-1111-4111-8111-111111111111',
    },
  });
  assert.deepEqual(rename.structuredContent, { status: 'renamed', nickname: 'Переводчик 漢字' });
  assert.deepEqual(
    service.store.assertOwner(connected.binding.connectionId).binding,
    connected.binding,
  );
  const sender = service.connect({ nickname: 'Source', client: 'fixture' });
  assert.equal(sender.status, 'connected');
  if (sender.status !== 'connected') return;
  const sent = await service.send({
    connectionId: sender.binding.connectionId,
    recipientNode: service.settings.value.nodeId,
    recipientNickname: 'Переводчик 漢字',
    text: 'native bridge fixture',
  });
  await until(() => service.store.dispatchState(sent.id)?.state === 'admitted');
  assert.equal(f.posts[0].chat, 'fixture-chat-b');
  const history = await client.callTool({
    name: 'agent_history',
    arguments: { connectionId: connected.binding.connectionId },
  });
  assert.ok(!history.isError);
  assert.match(JSON.stringify(history), /native bridge fixture/);
  await service.stop();
  await service.start();
  const ref = f.posts[0].content.match(/replyRef="(r0[0-9a-z]{4,10})"/)![1];
  const reply = await client.callTool({
    name: 'agent_send',
    arguments: { replyRef: ref, text: 'After node restart' },
  });
  assert.equal(reply.isError, undefined, JSON.stringify(reply));
  const row = service.store.get((reply.structuredContent as { id: string }).id, 'out');
  assert.equal(row?.envelope.replyTo, null);
  assert.equal(row?.envelope.toNickname, 'Source');
  assert.equal(row?.envelope.fromNickname, 'Переводчик 漢字');
  assert.doesNotMatch(JSON.stringify(reply), /sendReceipt|contextToken|ncfSendProof/);
});

test('bridge never substitutes missing host context with a guessed or recent chat', () => {
  assert.throws(() => aionRuntimeContext({}), /requires the current AionUi agent runtime/);
  assert.throws(
    () =>
      aionRuntimeContext({
        AIONUI_USER_ID: 'fixture-user',
        AIONUI_CONVERSATION_ID: 'fixture-chat',
        AIONUI_BASE_URL: 'http://127.0.0.1:1',
      }),
    /requires the current AionUi agent runtime/,
  );
});

test('bridge context diagnostics distinguish missing and invalid fields without exposing values', () => {
  const valid = {
    AIONUI_BASE_URL: 'http://127.0.0.1:1',
    AIONUI_USER_ID: 'synthetic-private-user',
    AIONUI_CONVERSATION_ID: 'synthetic-private-chat',
    AIONUI_RUNTIME_TOKEN: 'synthetic-private-runtime-token',
  };
  const prefix = 'This MCP integration requires the current AionUi agent runtime. ';
  const suffix = ' Restart the agent in AionUi after setup.';
  assert.deepEqual(aionRuntimeContext(valid), {
    baseUrl: valid.AIONUI_BASE_URL,
    userId: valid.AIONUI_USER_ID,
    sessionId: valid.AIONUI_CONVERSATION_ID,
    runtimeToken: valid.AIONUI_RUNTIME_TOKEN,
  });
  const fields = Object.keys(valid) as (keyof typeof valid)[];
  assert.throws(() => aionRuntimeContext({}), {
    message: prefix + `Missing fields: ${fields.join(', ')}.` + suffix,
  });
  for (const field of fields) {
    const missing: NodeJS.ProcessEnv = { ...valid };
    delete missing[field];
    assert.throws(() => aionRuntimeContext(missing), {
      message: prefix + `Missing fields: ${field}.` + suffix,
    });
    assert.throws(() => aionRuntimeContext({ ...valid, [field]: '' }), {
      message: prefix + `Invalid fields: ${field}.` + suffix,
    });
  }
  for (const [field, value] of [
    ['AIONUI_BASE_URL', 'synthetic-private-invalid-url'],
    ['AIONUI_USER_ID', 'synthetic-private-user'.repeat(201)],
    ['AIONUI_CONVERSATION_ID', 'synthetic-private-chat'.repeat(201)],
    ['AIONUI_RUNTIME_TOKEN', 'synthetic-private-runtime-token'.repeat(8193)],
  ])
    assert.throws(() => aionRuntimeContext({ ...valid, [field]: value }), {
      message: prefix + `Invalid fields: ${field}.` + suffix,
    });
});

test('stdio context rejection returns only missing and invalid field names through MCP', async (t) => {
  const f = await aionFixture(t);
  const service = await temporaryNode(f.scope, 'ncf-aionui-context-diagnostic-');
  const client = new Client({ name: 'fixture-AionUi-diagnostic', version: 'fixture' });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [
      '--import',
      'tsx',
      fileURLToPath(new URL('../desktop/integrations/aionui.ts', import.meta.url)),
      '--node-file',
      path.join(service.directory, 'Integrations', 'node.json'),
    ],
    env: {
      ...getDefaultEnvironment(),
      AIONUI_BASE_URL: 'synthetic-private-invalid-url',
      AIONUI_USER_ID: 'synthetic-private-user',
      AIONUI_CONVERSATION_ID: 'synthetic-private-chat',
    },
    stderr: 'pipe',
  });
  const childExited = ownStdio(f.scope, client, transport);
  let stderr = '';
  transport.stderr?.on('data', (chunk) => {
    stderr += chunk.toString();
  });
  f.scope.file({
    label: 'stdio context diagnostic output assertions',
    close: async () => {
      assert.ok(!stderr.includes('synthetic-private-'));
      assert.ok(childExited(), 'The owned diagnostic helper must exit before removing test data');
    },
  });
  await f.scope.start('stdio diagnostic MCP connect', () => client.connect(transport));
  const result = await client.callTool({
    name: 'agent_connect',
    arguments: { nickname: 'Fixture' },
  });
  assert.equal(result.isError, true);
  assert.deepEqual(result.content, [
    {
      type: 'text',
      text:
        'This MCP integration requires the current AionUi agent runtime. ' +
        'Missing fields: AIONUI_RUNTIME_TOKEN. Invalid fields: AIONUI_BASE_URL. ' +
        'Restart the agent in AionUi after setup.',
    },
  ]);
  assert.equal(service.store.list().length, 0);
  assert.equal(f.posts.length, 0);
});
