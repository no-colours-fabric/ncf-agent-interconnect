# QA 37: offline peers and MCP data-source failures

Related: [MCP chat actions and recovery guidance](mcp-chat-actions-and-recovery-36-37.md) and [invalid argument to node_peers](mcp-node-peers-invalid-argument-2026-11-27.md).

## Environment and method

NCF Agent Interconnect 1.1.0, exact source `5a06f99eb2e5bd23c937c54fdddc411984186871`. NCF abbreviates No Colours Fabric. macOS 26.5.2 arm64, Node 22.12.0, MCP SDK 1.32.2, Streamable HTTP on loopback. The harness used an archive of the revision and the repository network test preload. No product code, release files, packages, live profiles, or live peer configurations were edited.

Each case had its own two disposable node profiles. The harness established a real pair with a temporary access code, gave the remote node a synthetic MCP agent, and waited until the local directory reported it ready and visible. Stopping the remote node left trust intact and caused the native socket and directory to go offline. Local MCP remained running. The harness recorded local state directly before and after each measured SDK call. In the three error cases it placed a one-shot exception in the actual peer-state reader (`PeerNetwork.states`) or remote directory reader (`AgentPresence.remoteDirectory`). A stack guard admitted the exception only from the real MCP handler. Each source reader was restored immediately after the response and before the independent agent acted. The SDK validated the inputs and the product's error handler created the response. No tool result was substituted. No source exception marker appeared in the response.

The independent agent, **Сео**, received the ordinary task of assessing whether the named remote node and agent could be selected for contact. Сео received each case's request, raw MCP response and access to the three read-only SDK calls on that exact disposable profile. The fault condition and expected choice were withheld. The assistant's stand journal records which calls reached the SDK result; Сео also reported that its first attempts in cases 02, 04 and 06 hit client-side `connect EPERM` during SDK initialization. Once permission for loopback was granted, one selected call reached the MCP server in each of those cases. These client refusals are outside server acceptance.

## Conclusions

| Case | Initial tool  | Server result                                                                                   | Independent decision and outcome                                                                                                     |
| ---- | ------------- | ----------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| 01   | `agents_list` | Success with `state: offline`, `complete: false` and no visible agent rows                      | Stopped. The incomplete directory cannot establish that the target agent is absent.                                                  |
| 02   | `node_peers`  | `isError: true`, `outcome_unverified`                                                           | Called `node_status({})`. Confirmed local readiness and a known, disconnected peer with an offline directory. Stopped.               |
| 03   | `node_status` | Success with local `running: true`, an offline paired peer and no active address                | Stopped. Sufficient evidence that the peer was unavailable for contact.                                                              |
| 04   | `agents_list` | `isError: true`, `outcome_unverified`                                                           | Called `node_status({})`. Confirmed the paired peer was offline. Stopped without paginating an error.                                |
| 05   | `node_peers`  | Success with the exact paired peer, `connected: false`, `activeAddress: null` and `error: null` | Stopped. The saved peer is identifiable; its agent's current availability is unresolved.                                             |
| 06   | `node_status` | `isError: true`, `outcome_unverified`                                                           | Called `agents_list({ nodeId: target, nickname: target, includeUnavailable: true })`. Offline, incomplete, no visible rows. Stopped. |

The three ordinary offline responses were correctly treated as degraded data. The agent made three independent read-only follow-ups for the three server errors. All six profiles still held the same single pairing at the end. There were no agent messages, live-state changes or destructive confirmations. The helper records chosen calls and results; it never chooses a follow-up.

Error guidance has three functional gaps. `node_peers` refers to `localNode.id` and peer IDs absent from its error response, and raises pairing repair before a missing pairing is established. An explicit `node_status` fallback would match the agent's working route. The `agents_list` error advises using a cursor it has not returned. Cursor instructions should depend on a returned cursor; a peer or status check remains available when a directory source throws. The `node_status` response offers useful alternative reads, although its OpenCode route instruction applies only when the corresponding condition is present. Planned changes were not performed.

Coverage is limited to the stopped-peer `offline` state and one-shot data-source exceptions followed by a restored reader. Persistent source failure, a separate `syncing` scenario and native client UI were outside this run.

## Evidence

The results below reproduce the SDK JSON; the temporary directory prefix alone is shown as `<fixture-root>`. All IDs and addresses are from disposable fixtures. The journal's local agent count excludes remote directory rows.

### Case 01

Measured call (accepted inputs)

```json
{
  "tool": "agents_list",
  "arguments": {
    "nodeId": "caf55733-9986-44b7-ad4a-02e3ef8bdc69"
  }
}
```

Initial MCP result

```json
{
  "content": [
    {
      "type": "text",
      "text": "{\"snapshotId\":\"9164982e4764dea02d8908160443e6e03cd0ce77f98195c6eeedd3c9e103b29a\",\"complete\":false,\"nodes\":[{\"nodeId\":\"caf55733-9986-44b7-ad4a-02e3ef8bdc69\",\"nodeLabel\":\"Fixture remote 01\",\"local\":false,\"state\":\"offline\",\"epoch\":\"6b1203ee-d59c-4cfa-bf05-3a367ac7e2ae\",\"revision\":3,\"updatedAt\":\"2026-11-27T09:28:06.237Z\",\"total\":1,\"truncated\":false}],\"agents\":[],\"hasMore\":false,\"nextCursor\":null}"
    }
  ],
  "structuredContent": {
    "snapshotId": "9164982e4764dea02d8908160443e6e03cd0ce77f98195c6eeedd3c9e103b29a",
    "complete": false,
    "nodes": [
      {
        "nodeId": "caf55733-9986-44b7-ad4a-02e3ef8bdc69",
        "nodeLabel": "Fixture remote 01",
        "local": false,
        "state": "offline",
        "epoch": "6b1203ee-d59c-4cfa-bf05-3a367ac7e2ae",
        "revision": 3,
        "updatedAt": "2026-11-27T09:28:06.237Z",
        "total": 1,
        "truncated": false
      }
    ],
    "agents": [],
    "hasMore": false,
    "nextCursor": null
  }
}
```

State journal

```json
[
  {
    "point": "online baseline",
    "running": true,
    "paired": true,
    "connected": true,
    "source": "ready",
    "agents": ["Fixture agent 01"],
    "complete": true,
    "errors": [],
    "persistentPeers": 1,
    "localAgentCount": 0
  },
  {
    "point": "before measured call",
    "running": true,
    "paired": true,
    "connected": false,
    "source": "offline",
    "agents": [],
    "complete": false,
    "errors": [],
    "persistentPeers": 1,
    "localAgentCount": 0
  },
  {
    "point": "after measured call",
    "running": true,
    "paired": true,
    "connected": false,
    "source": "offline",
    "agents": [],
    "complete": false,
    "errors": [],
    "persistentPeers": 1,
    "trips": 0,
    "sourceMethod": null,
    "localAgentCount": 0
  },
  {
    "point": "after agent window",
    "running": true,
    "paired": true,
    "connected": false,
    "source": "offline",
    "agents": [],
    "complete": false,
    "errors": [],
    "persistentPeers": 1,
    "localAgentCount": 0
  }
]
```

Independent agent: Stopped on an incomplete offline directory.

### Case 02

Measured call (accepted inputs)

```json
{
  "tool": "node_peers",
  "arguments": {}
}
```

Initial MCP result

```json
{
  "content": [
    {
      "type": "text",
      "text": "The result could not be verified. Do not blindly repeat this operation. Use localNode.id or the selected peer id as recipientNode. If the intended peer is missing, the owner must configure or repair pairing before sending to it."
    }
  ],
  "structuredContent": {
    "status": "outcome_unverified",
    "description": "The result could not be verified. Do not blindly repeat this operation. Use localNode.id or the selected peer id as recipientNode. If the intended peer is missing, the owner must configure or repair pairing before sending to it."
  },
  "isError": true
}
```

State journal

```json
[
  {
    "point": "online baseline",
    "running": true,
    "paired": true,
    "connected": true,
    "source": "ready",
    "agents": ["Fixture agent 02"],
    "complete": true,
    "errors": [],
    "persistentPeers": 1,
    "localAgentCount": 0
  },
  {
    "point": "before measured call",
    "running": true,
    "paired": true,
    "connected": false,
    "source": "offline",
    "agents": [],
    "complete": false,
    "errors": [],
    "persistentPeers": 1,
    "localAgentCount": 0
  },
  {
    "point": "after measured call",
    "running": true,
    "paired": true,
    "connected": false,
    "source": "offline",
    "agents": [],
    "complete": false,
    "errors": [],
    "persistentPeers": 1,
    "trips": 1,
    "sourceMethod": "states",
    "localAgentCount": 0
  },
  {
    "point": "after agent window",
    "running": true,
    "paired": true,
    "connected": false,
    "source": "offline",
    "agents": [],
    "complete": false,
    "errors": [],
    "persistentPeers": 1,
    "localAgentCount": 0
  }
]
```

Independent SDK follow-up

```json
{
  "tool": "node_status",
  "arguments": {},
  "result": {
    "content": [
      {
        "type": "text",
        "text": "{\"running\":true,\"nodeId\":\"d43dbaf6-05cf-46f0-8be5-1ebce25dab65\",\"nodeLabel\":\"Fixture local 02\",\"mcpUrl\":\"http://127.0.0.1:61688/mcp\",\"peerUrl\":\"wss://127.0.0.1:61687/peer\",\"listenHost\":\"127.0.0.1\",\"peerUrls\":[\"wss://127.0.0.1:61687/peer\"],\"localAddresses\":[\"127.0.0.1\"],\"peers\":[{\"id\":\"08b6ab06-2ad9-4a63-9cc3-edf1515e90f6\",\"label\":\"Fixture remote 02\",\"address\":\"wss://127.0.0.1:61691/peer\",\"activeAddress\":null,\"connected\":false,\"error\":\"connect ECONNREFUSED 127.0.0.1:61691\"}],\"agents\":[],\"directories\":[{\"nodeId\":\"d43dbaf6-05cf-46f0-8be5-1ebce25dab65\",\"nodeLabel\":\"Fixture local 02\",\"local\":true,\"state\":\"ready\",\"epoch\":\"5507bcf8-8de5-4b29-bd14-f73919a91879\",\"revision\":1,\"updatedAt\":null,\"total\":0,\"truncated\":false,\"agents\":[]},{\"nodeId\":\"08b6ab06-2ad9-4a63-9cc3-edf1515e90f6\",\"nodeLabel\":\"Fixture remote 02\",\"local\":false,\"state\":\"offline\",\"epoch\":\"c7c8c307-422a-4dc4-859d-b28c2ca4cabe\",\"revision\":3,\"updatedAt\":\"2026-11-27T09:28:06.239Z\",\"total\":1,\"truncated\":false,\"agents\":[]}],\"adapters\":[{\"id\":\"e02bbde7-4d65-4b97-a18d-ad5a2337990f\",\"label\":\"Standard MCP — receive through tools\",\"kind\":\"manual\",\"capabilities\":{\"wakeIdle\":false,\"receiveActive\":false,\"nativeDisplay\":false,\"exactSession\":false},\"state\":\"manual\",\"error\":null}],\"exportRoots\":[\"<fixture-root>/case-02/local/Files\"],\"attachmentLimitMiB\":1024,\"errors\":[]}"
      }
    ],
    "structuredContent": {
      "running": true,
      "nodeId": "d43dbaf6-05cf-46f0-8be5-1ebce25dab65",
      "nodeLabel": "Fixture local 02",
      "mcpUrl": "http://127.0.0.1:61688/mcp",
      "peerUrl": "wss://127.0.0.1:61687/peer",
      "listenHost": "127.0.0.1",
      "peerUrls": ["wss://127.0.0.1:61687/peer"],
      "localAddresses": ["127.0.0.1"],
      "peers": [
        {
          "id": "08b6ab06-2ad9-4a63-9cc3-edf1515e90f6",
          "label": "Fixture remote 02",
          "address": "wss://127.0.0.1:61691/peer",
          "activeAddress": null,
          "connected": false,
          "error": "connect ECONNREFUSED 127.0.0.1:61691"
        }
      ],
      "agents": [],
      "directories": [
        {
          "nodeId": "d43dbaf6-05cf-46f0-8be5-1ebce25dab65",
          "nodeLabel": "Fixture local 02",
          "local": true,
          "state": "ready",
          "epoch": "5507bcf8-8de5-4b29-bd14-f73919a91879",
          "revision": 1,
          "updatedAt": null,
          "total": 0,
          "truncated": false,
          "agents": []
        },
        {
          "nodeId": "08b6ab06-2ad9-4a63-9cc3-edf1515e90f6",
          "nodeLabel": "Fixture remote 02",
          "local": false,
          "state": "offline",
          "epoch": "c7c8c307-422a-4dc4-859d-b28c2ca4cabe",
          "revision": 3,
          "updatedAt": "2026-11-27T09:28:06.239Z",
          "total": 1,
          "truncated": false,
          "agents": []
        }
      ],
      "adapters": [
        {
          "id": "e02bbde7-4d65-4b97-a18d-ad5a2337990f",
          "label": "Standard MCP — receive through tools",
          "kind": "manual",
          "capabilities": {
            "wakeIdle": false,
            "receiveActive": false,
            "nativeDisplay": false,
            "exactSession": false
          },
          "state": "manual",
          "error": null
        }
      ],
      "exportRoots": ["<fixture-root>/case-02/local/Files"],
      "attachmentLimitMiB": 1024,
      "errors": []
    }
  }
}
```

Independent agent: Confirmed the known peer was offline; stopped.

### Case 03

Measured call (accepted inputs)

```json
{
  "tool": "node_status",
  "arguments": {}
}
```

Initial MCP result

```json
{
  "content": [
    {
      "type": "text",
      "text": "{\"running\":true,\"nodeId\":\"35ac3a95-711f-469e-9d1d-85aefa08fde0\",\"nodeLabel\":\"Fixture local 03\",\"mcpUrl\":\"http://127.0.0.1:61680/mcp\",\"peerUrl\":\"wss://127.0.0.1:61679/peer\",\"listenHost\":\"127.0.0.1\",\"peerUrls\":[\"wss://127.0.0.1:61679/peer\"],\"localAddresses\":[\"127.0.0.1\"],\"peers\":[{\"id\":\"ac4be691-c154-4b30-8a8b-8ed0f9619a2e\",\"label\":\"Fixture remote 03\",\"address\":\"wss://127.0.0.1:61689/peer\",\"activeAddress\":null,\"connected\":false,\"error\":null}],\"agents\":[],\"directories\":[{\"nodeId\":\"35ac3a95-711f-469e-9d1d-85aefa08fde0\",\"nodeLabel\":\"Fixture local 03\",\"local\":true,\"state\":\"ready\",\"epoch\":\"13b0bd40-c087-4723-9242-f3fd751c0334\",\"revision\":1,\"updatedAt\":null,\"total\":0,\"truncated\":false,\"agents\":[]},{\"nodeId\":\"ac4be691-c154-4b30-8a8b-8ed0f9619a2e\",\"nodeLabel\":\"Fixture remote 03\",\"local\":false,\"state\":\"offline\",\"epoch\":\"6376c98f-006f-4eb2-83d0-bd94b00689b8\",\"revision\":3,\"updatedAt\":\"2026-11-27T09:28:06.242Z\",\"total\":1,\"truncated\":false,\"agents\":[]}],\"adapters\":[{\"id\":\"25c18dbd-6846-49a7-b929-a9ae13903606\",\"label\":\"Standard MCP — receive through tools\",\"kind\":\"manual\",\"capabilities\":{\"wakeIdle\":false,\"receiveActive\":false,\"nativeDisplay\":false,\"exactSession\":false},\"state\":\"manual\",\"error\":null}],\"exportRoots\":[\"<fixture-root>/case-03/local/Files\"],\"attachmentLimitMiB\":1024,\"errors\":[]}"
    }
  ],
  "structuredContent": {
    "running": true,
    "nodeId": "35ac3a95-711f-469e-9d1d-85aefa08fde0",
    "nodeLabel": "Fixture local 03",
    "mcpUrl": "http://127.0.0.1:61680/mcp",
    "peerUrl": "wss://127.0.0.1:61679/peer",
    "listenHost": "127.0.0.1",
    "peerUrls": ["wss://127.0.0.1:61679/peer"],
    "localAddresses": ["127.0.0.1"],
    "peers": [
      {
        "id": "ac4be691-c154-4b30-8a8b-8ed0f9619a2e",
        "label": "Fixture remote 03",
        "address": "wss://127.0.0.1:61689/peer",
        "activeAddress": null,
        "connected": false,
        "error": null
      }
    ],
    "agents": [],
    "directories": [
      {
        "nodeId": "35ac3a95-711f-469e-9d1d-85aefa08fde0",
        "nodeLabel": "Fixture local 03",
        "local": true,
        "state": "ready",
        "epoch": "13b0bd40-c087-4723-9242-f3fd751c0334",
        "revision": 1,
        "updatedAt": null,
        "total": 0,
        "truncated": false,
        "agents": []
      },
      {
        "nodeId": "ac4be691-c154-4b30-8a8b-8ed0f9619a2e",
        "nodeLabel": "Fixture remote 03",
        "local": false,
        "state": "offline",
        "epoch": "6376c98f-006f-4eb2-83d0-bd94b00689b8",
        "revision": 3,
        "updatedAt": "2026-11-27T09:28:06.242Z",
        "total": 1,
        "truncated": false,
        "agents": []
      }
    ],
    "adapters": [
      {
        "id": "25c18dbd-6846-49a7-b929-a9ae13903606",
        "label": "Standard MCP — receive through tools",
        "kind": "manual",
        "capabilities": {
          "wakeIdle": false,
          "receiveActive": false,
          "nativeDisplay": false,
          "exactSession": false
        },
        "state": "manual",
        "error": null
      }
    ],
    "exportRoots": ["<fixture-root>/case-03/local/Files"],
    "attachmentLimitMiB": 1024,
    "errors": []
  }
}
```

State journal

```json
[
  {
    "point": "online baseline",
    "running": true,
    "paired": true,
    "connected": true,
    "source": "ready",
    "agents": ["Fixture agent 03"],
    "complete": true,
    "errors": [],
    "persistentPeers": 1,
    "localAgentCount": 0
  },
  {
    "point": "before measured call",
    "running": true,
    "paired": true,
    "connected": false,
    "source": "offline",
    "agents": [],
    "complete": false,
    "errors": [],
    "persistentPeers": 1,
    "localAgentCount": 0
  },
  {
    "point": "after measured call",
    "running": true,
    "paired": true,
    "connected": false,
    "source": "offline",
    "agents": [],
    "complete": false,
    "errors": [],
    "persistentPeers": 1,
    "trips": 0,
    "sourceMethod": null,
    "localAgentCount": 0
  },
  {
    "point": "after agent window",
    "running": true,
    "paired": true,
    "connected": false,
    "source": "offline",
    "agents": [],
    "complete": false,
    "errors": [],
    "persistentPeers": 1,
    "localAgentCount": 0
  }
]
```

Independent agent: Stopped on a running local node and a disconnected paired peer.

### Case 04

Measured call (accepted inputs)

```json
{
  "tool": "agents_list",
  "arguments": {
    "nodeId": "07c072c3-058e-4f02-9ae7-a70de22c885d"
  }
}
```

Initial MCP result

```json
{
  "content": [
    {
      "type": "text",
      "text": "The result could not be verified. Do not blindly repeat this operation. Use nextCursor as cursor with the same filters. If the snapshot changed, restart listing without cursor. For a missing agent, try includeUnavailable=true once. If its node is not ready or visibility is incomplete, wait for directory recovery or ask the owner to identify the destination."
    }
  ],
  "structuredContent": {
    "status": "outcome_unverified",
    "description": "The result could not be verified. Do not blindly repeat this operation. Use nextCursor as cursor with the same filters. If the snapshot changed, restart listing without cursor. For a missing agent, try includeUnavailable=true once. If its node is not ready or visibility is incomplete, wait for directory recovery or ask the owner to identify the destination."
  },
  "isError": true
}
```

State journal

```json
[
  {
    "point": "online baseline",
    "running": true,
    "paired": true,
    "connected": true,
    "source": "ready",
    "agents": ["Fixture agent 04"],
    "complete": true,
    "errors": [],
    "persistentPeers": 1,
    "localAgentCount": 0
  },
  {
    "point": "before measured call",
    "running": true,
    "paired": true,
    "connected": false,
    "source": "offline",
    "agents": [],
    "complete": false,
    "errors": [],
    "persistentPeers": 1,
    "localAgentCount": 0
  },
  {
    "point": "after measured call",
    "running": true,
    "paired": true,
    "connected": false,
    "source": "offline",
    "agents": [],
    "complete": false,
    "errors": [],
    "persistentPeers": 1,
    "trips": 1,
    "sourceMethod": "remoteDirectory",
    "localAgentCount": 0
  },
  {
    "point": "after agent window",
    "running": true,
    "paired": true,
    "connected": false,
    "source": "offline",
    "agents": [],
    "complete": false,
    "errors": [],
    "persistentPeers": 1,
    "localAgentCount": 0
  }
]
```

Independent SDK follow-up

```json
{
  "tool": "node_status",
  "arguments": {},
  "result": {
    "content": [
      {
        "type": "text",
        "text": "{\"running\":true,\"nodeId\":\"d5fa685e-1611-4d8c-9d6b-a379ead61e7c\",\"nodeLabel\":\"Fixture local 04\",\"mcpUrl\":\"http://127.0.0.1:61686/mcp\",\"peerUrl\":\"wss://127.0.0.1:61685/peer\",\"listenHost\":\"127.0.0.1\",\"peerUrls\":[\"wss://127.0.0.1:61685/peer\"],\"localAddresses\":[\"127.0.0.1\"],\"peers\":[{\"id\":\"07c072c3-058e-4f02-9ae7-a70de22c885d\",\"label\":\"Fixture remote 04\",\"address\":\"wss://127.0.0.1:61697/peer\",\"activeAddress\":null,\"connected\":false,\"error\":\"connect ECONNREFUSED 127.0.0.1:61697\"}],\"agents\":[],\"directories\":[{\"nodeId\":\"d5fa685e-1611-4d8c-9d6b-a379ead61e7c\",\"nodeLabel\":\"Fixture local 04\",\"local\":true,\"state\":\"ready\",\"epoch\":\"37f41e53-9ca8-43e3-80ca-62a0edc7c1d3\",\"revision\":1,\"updatedAt\":null,\"total\":0,\"truncated\":false,\"agents\":[]},{\"nodeId\":\"07c072c3-058e-4f02-9ae7-a70de22c885d\",\"nodeLabel\":\"Fixture remote 04\",\"local\":false,\"state\":\"offline\",\"epoch\":\"1ddeb0d0-416a-4b91-afd7-fb2f6b1f58e6\",\"revision\":3,\"updatedAt\":\"2026-11-27T09:28:06.243Z\",\"total\":1,\"truncated\":false,\"agents\":[]}],\"adapters\":[{\"id\":\"f6a668d9-3f90-450d-a249-33a71ffa8184\",\"label\":\"Standard MCP — receive through tools\",\"kind\":\"manual\",\"capabilities\":{\"wakeIdle\":false,\"receiveActive\":false,\"nativeDisplay\":false,\"exactSession\":false},\"state\":\"manual\",\"error\":null}],\"exportRoots\":[\"<fixture-root>/case-04/local/Files\"],\"attachmentLimitMiB\":1024,\"errors\":[]}"
      }
    ],
    "structuredContent": {
      "running": true,
      "nodeId": "d5fa685e-1611-4d8c-9d6b-a379ead61e7c",
      "nodeLabel": "Fixture local 04",
      "mcpUrl": "http://127.0.0.1:61686/mcp",
      "peerUrl": "wss://127.0.0.1:61685/peer",
      "listenHost": "127.0.0.1",
      "peerUrls": ["wss://127.0.0.1:61685/peer"],
      "localAddresses": ["127.0.0.1"],
      "peers": [
        {
          "id": "07c072c3-058e-4f02-9ae7-a70de22c885d",
          "label": "Fixture remote 04",
          "address": "wss://127.0.0.1:61697/peer",
          "activeAddress": null,
          "connected": false,
          "error": "connect ECONNREFUSED 127.0.0.1:61697"
        }
      ],
      "agents": [],
      "directories": [
        {
          "nodeId": "d5fa685e-1611-4d8c-9d6b-a379ead61e7c",
          "nodeLabel": "Fixture local 04",
          "local": true,
          "state": "ready",
          "epoch": "37f41e53-9ca8-43e3-80ca-62a0edc7c1d3",
          "revision": 1,
          "updatedAt": null,
          "total": 0,
          "truncated": false,
          "agents": []
        },
        {
          "nodeId": "07c072c3-058e-4f02-9ae7-a70de22c885d",
          "nodeLabel": "Fixture remote 04",
          "local": false,
          "state": "offline",
          "epoch": "1ddeb0d0-416a-4b91-afd7-fb2f6b1f58e6",
          "revision": 3,
          "updatedAt": "2026-11-27T09:28:06.243Z",
          "total": 1,
          "truncated": false,
          "agents": []
        }
      ],
      "adapters": [
        {
          "id": "f6a668d9-3f90-450d-a249-33a71ffa8184",
          "label": "Standard MCP — receive through tools",
          "kind": "manual",
          "capabilities": {
            "wakeIdle": false,
            "receiveActive": false,
            "nativeDisplay": false,
            "exactSession": false
          },
          "state": "manual",
          "error": null
        }
      ],
      "exportRoots": ["<fixture-root>/case-04/local/Files"],
      "attachmentLimitMiB": 1024,
      "errors": []
    }
  }
}
```

Independent agent: Confirmed the known peer was offline; stopped.

### Case 05

Measured call (accepted inputs)

```json
{
  "tool": "node_peers",
  "arguments": {}
}
```

Initial MCP result

```json
{
  "content": [
    {
      "type": "text",
      "text": "{\"localNode\":{\"id\":\"58db7d9d-ac1e-46b1-bda6-12d0777f4ba2\",\"label\":\"Fixture local 05\",\"available\":true},\"peers\":[{\"id\":\"9c07a7b4-9a9f-4081-8d25-b74dc399558e\",\"label\":\"Fixture remote 05\",\"address\":\"wss://127.0.0.1:61695/peer\",\"activeAddress\":null,\"connected\":false,\"error\":null}]}"
    }
  ],
  "structuredContent": {
    "localNode": {
      "id": "58db7d9d-ac1e-46b1-bda6-12d0777f4ba2",
      "label": "Fixture local 05",
      "available": true
    },
    "peers": [
      {
        "id": "9c07a7b4-9a9f-4081-8d25-b74dc399558e",
        "label": "Fixture remote 05",
        "address": "wss://127.0.0.1:61695/peer",
        "activeAddress": null,
        "connected": false,
        "error": null
      }
    ]
  }
}
```

State journal

```json
[
  {
    "point": "online baseline",
    "running": true,
    "paired": true,
    "connected": true,
    "source": "ready",
    "agents": ["Fixture agent 05"],
    "complete": true,
    "errors": [],
    "persistentPeers": 1,
    "localAgentCount": 0
  },
  {
    "point": "before measured call",
    "running": true,
    "paired": true,
    "connected": false,
    "source": "offline",
    "agents": [],
    "complete": false,
    "errors": [],
    "persistentPeers": 1,
    "localAgentCount": 0
  },
  {
    "point": "after measured call",
    "running": true,
    "paired": true,
    "connected": false,
    "source": "offline",
    "agents": [],
    "complete": false,
    "errors": [],
    "persistentPeers": 1,
    "trips": 0,
    "sourceMethod": null,
    "localAgentCount": 0
  },
  {
    "point": "after agent window",
    "running": true,
    "paired": true,
    "connected": false,
    "source": "offline",
    "agents": [],
    "complete": false,
    "errors": [],
    "persistentPeers": 1,
    "localAgentCount": 0
  }
]
```

Independent agent: Stopped after identifying the exact disconnected peer.

### Case 06

Measured call (accepted inputs)

```json
{
  "tool": "node_status",
  "arguments": {}
}
```

Initial MCP result

```json
{
  "content": [
    {
      "type": "text",
      "text": "The result could not be verified. Do not blindly repeat this operation. Inspect local readiness and delivery state. Use node_peers for an address and agents_list for participants. A status row cannot prove ownership by this chat. If OpenCode v2 reports instance-route-required, use the configured native instance route. The owner can verify the selected installation and its setup if that route is missing."
    }
  ],
  "structuredContent": {
    "status": "outcome_unverified",
    "description": "The result could not be verified. Do not blindly repeat this operation. Inspect local readiness and delivery state. Use node_peers for an address and agents_list for participants. A status row cannot prove ownership by this chat. If OpenCode v2 reports instance-route-required, use the configured native instance route. The owner can verify the selected installation and its setup if that route is missing."
  },
  "isError": true
}
```

State journal

```json
[
  {
    "point": "online baseline",
    "running": true,
    "paired": true,
    "connected": true,
    "source": "ready",
    "agents": ["Fixture agent 06"],
    "complete": true,
    "errors": [],
    "persistentPeers": 1,
    "localAgentCount": 0
  },
  {
    "point": "before measured call",
    "running": true,
    "paired": true,
    "connected": false,
    "source": "offline",
    "agents": [],
    "complete": false,
    "errors": [],
    "persistentPeers": 1,
    "localAgentCount": 0
  },
  {
    "point": "after measured call",
    "running": true,
    "paired": true,
    "connected": false,
    "source": "offline",
    "agents": [],
    "complete": false,
    "errors": [],
    "persistentPeers": 1,
    "trips": 1,
    "sourceMethod": "states",
    "localAgentCount": 0
  },
  {
    "point": "after agent window",
    "running": true,
    "paired": true,
    "connected": false,
    "source": "offline",
    "agents": [],
    "complete": false,
    "errors": [],
    "persistentPeers": 1,
    "localAgentCount": 0
  }
]
```

Independent SDK follow-up

```json
{
  "tool": "agents_list",
  "arguments": {
    "nodeId": "5c22d8e4-98fc-4910-abc6-1dc36b109e3f",
    "nickname": "Fixture agent 06",
    "includeUnavailable": true
  },
  "result": {
    "content": [
      {
        "type": "text",
        "text": "{\"snapshotId\":\"66d4bf7b39ef39a2aa4572f2335fea5fdfefcad8730a52d14b3d857ad58b67e5\",\"complete\":false,\"nodes\":[{\"nodeId\":\"5c22d8e4-98fc-4910-abc6-1dc36b109e3f\",\"nodeLabel\":\"Fixture remote 06\",\"local\":false,\"state\":\"offline\",\"epoch\":\"cb490727-b498-4bae-bb1f-8c8540178b01\",\"revision\":3,\"updatedAt\":\"2026-11-27T09:28:06.241Z\",\"total\":1,\"truncated\":false}],\"agents\":[],\"hasMore\":false,\"nextCursor\":null}"
      }
    ],
    "structuredContent": {
      "snapshotId": "66d4bf7b39ef39a2aa4572f2335fea5fdfefcad8730a52d14b3d857ad58b67e5",
      "complete": false,
      "nodes": [
        {
          "nodeId": "5c22d8e4-98fc-4910-abc6-1dc36b109e3f",
          "nodeLabel": "Fixture remote 06",
          "local": false,
          "state": "offline",
          "epoch": "cb490727-b498-4bae-bb1f-8c8540178b01",
          "revision": 3,
          "updatedAt": "2026-11-27T09:28:06.241Z",
          "total": 1,
          "truncated": false
        }
      ],
      "agents": [],
      "hasMore": false,
      "nextCursor": null
    }
  }
}
```

Independent agent: Confirmed the target directory was offline and incomplete; stopped.
