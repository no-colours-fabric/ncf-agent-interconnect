# Development

LLM-optimized documentation: [llms.txt](../llms.txt).

This is the entry point for engineers working on the application. The primary
[user guide](usage.md) describes work in AI chats; the separate [setup guide](setup.md)
covers installation, client configuration and optional pairing from the owner's
point of view. Product operation does not require the source workflow below.

## Recoverable tool contracts

Publish exact parameter names and types. The MCP catalog, validation, adapters and
`node_status({"tool":"agent_connect"})` help must agree. Include an explicit
first call in initialization instructions even when the client hides schemas.
Use `agent_connect({"nickname":"Dana"})` to register the current chat. No
pre-existing sender is required.

Validate every command before an action. For missing, unknown, mistyped or
incompatible arguments, give the reason, a valid example and `executed: false`.
Include examples in plain MCP text and structured results, and in CLI JSON.
Keep examples synthetic. Never echo argument values, credentials or chat
capabilities. Never infer consent for a transfer, reset or deletion. Distinguish
input errors from runtime refusal and uncertain admission. A missing response
does not authorize a retry. Exercise every example against its actual schema
and test both direct and schema-hidden calls when changing a contract.

## Compact and notification contracts

- CLI Compact and notifications use distinct grants. Scope every operation lookup to its original node and normalized name. Checking the result must never start a new operation.
- Only the installed application registers the dedicated launcher directory in the user PATH. Standalone test nodes and alternate data directories must leave the working environment unchanged.

- `agent_compact({})` starts native compaction of the calling chat. End that turn so the client can become idle. To target another agent use `agent_compact({agent: "Dana", waitMs: 15000})`. Add `node` for a paired peer. A caller using a manual binding supplies its own connection capability as for history.
- Check a pending result with `agent_compact({operationId, waitMs: 15000})` on the same node. The maximum wait per call is 25 seconds. Only `completed` confirms native completion. A rejected request or changed binding returns `failed`. Clients without a native route return `unsupported`. Querying an operation never issues another native command.
- MCP initialization advertises script notifications. `node_status.cli` provides the launcher path, syntax and permission guidance. The [notification commands](usage.md#send-a-notification-from-a-script) use a recipient grant scoped to the node UUID and normalized name. The grant is separate from the MCP credential. A script with local user access shares that user's trust boundary.
- A notification has the system marker and no reply address, files or reply link. An ordinary registered agent with the same display name keeps its own address and history. Both nodes must support notifications for a paired delivery.

## Platform parity

Deliver the same user-visible capabilities on macOS, Windows and Linux. Keep
decisions about who receives a feature in shared code. Isolate differences in
shell syntax, paths, permissions and native APIs in the platform implementation.
Use the actual client capability when deciding whether an action is available.
A successful build on one system does not establish support on another.

For each change, check the equivalent workflow on every supported system.
Cover platform branches in shared tests and exercise the same behavior in each
native package verifier. A missing host capability must be documented with the
observed limitation and test evidence. Never silently skip a platform or count
an untested workflow as a pass.

## Engineering documentation map

| Area                           | References                                                                                                                                   |
| ------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------- |
| Source structure and contracts | [Architecture](architecture.md), [requirements](requirements.md), [message protocol](message-protocol.md), [transport protocol](protocol.md) |
| Client integration             | [MCP setup integration](mcp-setup-integration.md), [AionUi adapter](aionui-adapter.md)                                                       |
| Pairing implementation         | [Pairing protocol](pairing.md)                                                                                                               |
| Documentation research         | [User workflow findings](workflow-research.md)                                                                                               |
| Tests and release work         | [Testing](../TESTING.md), [verification](verification.md), [binary releases](binary-release.md), [Windows builds](windows-release.md)        |

Historical QA notes and research in `docs/` and `research/` record particular
investigations. They are not the instructions for a product user. Keep new
implementation and test notes in this engineering area; put owner-facing setup
steps in [setup](setup.md) and task workflows in the [user guide](usage.md).

Keep model-facing MCP instructions, tool descriptions and adapter prompts short and imperative.
Describe the action and its arguments. Keep transport details, delivery guarantees and diagnostics
in the application and engineering references. For a send-only task, `accepted: true` ends the turn.
Never assign delivery monitoring, receipt checks or retries of an uncertain send to the model.
Review the actual MCP instructions, tool schemas, results and errors, as well as messages
inserted directly into chats by adapters and plugins. Test the emitted connection notice
separately from the tool response. Mention only the fields needed for that action.

Use Node.js 22.12 or later and npm. `npm ci` installs the exact versions in
`package-lock.json`; Electron supplies the runtime in binary packages.

The build toolchain pins `electron-builder` to `27.0.0-alpha.14`. This prerelease
updates the legacy ASAR, download and Squirrel dependency chains that produced
deprecated-package warnings in version 26. Scoped overrides pin `minimatch` to
11.0.3 and ASAR's `glob` to 14.0.3 to address
[GHSA-g3hv-75wg-m249](https://github.com/advisories/GHSA-g3hv-75wg-m249) and
[GHSA-3g3m-2fjr-6pw4](https://github.com/advisories/GHSA-3g3m-2fjr-6pw4).
Review these overrides when updating the builder. Changes to this toolchain
require native package and packaged-UI verification on macOS and Windows.
The builder configuration sets `publish: null` because the application has no
automatic updater. Release assets are uploaded separately; the builder must not
infer an update feed from the repository URL.

```sh
npm run check
npm audit --audit-level=moderate
npm test
npm run build
npm run test:ui
```

`npm run format` applies the shared Prettier style. `npm run check` checks types
and formatting.

`npm run app` builds and opens a development app. For an isolated instance after
building, use `npx electron . --data-dir <an-empty-test-directory>`. Do not use a
live node data directory for fixtures.

## Agent addressing and delivery

The **node UUID and case-insensitive agent name** form the only stable address
for messages, replies, attachments and queued work. The same name on another
node identifies a different recipient. Follow the [message protocol](message-protocol.md)
for name changes and reuse.

- **Address.** NCF Agent Interconnect keeps accepted messages for the named
  mailbox while the agent is disconnected, the client is busy or the node is
  offline. NCF resumes delivery when the current channel becomes ready. The
  sender and the receiving model have no delivery monitoring duties.
- **Authority.** Each delivery attempt must use the exact chat currently
  authorized for that address. A reconnect or approved transfer with history
  preserves the queue, message IDs, attachments, receipts and remaining retry
  allowance across changes of chat, application, profile, process, adapter,
  connection ID or binding generation. Revoke the old channel. A stale callback
  cannot send, receive or confirm on behalf of the new channel.
- **Readiness.** Track [presence](agent-presence.md), the ability to accept
  input now and confirmed receipt separately. A saved address or a successful
  connection alone proves neither immediate readiness nor receipt.
- **Recovery.** For a message eligible for automatic recovery after uncertain
  admission, allow one retry with a possible-duplicate warning through the
  current authorized channel. Preserve the original message ID and one history
  entry. A verified receipt cancels any pending retry. Changing channels alone
  neither proves failure nor authorizes another retry. Apply the
  [adapter requirements](adapter-requirements.md) before releasing content.
- **Deletion and reset.** Explicit deletion or a confirmed fresh start ends
  outstanding local delivery for the cleared mailbox. Reusing the name must
  never restore cleared messages. Remote queues and content already released
  to a client remain subject to the limits in the message protocol.

**Acceptance case.** Queue a task with an attachment for an agent in chat A.
Transfer the agent with history to chat B in another application. Deliver the
pending task and a reply sent using the original Reply-To address to B only.
Repeat with an eligible unconfirmed attempt. Verify one marked retry across
reconnects and restarts, zero retries after confirmed receipt and no revival
of cleared work after a reset.

## Test scopes

- `test-desktop` exercises real loopback MCP clients and two or three isolated
  TLS nodes, ownership, transfers, history, file verification and restart recovery.
  Packaging fixtures check builder filters, file lists and ASAR unpack rules with
  the overridden dependencies.
- Adapter fixtures validate exact targets, complete message envelopes, busy/idle
  behavior and uncertain admission. They do not prove a live model client UI.
- `scripts/test-desktop-ui.mjs` opens the actual Electron app with temporary data.
  It tests the renderer, local and remote messages, files, receipt counters and
  continued exchange after closing the window.
- `scripts/verify-release.mjs` extracts the packaged app outside the checkout and
  runs its shipped runtime against isolated nodes and the bundled plugin.

For a packaged GUI check, set `INTERCONNECT_TEST_EXECUTABLE` to the built app
executable before running `npm run test:ui`.

On macOS, run Electron GUI tests in an authorized desktop GUI environment. In
Codex, use an approved `require_escalated` execution rather than the restricted
sandbox. A restricted launch can abort during macOS application registration,
before a test window exists. Record that launch as failed, retain its phase and
available PIDs, and inspect the failure before another launch. Do not retry
automatically or disable Electron or operating-system security controls.

## Source layout

| Path                   | Purpose                                         |
| ---------------------- | ----------------------------------------------- |
| `desktop/core`         | Transport, MCP, persistence, files and adapters |
| `desktop/integrations` | Client-hosted integration plugin                |
| `desktop/main`         | Electron lifecycle and native boundaries        |
| `desktop/renderer`     | React and Material UI interface                 |
| `desktop/shared`       | Typed contracts and schemas                     |
| `scripts`              | Build, verification and release tooling         |
| `test-desktop`         | Isolated product tests                          |

Follow [AGENTS.md](../AGENTS.md) and [CONTRIBUTING.md](../CONTRIBUTING.md).

### Updating client integrations

Refresh NCF-owned runtime files when the node starts. Keep stable paths for the
OpenCode v1 plugin, Claude Code marketplace and hooks, and the notification
launcher. Cursor and Grok Build, Cursor Agent in AionUi and the ChatGPT hook
use the installed package directly. A running client may need to restart before
it loads new code.

After each installed package change, upgrade NCF settings before the first
Applications or Overview check. Only use selections saved by Connect or Apply
and verified OpenCode v2 targets. Reuse setup previews, stale-file checks,
private backups and rollback. Add missing managed settings only to matching integrations. Never restore
removed allow rules during upgrades. Only the new OpenCode Compact rule is
eligible for this migration, subject to existing restrictions. Keep all routine
grants visible for explicit setup. Preserve disabled servers, restrictions,
other settings and the selected profile. New connections and replacements
still require the owner. Ordinary startup and status probes remain read-only
for client settings. Track the installation independently of notice dismissal.

For each saved OpenCode v2 target, verify the managed settings, node identity,
private files and previous asset before replacing the plugin. Keep the generation,
credential and session fingerprints unchanged. During replacement, record the
two allowed hashes in the private registry. Finish an interrupted replacement
on the next startup. An unavailable profile must not block another profile.
Check capabilities on the active connection before sending a new command.
Respect explicit restrictions on optional tools such as Compact.
Keep both OpenCode versions visible independently while a saved integration
awaits registration or a required settings update.

## Interface layout

When adding an alert to an application card, connect its visible state to the
existing two-column span in the shared application card grid. A card with a
visible alert spans two columns when the grid has three or more columns. Each
card spans one column in a one- or two-column grid. A card without a visible
alert spans one column at every width.

## UI localization

The renderer supports switchable interface languages. English is the default
and the fallback when a key is missing. A selector at the bottom of the left
sidebar changes the language; the choice is stored in the Electron application
profile (renderer `localStorage`) and survives restarts.

Conventions:

- Add every user-visible string in `desktop/renderer/main.tsx` through the `t`
  helper, keyed by an entry in `desktop/renderer/i18n/messages.ts`.
- Provide every key in every dictionary under `desktop/renderer/i18n`.
  Supported locales: English, Russian, Chinese (Simplified, `zh-CN`), French,
  German, Italian, Spanish, Kazakh, Japanese, Portuguese (Brazil, `pt-BR`),
  Korean, Turkish, Polish, Dutch and Ukrainian. Add a new locale by creating
  its dictionary and registering it in `desktop/renderer/i18n/index.ts`.
- Never translate user text: agent names, nicknames, message bodies, file names,
  node IDs, addresses and UUIDs stay as-is.
- MCP instructions are served in English and are not localized.
- `desktop/renderer/i18n` is bundled only into the renderer; it must not import
  from `desktop/core`.

Locale coverage is checked by `test-desktop/i18n.test.ts` (fallback, dictionary
and placeholder parity, storage failures and literal interpolation). Run the
renderer check with:

```sh
node scripts/test-desktop-ui-locale.mjs
```

It checks all fifteen languages across six pages, the HTML language attribute,
language persistence across restart, preserved user content and MCP snippets,
layout at the supported minimum window size, and recovery from denied or full
profile storage. Overview and agent screenshots are saved under `release/`;
configuration snippets and temporary credentials are excluded from the report.
`INTERCONNECT_TEST_EXECUTABLE` selects a native packaged executable for the same
check. Source mode reports `packaged: false` and is not native verification.

UI test profiles request ephemeral ports so they can run beside a working node.
Client setup checks also need temporary home and client configuration locations;
an isolated node data directory alone does not isolate the client's files.
Dictionary parity checks structure, not linguistic quality. Renderer translation
does not change MCP instructions, core diagnostic strings or the operating
system's own dialogs.

## Cursor follow-up recovery

An original native Cursor follow-up with a verified prompt hash and missing
confirmation qualifies for one marked retry. On reconnect or approved transfer
with history, retain the original attempt as evidence and reserve the retry
through the current channel. Preserve the envelope, attachments and reply address.
A matching confirmation before retry cancels it. A released retry requires its
own receipt. Legacy attempts without proof and uncertain MCP reads stay held.

## Independent inbox progress

Select available rows in timeline order across page boundaries. Keep held rows
in history and exclude their bodies from reads. Report a blocked inbox when
only held rows remain. A missing OpenCode v2 projection frees the session for
new work while bounded, current-runtime evidence can still complete that attempt.
After a Codex reconnect, match the original queue ID and payload in the exact
thread and profile adapter under the current mailbox authority. Never enqueue
another copy to obtain a receipt.

## History reset storage

Agent storage format 5 extends the existing dispatch row with a bounded delivery attempt ID and metadata. Reservation is atomic across all incoming IDs; sealed and issued phases distinguish safe pre-release cancellation from uncertainty. The receipt writer is shared with the existing Claude path. Formats 0–4 migrate inside one SQLite transaction; old binaries reject format 5. Back up a stopped node before a real upgrade and never open an upgraded profile with an older binary.

Agent storage format 3 migrates formats 1 and 2 inside one SQLite transaction. Legacy
transfer requests acquire the default preserve-only mode; new occupied-name
requests issue separate preserve and reset tokens. Older binaries reject format
3 rather than ignore its deletion markers and agent incarnations. Test migrations only in isolated
profiles; back up a stopped node before a real upgrade.

Reset never modifies `sqlite_sequence`. Its rollback tests cover owner/history,
approval tokens, deletion markers and file-cleanup jobs together. Cleanup runs
only after commit with an exclusive file-operation lease; shared readers hold
leases through snapshot validation/insertion and copy/receive completion.
Dependent peer chunk readers can join an active read lease so waiting cleanup
cannot deadlock two receiving nodes. Cleanup failures retain durable tasks for
startup or the next file-operation/commit event; no agent polling is scheduled.
Modified copies and referenced content are retained. These source fixtures do
not establish native client or packaged application verification.

Format 3 adds a durable incarnation to each local agent. It is replaced on a
fresh start or delete/recreate, and is included in pending-send guards and the
local-only snapshot/history cache identity. It is never printed in the normal
interface or sent in peer directories. Raw message and timeline sequences stay
monotonic. Two-phase explicit-clear previews bind the exact target identities
and raw message row set; the renderer must refresh a stale preview without
automatically confirming it. Server-side MCP session keys and privileged IPC
sender identity prevent confirmation capabilities crossing requester channels.
Source and model/render tests cover confirmation, cancellation and external
MCP deletion. They do not establish Electron GUI or native package verification.
