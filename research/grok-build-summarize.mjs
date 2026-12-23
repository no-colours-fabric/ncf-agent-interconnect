// Offline routing checks for Grok Build 3.35.11. No live chat, IPC or model.
import { strict as assert } from 'node:assert';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { runInNewContext } from 'node:vm';
import { Observer } from './grok-build-output-watch-20261220.mjs';

const root = '/Applications/Cursor.app/Contents/Resources/app/out/vs/workbench';
class Message {
  constructor(data) {
    Object.assign(this, data);
  }
}
const id = 'B';
const handle = { composerId: id, data: { status: 'none' } };
for (const [surface, hash] of [
  ['desktop', '6a0cda81e3369688ee24f121c9d334d69afa10201d07516170e884aeda52b9a4'],
  ['glass', 'bcfa067c5f7e7e6c3b0969c72e3c9231363b6e05e9c269697437af6ef8cf97b6'],
]) {
  const src = readFileSync(root + '/workbench.' + surface + '.main.js', 'utf8');
  assert.equal(createHash('sha256').update(src).digest('hex'), hash);
  const glass = surface === 'glass';
  function extract(start) {
    const i = src.indexOf(start);
    assert(i >= 0, start);
    let depth = 0;
    for (let j = src.indexOf('{', i); j < src.length; j++) {
      if (src[j] === '{') depth++;
      if (src[j] === '}' && !--depth) return src.slice(i, j + 1);
    }
    throw Error(start);
  }
  const helpers = glass ? ['gzf', 'kHb', 'CHb', 'wHb'] : ['z7u', 'HEf', 'GEf', 'WEf'];
  const reason = { TASK_PROGRESS: 'progress' },
    kind = { SHELL: 'shell' },
    status = { SUCCESS: 'success' };
  const build = runInNewContext(
    helpers.map((k) => extract('function ' + k + '(')).join('\n') +
      '\n({' +
      extract('_buildBackgroundTaskCompletionAction(' + (glass ? 't' : 'e') + '){') +
      '})',
    {
      Mst: reason,
      yLe: reason,
      sAt: kind,
      LXe: kind,
      pke: status,
      rUe: status,
      Y0: Message,
      B9s: Message,
      $sn: Message,
      rS: Message,
      hRn: Message,
      FTt: Message,
    },
  );
  const bridge = runInNewContext(
    '({' + extract('sendThroughAgentRepository(' + (glass ? 't' : 'e') + '){') + '})',
  );
  for (const text of ['/summarize', '/compact', 'NCF_COMPACT_PENDING']) {
    const events = [];
    const obs = new Observer({
      conversationId: id,
      shellId: 7,
      config: { pattern: '^' + text + '$', reason: 'Check' },
      registry: { enqueue: (e) => events.push(e) },
    });
    obs.observe(text + '\n');
    obs.finish();
    assert.equal(events.length, 1);
    assert.equal(events[0].conversationId, id);
    const { action } = build._buildBackgroundTaskCompletionAction([events[0].payload]);
    assert.equal(action.case, 'backgroundTaskCompletionAction');
    const [event] = action.value.completions;
    assert.equal(event.reason, 'progress');
    assert(event.detail.includes(text));

    // Begin after the bridge transport. No bridge enablement or authorization is attempted.
    const calls = [];
    const service = {
      triggerManualSummarization: (h) => calls.push(['summary', h.composerId]),
      noteComposerDraftWillSubmit() {},
      appendQueuedHumanMessage() {},
      submitChatMaybeAbortCurrent: async (target, body) => calls.push(['text', target, body]),
    };
    const agent = {
      composerDataHandle: handle,
      dispose() {},
      summarize: () => service.triggerManualSummarization(handle),
      submitMessage: async (body) => calls.push(['text', id, body]),
    };
    if (glass) {
      const local = runInNewContext(
        '({' +
          extract('async submitMessage(t,e){var n=[];try{const r=this._requireLoadedAgent()') +
          '})',
        {
          Yvu: () => {},
          Fde: () => false,
          Qv: 1,
          a$e: () => 'ungated',
          myn: () => ({}),
          crypto: { randomUUID: () => 'test' },
          Xvu: (_, err) => {
            if (err) throw err;
          },
        },
      );
      local._requireLoadedAgent = () => ({
        agentId: id,
        composerDataHandle: handle,
        workspaceFactory: {
          workspace: {
            value: { instantiationService: { invokeFunction: (fn) => fn({ get: () => service }) } },
          },
        },
      });
      agent.submitMessage = local.submitMessage.bind(local);
    }
    const result = bridge.sendThroughAgentRepository({
      args: { threadId: id, text },
      agentHeader: { source: 'local', status: { value: 'idle' }, name: { value: 'B' } },
      agentRepositoryService: {
        getAgent: (target) => {
          assert.equal(target, id);
          return agent;
        },
      },
    });
    assert.equal(result.outcome, 'submitted');
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(calls, [['text', id, text]]);
    calls.length = 0;
    // Replay only the input branch with an already parsed, plain-text draft.
    if (glass) {
      const fn = extract('v=T=>{if(m||c)return;const I=wNf(T,').slice(2);
      runInNewContext('(' + fn + ')', {
        m: false,
        c: false,
        wNf: () => ({ commands: [], text }),
        r: false,
        g: service,
        n: agent,
        i: {},
        s: { recordPrompt() {} },
        l: () => calls.push(['text', id, text]),
      })();
    } else {
      const part = extract('if(!e.bubbleId&&/^(?:\\/summarize|\\/compact)');
      runInNewContext('(()=>{' + part + '})()', {
        e: {},
        Lh: text,
        T: () => false,
        kl: null,
        t: { composerChatService: service },
        Zr: handle,
      });
    }
    assert.deepEqual(
      calls,
      text.startsWith('/') ? [['summary', id]] : glass ? [['text', id, text]] : [],
    );
    console.log(
      surface,
      text,
      'shell: progress, bridge: text, draft:',
      calls[0]?.[0] ?? 'no summary',
    );
  }
}
