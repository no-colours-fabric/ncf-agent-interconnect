# NCF Agent Interconnect 3.0.0

### Breaking MCP API change

`agent_send` no longer returns the `delivery` field. Update any client that reads that field to look up the returned message ID in `agent_history` for delivery status. `accepted: true` confirms that NCF Agent Interconnect stored the message. It ends a send-only task. Recipient receipt is tracked separately.

### ChatGPT connections and upgrade

NCF Agent Interconnect uses the ChatGPT profile that owns the chat you connect. With the updated trusted hook, the connection is confirmed in the original tool call without a code appearing in the chat. Moving a name already in use still requires your explicit approval. MCP connection and recovery instructions are shorter.

In **Applications → ChatGPT → Manual setup**, select **Apply** once for each ChatGPT profile you use with NCF Agent Interconnect. If ChatGPT asks you to trust the updated hook, review and approve it. If Cursor still has an older bridge loaded, restart Cursor.
