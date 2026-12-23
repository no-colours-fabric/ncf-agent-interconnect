import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import path from 'node:path';
import WebSocket from 'ws';
import { OwnerQueueSteer } from './owner.mjs';

// Invoked only for an explicit probe in the current chat, by the assistant in that chat.
const threadId = process.env.CODEX_THREAD_ID;
const profile = process.env.CODEX_HOME;
if (!/^[a-f0-9-]{36}$/i.test(threadId ?? '') || !profile || !path.isAbsolute(profile)) {
  throw new Error('This check requires the current Codex chat and its profile.');
}
const endpoint = path.join(profile, 'app-server-control', 'app-server-control.sock');
const socket = new WebSocket('ws+unix://localhost' + endpoint + ':/rpc', {
  handshakeTimeout: 5000,
});
await once(socket, 'open');
const pending = new Map();
let sequence = 0;
function request(method, params) {
  const id = ++sequence;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(new Error(method + ' reply missing; do not resend.'));
    }, 10000);
    pending.set(id, { resolve, reject, timer });
    socket.send(JSON.stringify({ id, method, params }));
  });
}
socket.on('message', (data) => {
  const reply = JSON.parse(data.toString());
  const call = pending.get(reply.id);
  if (!call) return;
  pending.delete(reply.id);
  clearTimeout(call.timer);
  if (reply.error) call.reject(new Error(reply.error.message));
  else call.resolve(reply.result);
});
function disconnect() {
  for (const call of pending.values()) {
    clearTimeout(call.timer);
    call.reject(new Error('Disconnected; check the chat before another probe.'));
  }
  pending.clear();
}
socket.on('close', disconnect);
socket.on('error', disconnect);
try {
  await request('initialize', {
    clientInfo: { name: 'ncf_current_chat_probe', version: '1' },
    capabilities: { experimentalApi: true },
  });
  socket.send(JSON.stringify({ method: 'initialized', params: {} }));
  const { thread } = await request('thread/read', { threadId, includeTurns: false });
  const { data } = await request('thread/turns/list', {
    threadId,
    limit: 1,
    sortDirection: 'desc',
  });
  const turn = data[0];
  if (thread.id !== threadId || thread.status?.type !== 'active' || turn?.status !== 'inProgress') {
    throw new Error('The shared server has no active turn for this chat. No probe was submitted.');
  }
  const id = randomUUID();
  const text =
    'Локальная проверка JS по запросу владельца. Контрольная строка — ' +
    id +
    '.\nКонец тестового сообщения.';
  const input = [{ type: 'text', text, text_elements: [] }];
  let accepted;
  const owner = new OwnerQueueSteer(async (method, params) => {
    const reply = await request(method, params);
    if (method === 'turn/steer') accepted = reply.turnId;
    return reply;
  });
  owner.expect({ threadId, turnId: turn.id, clientUserMessageId: id, input });
  // The sender supplies the signal immediately after confirmed enqueue. No UI operation or
  // subscription to other chats is involved. Only the newly authorized ID can be steered.
  await request('thread/queue/add', { threadId, clientUserMessageId: id, input });
  await owner.queueChanged(threadId);
  if (accepted !== turn.id)
    throw new Error('No matching active-turn acknowledgement. Inspect the chat.');
  const rows = (await request('thread/queue/list', { threadId })).data;
  if (rows.some((row) => row.clientUserMessageId === id))
    throw new Error('Probe row is still queued.');
  console.log(
    JSON.stringify({
      clientMessageId: id,
      originalTurnId: turn.id,
      acceptedInOriginalTurn: true,
      probeRowRemoved: true,
    }),
  );
} finally {
  socket.close();
}
