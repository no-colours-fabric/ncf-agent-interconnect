# NCF Agent Interconnect 3.0.1

Cursor can now discover NCF Agent Interconnect’s MCP tools before the local node starts. After the node starts or restarts, the next tool call reconnects through the same bridge without `mcp_auth` or restarting Cursor. Error messages distinguish a missing connection file, a refused connection, and rejected authorization. [#18](https://github.com/no-colours-fabric/ncf-agent-interconnect/issues/18)
