# QA 37: unexpected argument to node_peers

Related: [MCP chat actions and recovery guidance](mcp-chat-actions-and-recovery-36-37.md).

## Environment and scope

- NCF Agent Interconnect `1.1.0`, source `5a06f99eb2e5bd23c937c54fdddc411984186871`. NCF abbreviates No Colours Fabric.
- macOS `26.5.2` arm64, Node `22.12.0`, MCP SDK `1.32.2`.
- The live attempt failed at the Codex HTTP transport, leaving server validation unverified. The follow-up used an archive of the exact source, a disposable profile, the repository loopback preload, and the MCP SDK Streamable HTTP client.
- One measured `tools/call` for `node_peers` with arguments `{"qaProbe":"unexpected"}`. No empty-arguments control was run. The isolated peer count was zero before and after. The server and client were closed, and the archive and profile were removed.

## Exact SDK result

```json
{
  "content": [
    {
      "type": "text",
      "text": "MCP error -32602: Input validation error: Invalid arguments for tool node_peers: Unrecognized key: \"qaProbe\""
    }
  ],
  "isError": true
}
```

The SDK received an error tool result with `isError: true` and no structured content. The server rejected the extra key and identified it explicitly. The response did not explain that this tool accepts no arguments or provide a specific recovery action. This confirms the server-side validation refusal and the missing recovery guidance for this error; recovery was not exercised.

Planned follow-up only: preserve strict validation and include explicit recovery guidance for this SDK-level refusal. The agent should reread the `node_peers` contract and omit the extra field. Any valid invocation belongs to a separately authorized control.

## Probe source

Save the probe as `probe.mts` at the root of a disposable archive of the pinned source. With the dependencies for that revision available, run:

```sh
node --experimental-sqlite --import tsx --import ./test-desktop/network-test-isolation.ts ./probe.mts
```

```ts
import { mkdtemp } from 'node:fs/promises';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { NodeService } from './desktop/core/service.js';
import { SettingsFile } from './desktop/core/settings.js';

const directory = await mkdtemp(path.join(process.cwd(), 'qa-profile-'));
const settings = new SettingsFile(directory);
await settings.load();
settings.value.peerPort = 0;
settings.value.mcpPort = 0;
await settings.save();

const service = new NodeService(directory, { codexSockets: () => [] });
const client = new Client({ name: 'QA-37 invalid argument', version: '1' });
let stage = 'server startup';
try {
  await service.open();
  const url = new URL(service.snapshot().mcpUrl);
  if (url.hostname !== '127.0.0.1' || service.settings.value.peers.length !== 0) {
    throw new Error('The fixture is not an empty loopback node');
  }
  stage = 'SDK initialization';
  await client.connect(
    new StreamableHTTPClientTransport(url, {
      requestInit: { headers: { Authorization: 'Bearer ' + service.settings.value.localToken } },
    }),
  );
  stage = 'measured tools/call';
  console.log('MEASURED tools/call node_peers {"qaProbe":"unexpected"}');
  const result = await client.callTool({
    name: 'node_peers',
    arguments: { qaProbe: 'unexpected' },
  });
  console.log('MCP_RESULT');
  console.log(JSON.stringify(result, null, 2));
  console.log('PEER_COUNT_AFTER ' + service.settings.value.peers.length);
} catch (error) {
  console.error(JSON.stringify({ stage, error: String(error) }));
  process.exitCode = 1;
} finally {
  try {
    await client.close();
  } finally {
    if (service.store) await service.close();
  }
}
```
