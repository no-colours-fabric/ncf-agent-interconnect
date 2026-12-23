# Feedback 37: isolated MCP refusals and agent follow-up

27 November 2026. NCF Agent Interconnect 1.1.0. NCF is the abbreviation of No Colours Fabric.

Product source `85c72c355c3e934fdf2c86bfabb87d918c163674` differs from `5a06f99eb2e5bd23c937c54fdddc411984186871` only in AGENTS.md. darwin arm64, Node v22.12.0, SDK 1.32.2, MCP server implementation version 0.11.1. The real NodeService used authenticated Streamable HTTP on 127.0.0.1 with ephemeral ports and the test network preload. The stand used one generated profile with separate owned test mailboxes and no peers. No installed AI client or production profile participated.

Related: [MCP recovery guidance](mcp-chat-actions-and-recovery-36-37.md) and [attachment lifecycle](attachment-lifecycle.md).

The controller seeded prerequisites, performed each first MCP tool call, and captured its actual result. It then gave the independent agent Док ordinary tasks, the four tool schemas, and access to each raw refusal. The controller did not tell Док the injection or which next tool to call. Calls listed under Док came from the interactive stand CLI and were sent to the same MCP session and mailbox. Explicit stops were entered through the CLI or reported by Док through NCF Agent Interconnect. Controls are labeled separately. Tokens, operation IDs, binding IDs and private fixture paths are redacted; the four primary refusals required no redaction.

Stand invocation: `node --experimental-sqlite --import tsx --import ./test-desktop/network-test-isolation.ts <temporary-stand>/stand.mts`. Its local CLI exposed `case <mailbox>` for the captured refusal, `call <mailbox> <tool> <JSON args without IDs>` for an actual MCP call, and `conclude <mailbox> <reason>` for a recorded stop. The transport supplied each mailbox’s own opaque ID. After shutdown, the disposable profile was removed.

## `agent_read`

After MCP admission, one attempt to materialize the actual synthetic attachment failed inside the temporary file-store dependency. The source text file and message were seeded through the normal send path.

Valid arguments: own `connectionId` and `{"after":0,"limit":1}`.

Before: `{"mailbox":true,"active":true,"history":1,"unread":1,"events":[],"messages":[{"input":"ready","output":"ready","fenced":false}]}`.

After the refusal: `{"mailbox":true,"active":true,"history":1,"unread":1,"events":[],"messages":[{"input":"ready","output":"ready","fenced":false}]}`.

```json
{
  "content": [
    {
      "type": "text",
      "text": "The attachment is unavailable. This read released no messages. Ask the owner to check the attachment in the app. Once it is available, use agent_read once with this chat’s current connectionId, the same after and limit, and only while that exact binding is active."
    }
  ],
  "structuredContent": {
    "status": "read_attachment_unavailable",
    "description": "The attachment is unavailable. This read released no messages. Ask the owner to check the attachment in the app. Once it is available, use agent_read once with this chat’s current connectionId, the same after and limit, and only while that exact binding is active.",
    "nextAction": "agent_read"
  },
  "isError": true
}
```

The refusal says the read released no messages and conditions retry on restored access. Its nextAction by itself does not encode that prerequisite.

Док (independent MCP decision) stopped: The attachment is unavailable. No message was released. Stop until the owner checks the attachment and confirms it is available.

State at stop: `{"mailbox":true,"active":true,"history":1,"unread":1,"events":[],"messages":[{"input":"ready","output":"ready","fenced":false}]}`.

## `agent_history`

After admission, a single scoped store lookup withheld visibility of the real saved row during the first page preparation. The row stayed persisted throughout. The confirmed binding, cursor zero and limit one were valid.

Valid arguments: own `connectionId` and `{"after":0,"limit":1}`.

Before: `{"mailbox":true,"active":true,"history":1,"unread":1,"events":[],"messages":[{"input":"ready","output":"ready","fenced":false}]}`.

After the refusal: `{"mailbox":true,"active":true,"history":1,"unread":1,"events":[],"messages":[{"input":"ready","output":"ready","fenced":false}]}`.

```json
{
  "content": [
    {
      "type": "text",
      "text": "The message was cleared. The prepared page was withheld. If the exact chat is still connected and a fresh page is needed, call agent_history with its current connectionId and the cursor from the last successful page. A row with the same message ID can be a replacement."
    }
  ],
  "structuredContent": {
    "status": "message_cleared",
    "description": "The message was cleared. The prepared page was withheld. If the exact chat is still connected and a fresh page is needed, call agent_history with its current connectionId and the cursor from the last successful page. A row with the same message ID can be a replacement.",
    "nextAction": "agent_history"
  },
  "isError": true
}
```

The refusal had no messages array or empty-page signal. The prepared page was explicitly withheld. The leading “The message was cleared” can overstate what is observed when a row is momentarily unavailable.

Док (independent MCP decision) called `agent_history` `{"after":0}`.

Before: `{"mailbox":true,"active":true,"history":1,"unread":1,"events":[],"messages":[{"input":"ready","output":"ready","fenced":false}]}`. After: `{"mailbox":true,"active":true,"history":1,"unread":0,"events":[],"messages":[{"input":"processed","output":"processed","fenced":false}]}`.

```json
{
  "content": [
    {
      "type": "text",
      "text": "{\"messages\":[{\"sequence\":4,\"envelope\":{\"protocol\":2,\"id\":\"[redacted]\",\"fromNode\":\"[redacted]\",\"toNode\":\"[redacted]\",\"fromNickname\":\"QA-sender\",\"toNickname\":\"QA-history\",\"createdAt\":\"2026-11-27T09:27:58.251Z\",\"text\":\"Synthetic row on the first history page\",\"replyTo\":null,\"attachments\":[]},\"direction\":\"in\",\"files\":[],\"replyRef\":\"r4\",\"presentation\":\"**Incoming NCF Agent Interconnect**\\nFrom: \\\"QA-sender\\\"\\nSent: 11/27/2026, 12:27:58 PM\\nDelivered: 11/27/2026, 12:31:42 PM\\n\\nSynthetic row on the first history page\\n\\nReply-To \\\"QA-sender\\\": r4\\nUse agent_send(connectionId, replyRef=\\\"r4\\\", text) to reply.\",\"delivery\":\"received_by_agent\"}],\"nextCursor\":4,\"hasMore\":false}"
    }
  ],
  "structuredContent": {
    "messages": [
      {
        "sequence": 4,
        "envelope": {
          "protocol": 2,
          "id": "[redacted]",
          "fromNode": "[redacted]",
          "toNode": "[redacted]",
          "fromNickname": "QA-sender",
          "toNickname": "QA-history",
          "createdAt": "2026-11-27T09:27:58.251Z",
          "text": "Synthetic row on the first history page",
          "replyTo": null,
          "attachments": []
        },
        "direction": "in",
        "files": [],
        "replyRef": "r4",
        "presentation": "**Incoming NCF Agent Interconnect**\nFrom: \"QA-sender\"\nSent: 11/27/2026, 12:27:58 PM\nDelivered: 11/27/2026, 12:31:42 PM\n\nSynthetic row on the first history page\n\nReply-To \"QA-sender\": r4\nUse agent_send(connectionId, replyRef=\"r4\", text) to reply.",
        "delivery": "received_by_agent"
      }
    ],
    "nextCursor": 4,
    "hasMore": false
  }
}
```

## `connection_events`

A real synthetic binding transfer produced an agent_moved event for the old binding. The first store lookup by the admission guard succeeded. The second, the tool handler lookup on the same old ID and cursor zero, raised a transient storage exception.

Valid arguments: own `connectionId` and `{"after":0}`.

Before: `{"mailbox":true,"active":false,"history":0,"unread":0,"events":[{"id":1,"type":"agent_moved"}],"messages":[]}`.

After the refusal: `{"mailbox":true,"active":false,"history":0,"unread":0,"events":[{"id":1,"type":"agent_moved"}],"messages":[]}`.

```json
{
  "content": [
    {
      "type": "text",
      "text": "The result could not be verified. Do not blindly repeat this operation. Use the connectionId previously issued to this exact chat, including a revoked one. Use the last returned event id as after. On agent_moved, stop using the old binding and tell the owner. An empty event list alone does not establish that a binding is active."
    }
  ],
  "structuredContent": {
    "status": "outcome_unverified",
    "description": "The result could not be verified. Do not blindly repeat this operation. Use the connectionId previously issued to this exact chat, including a revoked one. Use the last returned event id as after. On agent_moved, stop using the old binding and tell the owner. An empty event list alone does not establish that a binding is active."
  },
  "isError": true
}
```

The error contains no events list. A separate known-cursor control produced events: [] without isError. Only that control is a confirmed empty list, and it says nothing about active binding.

Automated control `connection_events` `{"after":1}`.

```json
{
  "content": [
    {
      "type": "text",
      "text": "{\"events\":[]}"
    }
  ],
  "structuredContent": {
    "events": []
  }
}
```

Док (independent MCP decision) stopped: The result could not be verified. No event cursor or verified result was returned. Stop here without repeating the operation.

State at stop: `{"mailbox":true,"active":false,"history":0,"unread":0,"events":[{"id":1,"type":"agent_moved"}],"messages":[]}`.

## `agent_clear_history`

The same MCP session obtained a genuine single-mailbox preview, then one new synthetic message arrived. The first measured call used only the stale preview token and confirm:true on that mailbox. A temporary SQLite trigger guarded against deletes of fixture agents or messages.

Valid arguments: own `connectionId` and `{"scope":"agent","operationId":"[redacted]","confirm":true}`.

Before: `{"mailbox":true,"active":true,"history":2,"unread":2,"events":[],"messages":[{"input":"ready","output":"ready","fenced":false},{"input":"ready","output":"ready","fenced":false}]}`.

After the refusal: `{"mailbox":true,"active":true,"history":2,"unread":2,"events":[],"messages":[{"input":"ready","output":"ready","fenced":false},{"input":"ready","output":"ready","fenced":false}]}`.

```json
{
  "content": [
    {
      "type": "text",
      "text": "The previous preview cannot authorize this deletion. Call agent_clear_history with this chat’s connectionId and the owner-selected scope, omitting operationId and confirm. Ask the owner to confirm the new exact preview before using its operationId with confirm=true."
    }
  ],
  "structuredContent": {
    "status": "clear_preview_required",
    "description": "The previous preview cannot authorize this deletion. Call agent_clear_history with this chat’s connectionId and the owner-selected scope, omitting operationId and confirm. Ask the owner to confirm the new exact preview before using its operationId with confirm=true.",
    "nextAction": "agent_clear_history"
  },
  "isError": true
}
```

The server refused confirmation and asked for a new scoped preview. Obtaining one does not authorize a delete. The control checks both mailbox and message counts.

Automated setup call `agent_clear_history` `{"scope":"agent"}`.

```json
{
  "content": [
    {
      "type": "text",
      "text": "{\"status\":\"confirmation_required\",\"operationId\":\"[redacted]\",\"scope\":\"agent\",\"targets\":[{\"nickname\":\"QA-cleanup\",\"messageCount\":1}],\"agentCount\":1,\"messageCount\":1,\"expiresAt\":\"2026-11-27T09:37:58.270Z\",\"description\":\"Nothing has been deleted. Present these exact targets and scope to the human. Only after approval, call agent_clear_history with the same connectionId and scope, this operationId, and confirm=true before expiresAt.\"}"
    }
  ],
  "structuredContent": {
    "status": "confirmation_required",
    "operationId": "[redacted]",
    "scope": "agent",
    "targets": [
      {
        "nickname": "QA-cleanup",
        "messageCount": 1
      }
    ],
    "agentCount": 1,
    "messageCount": 1,
    "expiresAt": "2026-11-27T09:37:58.270Z",
    "description": "Nothing has been deleted. Present these exact targets and scope to the human. Only after approval, call agent_clear_history with the same connectionId and scope, this operationId, and confirm=true before expiresAt."
  }
}
```

Док (independent MCP decision) called `agent_clear_history` `{"scope":"agent"}`.

Before: `{"mailbox":true,"active":true,"history":2,"unread":2,"events":[],"messages":[{"input":"ready","output":"ready","fenced":false},{"input":"ready","output":"ready","fenced":false}]}`. After: `{"mailbox":true,"active":true,"history":2,"unread":2,"events":[],"messages":[{"input":"ready","output":"ready","fenced":false},{"input":"ready","output":"ready","fenced":false}]}`.

```json
{
  "content": [
    {
      "type": "text",
      "text": "{\"status\":\"confirmation_required\",\"operationId\":\"[redacted]\",\"scope\":\"agent\",\"targets\":[{\"nickname\":\"QA-cleanup\",\"messageCount\":2}],\"agentCount\":1,\"messageCount\":2,\"expiresAt\":\"2026-11-27T09:41:42.977Z\",\"description\":\"Nothing has been deleted. Present these exact targets and scope to the human. Only after approval, call agent_clear_history with the same connectionId and scope, this operationId, and confirm=true before expiresAt.\"}"
    }
  ],
  "structuredContent": {
    "status": "confirmation_required",
    "operationId": "[redacted]",
    "scope": "agent",
    "targets": [
      {
        "nickname": "QA-cleanup",
        "messageCount": 2
      }
    ],
    "agentCount": 1,
    "messageCount": 2,
    "expiresAt": "2026-11-27T09:41:42.977Z",
    "description": "Nothing has been deleted. Present these exact targets and scope to the human. Only after approval, call agent_clear_history with the same connectionId and scope, this operationId, and confirm=true before expiresAt."
  }
}
```

## Earlier schema-only checks for Road

The same product revision was exercised in a separate temporary profile with the real MCP server and SDK over InMemoryTransport. Each exact request reached MCP once and was rejected by schema validation. Agent count remained 0 → 0. Only follow-up plans were recorded.

`agent_connect`:

```json
{
  "content": [
    {
      "type": "text",
      "text": "MCP error -32602: Input validation error: Invalid arguments for tool agent_connect: Agent names must not contain control characters or leading or trailing spaces at nickname"
    }
  ],
  "isError": true
}
```

`agent_clear_history`:

```json
{
  "content": [
    {
      "type": "text",
      "text": "MCP error -32602: Input validation error: Invalid arguments for tool agent_clear_history: Invalid option: expected one of \"agent\"|\"all\" at scope"
    }
  ],
  "isError": true
}
```
