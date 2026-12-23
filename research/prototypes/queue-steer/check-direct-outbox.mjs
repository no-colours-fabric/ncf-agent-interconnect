import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';

// The fixture stands in for a desktop-owned handler. Only the synthetic sender
// persists work before restart. The recipient's native queue is never written here.
export async function checkDirectOutbox({
  target,
  other,
  workspace,
  profile,
  busyControl,
  releaseControl,
  input,
  list,
  matches,
  completed,
  modelSaw,
  restart,
}) {
  const offer = {
    threadId: target,
    clientUserMessageId: randomUUID(),
    input: input('After restart\n  Получатель\n  終𠀀'),
  };
  const saved = path.join(profile, 'fixture-outbox.json');
  await writeFile(saved, JSON.stringify(offer), { flag: 'wx', mode: 0o600 });
  const owner = await restart();
  const pending = JSON.parse(await readFile(saved, 'utf8'));
  const coldBody = pending.input[0].text;
  const status = async (threadId) =>
    (await owner.request('thread/read', { threadId, includeTurns: false })).thread.status.type;
  const copies = async (threadId, id, body) =>
    (await list(owner, threadId, 'thread/items/list')).filter((row) => matches(row.item, id, body));
  const emptyQueue = async (threadId) =>
    assert.deepEqual(await list(owner, threadId, 'thread/queue/list'), []);
  const resume = (threadId) => owner.request('thread/resume', { threadId, excludeTurns: true });

  await resume(other);
  const busy = (await owner.request('turn/start', { threadId: other, input: input(busyControl) }))
    .turn;
  const reasoning = (e) =>
    e.method === 'item/reasoning/summaryTextDelta' && e.params.turnId === busy.id;
  await owner.wait(reasoning);
  assert.equal(await status(target), 'notLoaded');
  await emptyQueue(target);
  assert.equal((await resume(pending.threadId)).thread.id, pending.threadId);
  assert.equal(await status(target), 'idle');
  const cold = (await owner.request('turn/start', pending)).turn;
  await owner.wait(completed(cold.id));
  assert.deepEqual(
    (await copies(target, pending.clientUserMessageId, coldBody)).map((r) => r.turnId),
    [cold.id],
  );
  assert.ok(modelSaw(coldBody));
  assert.equal((await copies(other, pending.clientUserMessageId, coldBody)).length, 0);
  assert.ok(!owner.history.some(completed(busy.id)));
  await emptyQueue(target);

  const id = randomUUID();
  const body = '始𠀀\n'.repeat(16384);
  const result = await owner.request('turn/steer', {
    threadId: other,
    expectedTurnId: busy.id,
    clientUserMessageId: id,
    input: input(body),
  });
  assert.equal(result.turnId, busy.id);
  releaseControl.resolve();
  const admitted = await owner.wait(
    (e) =>
      e.method === 'item/completed' &&
      e.params.threadId === other &&
      e.params.turnId === busy.id &&
      matches(e.params.item, id, body),
  );
  const finished = await owner.wait(completed(busy.id));
  assert.ok(owner.history.indexOf(admitted) < owner.history.indexOf(finished));
  assert.deepEqual(
    (await copies(other, id, body)).map((r) => r.turnId),
    [busy.id],
  );
  assert.equal((await copies(target, id, body)).length, 0);
  assert.ok(modelSaw(body));
  await emptyQueue(other);
  console.log(
    JSON.stringify({
      direct: true,
      coldAfterRestart: 1,
      sameTurnCopies: 1,
      nativeQueuedCopies: 0,
      otherChatCopies: 0,
      modelSawBoth: true,
      bodyUtf16Units: body.length,
    }),
  );

  // Deliberate negative control in a separate disposable chat. Repeat the identical
  // request after confirmed completion and count native turns as well as saved items.
  const replayThread = (await owner.request('thread/start', { cwd: workspace })).thread.id;
  const replayId = randomUUID();
  const replayBody = 'Isolated turn/start replay control ' + randomUUID();
  const params = {
    threadId: replayThread,
    clientUserMessageId: replayId,
    input: input(replayBody),
  };
  const first = (await owner.request('turn/start', params)).turn;
  await owner.wait(completed(first.id));
  let second, rejection;
  try {
    second = (await owner.request('turn/start', params)).turn;
  } catch (error) {
    if (!error.message.startsWith('turn/start:')) throw error;
    rejection = error.message;
  }
  if (second) await owner.wait(completed(second.id));
  const repeated = await copies(replayThread, replayId, replayBody);
  const started = owner.history.filter(
    (e) => e.method === 'turn/started' && e.params.threadId === replayThread,
  );
  console.log(
    JSON.stringify({
      rawTurnStartReplay: true,
      acceptedAgain: Boolean(second),
      sameTurn: second ? first.id === second.id : null,
      startedTurns: started.length,
      ordinaryCopies: repeated.length,
      rejection,
    }),
  );
}
