// Offline probe for Grok Build 3.35.11. No network, user data, or application launches.
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { runInNewContext } from 'node:vm';
import { strict as assert } from 'node:assert';

const root = process.argv[2] ?? '/Applications/Cursor.app/Contents/Resources/app/out/vs/workbench';
function methods(surface, digest, helpers, names, env) {
  const src = readFileSync(root + '/workbench.' + surface + '.main.js', 'utf8');
  assert.equal(createHash('sha256').update(src).digest('hex'), digest);
  // Only the fixed, balanced snippets from the builds above.
  function extract(start) {
    const i = src.indexOf(start);
    assert(i >= 0, start);
    let depth = 0;
    for (let j = src.indexOf('{', i); j < src.length; j++) {
      if (src[j] === '{') depth++;
      if (src[j] === '}' && --depth === 0) return src.slice(i, j + 1);
    }
    throw Error(start);
  }
  if (names === 'enrollment') {
    const ide = surface === 'desktop';
    const key = ide ? 'Sde' : 'j_';
    assert.equal(src.includes(key + '.setRequestHandler('), !ide);
    assert.equal(src.includes(key + '.set('), !ide);
    const decl = extract(ide ? 'IFv=class{' : 'Nbp=class{');
    const emitter = class {
      fire() {}
    };
    return runInNewContext('new (' + decl.slice(4) + ')()', {
      K: emitter,
      ke: emitter,
      Ft: () => ({}),
    });
  }
  const defs = helpers.map((name) => extract('function ' + name + '(')).join('\n');
  return runInNewContext(
    defs +
      '\n({' +
      names
        .map((name) =>
          extract(
            name + (name.startsWith('async ') ? '(' : name.startsWith('_build') ? '(e){' : '(){'),
          ),
        )
        .join(',') +
      '})',
    env,
  );
}

const desktop = '6a0cda81e3369688ee24f121c9d334d69afa10201d07516170e884aeda52b9a4';
const glass = 'bcfa067c5f7e7e6c3b0969c72e3c9231363b6e05e9c269697437af6ef8cf97b6';
const ideEnrollment = methods('desktop', desktop, [], 'enrollment');
const glassEnrollment = methods('glass', glass, [], 'enrollment');
assert.equal(await ideEnrollment.requestEnabled(true), false);
assert.equal(await glassEnrollment.requestEnabled(true), false);
glassEnrollment.setRequestHandler(async (value) => {
  glassEnrollment.set(value);
  return value;
});
assert.equal(await glassEnrollment.requestEnabled(true), true);
assert.equal(glassEnrollment.enrolled, true);
assert.equal(ideEnrollment.enrolled, false);
assert.equal(await ideEnrollment.requestEnabled(true), false);
console.log('isolated enrollment objects: only the simulated Glass target changes');
for (const [surface, hash, helpers] of [
  ['desktop', desktop, ['dc', 'TJi', 'nBv']],
  ['glass', glass, ['ho', 'DKi', '$bp']],
]) {
  const rc = { enrolled: false };
  const api = methods(
    surface,
    hash,
    helpers,
    ['async maybeStopExtensionHostsForIdle', 'describeActiveAgentWork', 'onAgentWorkChanged'],
    { Sde: rc, j_: rc },
  );
  for (const [label, options, expectStop, expectRestart] of [
    ['idle', {}, 1, 0],
    ['focused', { focus: true }, 0, 0],
    ['early', { minutes: 29 }, 0, 0],
    ['memory above limit', { mem: 10.1 }, 0, 0],
    ['memory at limit', { mem: 10 }, 1, 0],
    ['unknown work kind', { kind: 'mcp' }, 1, 0],
    ['generation', { active: true }, 0, 1],
    ['native shell', { kind: 'shell' }, 0, 1],
    ['local subagent', { kind: 'subagent' }, 0, 1],
    ['cloud child', { kind: 'subagent', id: 'bc-x' }, 1, 0],
    ['unsettled', { pending: 1 }, 0, 1],
    ['enrolled', { rc: true }, 0, 1],
  ]) {
    let stop = 0,
      restart = 0;
    rc.enrolled = !!options.rc;
    const c = {
      ...api,
      environmentService: {},
      hostService: { hasFocus: !!options.focus },
      experimentService: {
        getDynamicConfig: () => ({
          idleMinutesToKillExtensionHost: 30,
          freeMemoryPercentageToKillExtensionHost: 10,
        }),
      },
      consecutiveIdleMinutes: options.minutes ?? 30,
      getFreeMemoryPercentage: async () => options.mem ?? 0.3,
      aiGenerationRegistryService: {
        inprogressAIGenerations: { value: options.active ? [1] : [] },
      },
      backgroundWorkService: {
        backgroundWorkItems: {
          value: options.kind ? [{ kind: options.kind, id: options.id ?? 'a' }] : [],
        },
        unsettledCompletionCount: { value: options.pending ?? 0 },
      },
      logService: { info() {} },
      cursorExtensionIsolationService: { getCursorExtensionsIsolationEnabled: () => true },
      stopExtensionHostsForIdle: async () => {
        stop++;
        return true;
      },
      restartExtensionHostsKilledForIdle: async () => {
        restart++;
      },
    };
    await c.maybeStopExtensionHostsForIdle();
    c.extensionHostsKilledForIdle = true;
    c.onAgentWorkChanged();
    assert.deepEqual([stop, restart], [expectStop, expectRestart], surface + ' ' + label);
  }
  console.log(surface, '12 idle decisions and 12 restart decisions passed');
}

class Record {
  constructor(data) {
    Object.assign(this, data);
  }
}
const api = methods(
  'desktop',
  desktop,
  ['z7u', 'HEf', 'GEf', 'WEf', 'VEf'],
  [
    'async _maybeDispatchBackgroundCompletions',
    '_buildBackgroundTaskCompletionAction',
    'async _runBackgroundTaskCompletionAction',
    'async _startMissingLocalExtensionHostsBounded',
  ],
  {
    AbortController,
    AbortSignal,
    mnt: 1000,
    ai: () => 'synthetic',
    ok: async (a, b, c, f) => f(),
    NHt: () => false,
    ETf() {},
    _c: () => ({}),
    rS: Record,
    hRn: Record,
    FTt: Record,
    LXe: { SHELL: 'shell' },
    pke: { SUCCESS: 'success' },
  },
);
for (const [scenario, expected] of [
  ['loaded', 'wake'],
  ['unloaded', 'composer_not_loaded'],
  ['live', 'live_turn'],
  ['decision', 'blocking_decision'],
  ['archived', 'archived'],
  ['not owner', 'none'],
  ['other chat', 'none'],
  ['legacy', 'not_nal'],
  ['no accessor', 'skipped'],
]) {
  const events = [];
  let pending = true;
  const target = 'A',
    handle = { composerId: target },
    data = {
      workspaceIdentifier: 'w',
      isNAL: scenario !== 'legacy',
      isArchived: scenario === 'archived',
    };
  const c = {
    ...api,
    _isBackgroundCompletionDispatchReleased: () => false,
    _ownsBackgroundCompletion: () => scenario !== 'not owner',
    _completionDispatchInFlightComposerIds: new Set(),
    _actionRequiredStoppedComposerIds: new Set(),
    _failedWakeComposerIds: new Set(),
    _pendingAwaitTaskIdsByComposerId: new Map(),
    _backgroundCompletionHoldReasons: new Map(),
    _userTurnStartsByComposerId: new Map(),
    _completionAbortControllers: new Map(),
    _composerDataService: {
      getComposerDataIfLoaded: () => data,
      getHandleIfLoaded: (id) => (id === target && scenario !== 'unloaded' ? handle : undefined),
      getComposerData: () => data,
      getIsBlockingUserDecision: () => scenario === 'decision',
    },
    _backgroundWorkService: {
      hasPendingCompletions: (id) => pending && id === target,
      pull: () => [
        {
          id: 'one',
          payload: { taskId: 'job', kind: 'shell', status: 'success', detail: 'Контроль-1' },
        },
      ],
      nack() {},
      ack(ids) {
        assert.equal(ids.join(','), 'one');
        pending = false;
        events.push('ack');
      },
    },
    _holdBackgroundCompletions: (id, reason) => events.push(reason),
    silenceBackgroundCompletionsForArchivedComposer: () => events.push('archived'),
    _hasLiveTurn: () => scenario === 'live',
    _composerUtilsService: { getHasPendingQuestionnaireAwaitingInput: () => false },
    _extensionService: {
      startMissingLocalExtensionHosts: async () => {
        events.push('start');
      },
    },
    _waitForPushRequestContextProviderRegistration: async () => events.push('provider'),
    _commitPairedCloudChildInboxCursor: async () => {},
    runIdleHooks() {},
    _requeueBackgroundCompletionWakeups: () => events.push('skipped'),
    // Simulate the generation boundary only. Never execute the model or the app.
    async _runWakeupAction(ctx, h, req) {
      if (scenario === 'no accessor') return 'skipped';
      assert.equal(h.composerId, target);
      await req.prepare({});
      assert.equal(req.action.action.case, 'backgroundTaskCompletionAction');
      assert.equal(req.action.action.value.completions[0].detail, 'Контроль-1');
      events.push('wake');
      return 'completed';
    },
  };
  await c._maybeDispatchBackgroundCompletions(scenario === 'other chat' ? 'B' : target);
  if (expected === 'wake') await c._maybeDispatchBackgroundCompletions(target);
  assert.deepEqual(
    events,
    expected === 'wake'
      ? ['start', 'provider', 'wake', 'ack']
      : expected === 'none'
        ? []
        : [expected],
    scenario,
  );
}
console.log(
  'desktop 9 background completion paths passed (mocked generation, services and host startup)',
);

const sub = methods(
  'glass',
  glass,
  [],
  ['async drainConversation', 'async runSubscriptionNotificationAction'],
  {
    AbortController,
    Ea: { Composer: 1 },
    yw: 'trust',
    bgg: 'service',
    CJb: 1,
    hkt: 1,
    bSg: () => false,
    Y0: Record,
    $9s: Record,
    sd: () => ({}),
    qn: () => 'synthetic',
    sR: async (a, b, c, f) => f(),
  },
);
for (const [scenario, expected] of [
  ['target', 'load provider wake commit ack'],
  ['missing', 'defer'],
  ['archived', 'archived'],
  ['child', 'refuse'],
  ['untrusted', 'load defer'],
  ['live', 'load busy'],
  ['decision', 'load busy'],
  ['no data', 'load skipped'],
]) {
  const events = [];
  const check = (id) => assert.equal(id, 'A');
  const header = {
    isArchived: { value: scenario === 'archived' },
    subagentParentId: scenario === 'child' ? 'parent' : undefined,
  };
  const c = {
    ...sub,
    agentRepositoryService: {
      getAgentHeader: (id) => {
        check(id);
        return scenario === 'missing' ? undefined : header;
      },
      async loadAgent(id) {
        check(id);
        events.push('load');
        return {
          header,
          composerDataHandle: { composerId: id },
          dispose() {},
          workspaceFactory: {
            load: async () => ({
              instantiationService: {
                invokeFunction: (f) =>
                  f({
                    get: (key) =>
                      key === 'trust' ? { isWorkspaceTrusted: () => scenario !== 'untrusted' } : c,
                  }),
              },
            }),
          },
        };
      },
    },
    logService: { warn() {}, info() {} },
    _composerDataService: {
      getComposerData: () => (scenario === 'no data' ? undefined : {}),
      getIsBlockingUserDecision: () => scenario === 'decision',
    },
    _hasLiveTurn: () => scenario === 'live',
    _composerUtilsService: { getHasPendingQuestionnaireAwaitingInput: () => false },
    _subscriptionWakeupAbortControllers: new Map(),
    _waitForPushRequestContextProviderRegistration: () => events.push('provider'),
    async _runWakeupAction(ctx, h, r) {
      check(h.composerId);
      await r.prepare({});
      assert.equal(r.action.action.value.notifications[0].text, 'Контроль-2');
      events.push('wake');
      return 'completed';
    },
    notInCatalogStreaks: new Map(),
    busyStreaks: new Map(),
    bumpStreak: () => 1,
    scheduleDispatch: () => events.push('defer'),
    settleArchived: () => events.push('archived'),
    queue: {
      clear() {},
      pull: (id) => {
        check(id);
        return [{ id: 'msg', payload: { offset: 42 } }];
      },
      ack: () => events.push('ack'),
      nack() {},
    },
    mailboxService: {
      deferConversation: () => events.push('refuse'),
      async commitOffset({ conversationId, offsets }) {
        check(conversationId);
        assert.equal(offsets.join(','), '42');
        events.push('commit');
        return true;
      },
    },
    planTurn: (id, batch) => ({ batch, notifications: [{ text: 'Контроль-2' }], mode: 'inline' }),
    recordTurn() {},
    recordSettled() {},
    requeueBusy: (id, h) => events.push(h),
  };
  await c.drainConversation('A', new AbortController().signal);
  assert.equal(events.join(' '), expected, scenario);
}
console.log(
  'glass 8 subscription routing paths passed (mocked inbox, catalog, services and generation)',
);
