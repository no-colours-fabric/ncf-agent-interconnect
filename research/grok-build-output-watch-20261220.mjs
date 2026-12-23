// Offline probe. No shell command, login, live agent or product configuration.
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { strict as assert } from 'node:assert';
import { runInNewContext } from 'node:vm';
import { fileURLToPath } from 'node:url';
const main = fileURLToPath(import.meta.url) === process.argv[1];
const file =
  (main ? process.argv[2] : undefined) ??
  '/Applications/Cursor.app/Contents/Resources/app/extensions/cursor-agent-host/dist/agent-host-daemon/dist/bin/daemon.cjs';
const s = readFileSync(file, 'utf8');
assert.equal(
  createHash('sha256').update(s).digest('hex'),
  'e8350106f1e5ffb7d627cbc3cbac25b3d2af81d14e91a53e051320fc98ef2d3f',
);
function part(start, stop, from = 0) {
  const i = s.indexOf(start, from),
    j = s.indexOf(stop, i + start.length);
  assert.ok(i >= 0 && j > i, start);
  return s.slice(i, j);
}
const re2 = part('RE2Flags=class _RE2Flags', '}});var import_promises23');
const observer = part('OUTPUT_NOTIFICATION_LIMIT=100', ',NotifyingBackgroundShellFactory=class');
const functions = [
  'msSince',
  'backgroundTaskProgressId',
  'truncateNotificationText',
  'formatMatchedTextDetail',
  'shouldEnableJobProgressNotifications',
  'shouldEnableJobCompletionNotifications',
  'getConfiguredOutputNotificationDebounceMs',
  'truncateUtf16Tail',
  'utf16CutAfter',
  'clampIndex',
  'splitsSurrogatePair',
  'isHighSurrogate',
  'isLowSurrogate',
].map((n) => part('function ' + n + '(', '}function ') + '}');
const source = [
  re2,
  ...functions,
  'TASK_PROGRESS_MARKER=":task_progress:"',
  observer,
  '({ShellOutputNotificationObserver,shouldEnableJobProgressNotifications,shouldEnableJobCompletionNotifications})',
].join(';\n');
const {
  ShellOutputNotificationObserver: Observer,
  shouldEnableJobProgressNotifications: enabled,
  shouldEnableJobCompletionNotifications: completion,
} = runInNewContext(
  source,
  { performance, setTimeout, clearTimeout, AgentType: { BACKGROUND: 'background' } },
  { timeout: 2000 },
);
assert.equal(enabled({}, 'local'), false);
assert.equal(enabled({ enableBackgroundTaskProgress: true }, 'local'), true);
assert.equal(enabled({ enableBackgroundTaskProgress: true }, 'background'), false);
assert.equal(completion({ disableBackgroundTaskFollowUp: true }), false);
export { Observer };
if (main) {
  const events = [];
  const obs = new Observer({
    conversationId: 'A',
    shellId: 71,
    config: { pattern: '^NCF_READY [0-9]+$', reason: 'Incoming signal', debounce_ms: 0 },
    registry: { enqueue: (e) => events.push(e) },
  });
  assert.equal(obs.getDebounceMs(), 5000);
  assert.equal(obs.limit, 100);
  obs.observe('ignore\nNCF_');
  assert.equal(events.length, 0);
  obs.observe('READY 1\n');
  assert.equal(events.length, 1);
  assert.ok(events[0].payload.detail.includes('NCF_READY 1'));
  assert.equal(events[0].payload.reason, 'task_progress');
  obs.observe('NCF_READY 2\nNCF_READY 3\n');
  assert.equal(events.length, 1);
  await new Promise((r) => setTimeout(r, 5200));
  assert.equal(events.length, 2);
  assert.ok(events[1].payload.detail.includes('NCF_READY 3'));
  assert.ok(!events[1].payload.detail.includes('NCF_READY 2'));
  for (let i = 4; i <= 100; i++) obs.observe('NCF_READY ' + i + '\n');
  assert.ok(events.every((e) => e.conversationId === 'A'));
  assert.ok(events.at(-1).payload.title.includes('limit reached'));
  const n = events.length;
  obs.observe('NCF_READY 101\n');
  obs.finish();
  assert.equal(events.length, n);
  console.log(
    'PASS: first match, grouped burst, exact conversation, default limit 100, no wake on 101',
  );
}
