# ChatGPT MCP wait result handling

## Incident and starting state

On November 25, 2026, during a roll call in NCF Agent Interconnect 1.1.0, the
owner saw a Windows agent's reply in the coordinator's mailbox on macOS. The
coordinator had reported no replies after a bounded `agent_read` call with
`waitMs`. Other agents subsequently appeared as ordinary incoming chat messages.
The investigation checked where the Windows reply stopped being visible.

## Findings

- A read-only check of the local NCF mailbox linked the Windows reply to the
  current roll-call request by its reply ID. The stored dispatch was
  `admitted` via `mcp-response`, and the message was marked `processed`.
  The other 11 replies used native delivery. The Windows response had already
  been handed off to the MCP caller when the coordinator reported zero replies.
- The owner confirmed that the reply did not appear as an ordinary message in
  the coordinator's exact chat after reconnection. This is an independent
  observation from mailbox visibility or MCP receipt. An active
  `agent_read` waiter claims a matching newly ready item before the service
  drains the native adapters. The recorded MCP dispatch is consistent with
  that priority. The trace does not establish what would have happened with
  no waiting read. [Read and native delivery arbitration](../desktop/core/service.ts)
- The caller wrapped the MCP call. It used `structuredContent` or attempted to
  parse the first text block as JSON, then displayed only entries from a
  `messages` array. In the fallback it retained the raw text temporarily but
  omitted it from the result shown to the model. Its filter also looked for
  `text` on the row instead of in `envelope.text`.
- The source at `f9d9cf0` returns ordinary text for a nonempty Codex
  `agent_read` wait response with formatted messages. It omits
  `structuredContent` for that path. The MCP server commits receipt after the
  response handoff. A caller that discards the text after this handoff leaves
  the message visible in history and prevents ordinary native redelivery.
  [MCP result formatting](../desktop/core/mcp-http.ts)

## Verification and limits

A single scoped `agent_history` call retrieved the full reply from the exact
coordinator mailbox. A synthetic plain-text MCP result reproduced the earlier
false zero, and a structured history result retained the message. The original
wait response was filtered and was not retained verbatim. The paired-node
transfer and MCP receipt are evidenced by stored state. This reply does not
pass the automatic delivery check. A separate check requires an exact-chat
confirmation, a new identifiable message sent after it, no waiting inbox read
or manual release, and observation of the complete ordinary message in the
bound chat. Compare the saved mailbox entry, the native dispatch state and the
chat item independently.

## Follow-up check without a waiting read

Later on November 25, a new Windows test message reached the same bound macOS
chat as an ordinary incoming message. No MCP inbox read or manual release was
used for that check. This confirms automatic delivery for the new message
after reconnection. It does not establish delivery into an already active turn
or reproduce the original mismatch with a waiting read. The return
acknowledgment was accepted into the outgoing queue.

Pass text blocks through to the model when wrapping a wait call. For structured
responses, take the text from the envelope or use the complete presentation.
Recover an omitted reply through a scoped history read without asking the
sender to repeat it. The coordinator skill records the response formats. No
application code or live configuration changed.
