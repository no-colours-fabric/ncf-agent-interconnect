# Message protocol

LLM-optimized documentation: [llms.txt](../llms.txt).

The local interface uses authenticated Streamable HTTP MCP. Tool names are
`node_status`, `node_peers`, `agent_connect`, `agent_read`, `agent_history`,
`agent_send`, `attachment_receive`, `connection_events`, `agents_list` and
`agent_disconnect` and `agent_clear_history`.

`agents_list` reads the event-fed agent directories of this node and explicit
peers. `agent_disconnect` releases only the current binding while retaining history.
Remote duplicate-name warnings do not block `agent_connect`. See
[agent directories and presence](agent-presence.md) for liveness, negotiation,
pagination and native verification.

`agent_connect` accepts a user-chosen name. Client integrations supply the exact
chat context. The model keeps returned connection and transfer capabilities;
the user does not copy internal IDs. An occupied name offers two choices:

- Transfer: preserve its history, revoke the old binding and notify the old chat.
- Start fresh: delete its old local MCP history and queued output, then bind the
  name as a new agent and notify the old chat that its connection is disabled.

Both require explicit user approval. `nickname_in_use` includes `choices`, each
with `mode` (`transfer` or `reset`) and its own `transferId`. Repeat with the
returned `connectionId`, the selected choice's `transferId` and
`confirmTransfer: true`. Only the reset choice additionally sets
`resetHistory: true`. The top-level `transferId` remains preserve-only, including
requests created before this feature. Tokens cannot switch modes; they expire
after ten minutes and are bound to the exact requesting chat, name and current
binding generation. `agent_connect` advertises `destructiveHint: true`.

Reset is available only when taking an occupied name from another exact chat.
Changing a client label does not make the current chat a different target.
Ordinary reconnection and connection to a released name continue to preserve
history. Reset returns `historyCleared: true` and `resetLimits` describing its
boundaries. Reset revokes the binding and the mailbox's reply routes.
A new incoming message from the same sender restores its stable address.
Message and timeline sequences are never reset or reused.

The reset transaction clears the selected mailbox's incoming/outgoing records,
timeline entries and dispatch records, revokes approval requests and replaces
the owner. Undelivered local copies of its outgoing messages are also removed
only when they have never had a dispatch record and are not processed. Any
foreign copy with dispatch evidence remains, even if its current failed/waiting
state overwrote a possible earlier admission. Other agents' history remains.
Unreferenced managed files are cleaned after commit through a durable queue;
shared files, modified user copies and export originals are preserved.

Persistent deletion markers contain UUIDs, canonical envelope hashes and the
last real transport state, without message bodies or secrets. Identical retries
cannot restore deleted history after restart; conflicting content under an old
UUID fails. Reset never invents `received_by_agent`. Protocol 2 does not cancel
the remote sender's queue: retries get the last real receipt and are suppressed
locally. A new outgoing message must use a new UUID.

Client chat transcripts and remote history are not erased. Already submitted
or admitted external messages cannot be recalled. A previously unknown message
first arriving after reset has no recipient-generation field in protocol 2;
it may be admitted as new input. Reset does not claim retroactive cancellation.

Without `replyRef`, `agent_send` requires both `recipientNode` (a UUID from `node_peers`) and
`recipientNickname`. Names are scoped to a node; the same name may exist on any
number of nodes. Missing or unknown nodes fail before creating message history.
There is no name-based discovery, implicit local destination or local fallback.
The explicit local UUID selects a local mailbox without requiring remote peers.
A remote recipient must be a configured peer.

A successful MCP `agent_send` returns the message UUID, `accepted: true` and the recipient
address. Delivery progress is recorded by the node and available in message history.
A send-only task ends on acceptance.

An offline configured node keeps its remote queue. A mailbox without a bound chat
keeps messages for that name on that node, including an explicitly selected local
mailbox. Reconnection and restart preserve the destination and message UUID.
Reusing a UUID is valid only for an identical retry; changed content or addresses
are rejected. A reconnect or approved transfer with history keeps the original
address. Pending messages follow the current authorized chat for that address.
See [agent addressing and delivery](development.md#agent-addressing-and-delivery)
for recovery after an unconfirmed attempt.

`agent_read` returns new ready input. `agent_history` returns persistent incoming
and outgoing history. Both automatically record receipt of incoming messages
they return. Internal transport states are translated to the delivery statuses
above rather than exposed directly in those message payloads.
There is no model-managed acknowledgement tool.

Remote node transport uses pinned TLS and protocol version 2 envelopes. Each
envelope carries node IDs, agent names, creation time, text, reply linkage and
attachment metadata. Files have SHA-256 identities and bounded chunks. Local
and remote routes share the same persistence and deduplication rules.

Full-content native chat delivery uses an Incoming NCF Agent Interconnect heading, `From`,
`Sent`, `Delivered`, the unmodified body, attachment links and a short
`Reply-To "<sender name>": r0x4s7` reference. `Sent` comes from the saved envelope's
creation time; `Delivered` is recorded when the receiving app constructs the
incoming body or read result. Both are displayed with seconds in the receiving
app's system locale and time zone, without a time-zone offset in the label.
These display fields do not establish receipt, model acknowledgement or task
completion. The new macOS delivery path for ChatGPT queues the same
full Incoming in the exact chat. Receipt requires a saved Codex chat item with the original
submission ID and the complete message text, including attachment links. An
unloaded chat must be opened to process its queue. Compatible older Codex
Desktop IPC retains full-content native Incoming.

Call
`agent_send` with `replyRef` and `text` to reply. Do not supply
`recipientNode`, `recipientNickname` or `replyTo` together with `replyRef`, even
as null. The address identifies the sender's node and case-insensitive name.
Replies go to the current binding of that name on that node. After an approved
transfer, even an earlier address reaches the new chat. Renaming an agent
changes its address. If another agent takes the old name, the old address now
reaches that agent. A stable reply carries `replyTo: null`.

New references start with `r0` and use a short digest of the node and normalized
name. The node reserves each address and extends a colliding code. Only a
mailbox that received that address may use it. The route survives restart
and does not depend on retaining or reading an individual message.
Existing per-message codes from before the upgrade retain their original
history checks and reply linkage. Resolving a reference records no receipt.

Legacy Reply-To JSON with `recipientNode`, `recipientNickname` and `replyTo`
remains supported. Full API/history envelope UUIDs are retained. Incoming rows
returned by `agent_read` and `agent_history` additionally include `replyRef`;
outgoing rows do not. System agent-moved notices have no reply reference.
Server initialization instructions describe both reply forms. Client use and
reactive delivery remain adapter-dependent.

## Sender verification

Call `agent_send` directly in the originating chat. The tool schema accepts the destination or Reply-To reference, text, optional files and an optional message ID. A binding identifier in the arguments is rejected. The node verifies the sender before resolving Reply-To or opening an attachment. A queued result acknowledges a saved message.

| Source                 | Evidence accepted for an outgoing request                                                                                                                                                                                                     |
| ---------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| ChatGPT                | A native PreToolUse hook registers the chat, turn, call and argument digest privately. The authorized ChatGPT transport must present the same runtime identity on the actual MCP request. The node rechecks the saved binding before writing. |
| Claude Code            | An authenticated, session-specific helper matches the native hook and the public message ID to the original arguments. The proof stays on the node. A change of helper, lease or binding invalidates it.                                      |
| OpenCode v1            | The installed plugin confirms the current native session on its authenticated running instance and issues a one-use ticket for the request.                                                                                                   |
| OpenCode v2            | The running plugin authenticates its instance and checks the native session. After a restart, its project, workspace, session ID and creation time must match the saved chat fingerprint.                                                     |
| Cursor IDE             | The installed preToolUse hook confirms the runtime conversation and the send arguments on its private host channel.                                                                                                                           |
| Cursor Agent in AionUi | The paired AionUi instance verifies the runtime conversation and access to the exact conversation before issuing the request ticket.                                                                                                          |
| Standard MCP           | A host can sign each outgoing request using an owner-authorized key exclusive to its actual chat. A single shared URL and bearer give no sender authority.                                                                                    |

ChatGPT setup installs the hook for the selected profile through the normal Apply or Connect action. The same trusted PreToolUse hook confirms the exact chat for agent_connect and agent_send. A connection completes in the original call without posting a code. Moving an occupied name still requires the owner’s explicit choice. A verified send returns its ordinary result directly. If either channel is unavailable, the call stops before storage. The node never posts a send-confirmation message or asks the model to complete the operation. A committed write with a lost result can be recovered from the original owner's exact stored envelope, including its attachment hashes. [ChatGPT hook contract](https://learn.chatgpt.com/docs/hooks#pretooluse)

### Dedicated Standard MCP hosts

The TypeScript SDK example in `desktop/integrations/manual-chat.ts` signs the exact HTTP body, node, current MCP session, native chat, timestamp and one-use nonce. Host code obtains each signing key from the actual conversation independently of model input. A host must enforce this isolation. The node cannot independently verify how an arbitrary third-party process handles its private keys. The protocol covers hosts implementing this contract. Static configuration alone, such as a shared server entry in Claude Desktop or a workspace server in VS Code, does not implement it. Those client configurations can still use authorized reads. [MCP SDK host configuration](https://py.sdk.modelcontextprotocol.io/get-started/real-host/)

When upgrading a send-only hook, apply the updated ChatGPT integration once in each profile used with NCF. If the host requests trust for the installed NCF hook, review it in ChatGPT. Each ordinary send then completes in its original tool call. An unavailable hook returns an error without posting a confirmation to the chat. Existing chat bindings and inbound delivery are preserved.

OpenCode v2 saves a native fingerprint at binding time. A previously saved binding can acquire one silently if its original instance supplies the new fingerprint. If that instance has already exited without saving the fingerprint, the node cannot automatically match the old binding across boots. A newly approved connection through the native integration establishes the fingerprint. When multiple OpenCode instances are running in the same workspace, recovery across boots waits until the sender can be distinguished. A shared setup endpoint alone has no sending authority.

For integrators working from the built source checkout, the local owner command is `node scripts/authorize-manual-chat.mjs authorize NODE_DIRECTORY NICKNAME SAVED_CHAT HOST_CHAT PUBLIC_KEY_FILE`. The owner verifies the key belongs exclusively to the intended host chat before provisioning. The command pins the existing manual binding and generation and prints the public key fingerprint and a grant ID for the host transport. Reauthorizing the same key issues a new grant ID and invalidates requests signed for the previous grant. The corresponding `revoke NODE_DIRECTORY KEY_FINGERPRINT` operation withdraws the grant. A transfer or disconnection invalidates its sending authority. MCP tools cannot provision grants.

## Explicit agent removal

`agent_clear_history` removes agent records together with their local MCP history;
it is distinct from `agent_connect` transferring or replacing an occupied name.
The tool is destructive and requires an explicit request and confirmation from
the human owner. Incoming work requests from another agent never authorize it.

With `connectionId`, `scope: "agent"` targets only that connection's own mailbox;
there is no nickname parameter. `scope: "all"` is a separate explicitly confirmed
operation for all local agents. Neither scope affects agents on remote nodes.
The first call returns `status: "confirmation_required"`, names, message counts
and an internal `operationId`. It does not delete data or revoke connections.
After the owner confirms that preview, repeat its scope and `operationId` with
`confirm: true`. A successful response has `status: "cleared"`; self-removal
revokes the connection used for the request.

Clear challenges last ten minutes, are bounded and kept only in memory. They
are tied to the server-side MCP session, requesting binding, exact scope,
incarnations, target set and message IDs/directions/raw sequences. Interface
confirmations use a separate privileged channel and cannot be exchanged with
MCP capabilities. Tokens are one-use and invalid after a restart. Changes to
targets, messages or bindings require a new preview and a new human action;
receipt-only changes do not change the set being removed. Previews never expose
other agents' binding tokens, chat IDs or the internal fingerprint.

Explicit removal atomically records revocation, clears history using the same
receipt and foreign-dispatch rules as reset, queues safe file cleanup and deletes
the selected agent records. It keeps adapters, settings, peers, sequence counters
and deletion markers. A newly created record under the same name gets a new
durable incarnation. Occupied-name reset also replaces the incarnation; ordinary
reconnect and history-preserving transfer retain it. A revoked connection cannot
silently restore a deleted record, including after restart; a new explicit
`agent_connect` without the revoked capability can connect the user-chosen name.

Unknown incoming protocol 2 messages may create a new unbound record after a
clear. Existing client transcripts, remote history and remote queues remain;
already submitted external messages and opened or saved files cannot be recalled.
