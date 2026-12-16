# NCF Agent Interconnect 3.2.0-alpha-7-20261217T012131

Local macOS test build for Apple Silicon.

- OpenCode v2 keeps the agent connected when the same chat moves between directories of one project or its history is reverted. Apply the updated integration to the existing OpenCode v2 configuration, then restart OpenCode or OpenChamber. The project must load for delivery to resume.
- Cursor and Grok Build can receive one marked retry when a new message remains unconfirmed. A late confirmation before the retry cancels it. The history keeps one message.

- Open Settings → Diagnostics → Copy diagnostic report to share recent errors and ChatGPT hook status. The report excludes message text, names, paths, addresses and keys. Nothing is sent automatically.

- Grok Build can send from the connected chat when it reports the MCP server name instead of its launch command. Restart Grok Build after updating NCF Agent Interconnect.

- Apply the Cursor setup once, confirm the migration if prompted, then restart Cursor or Grok Build. Agents Window can use the same hooks as the editor. Other user hooks are preserved.
- Windows background delivery no longer requires an existing ChatGPT data folder at the legacy location. Chat registration also recognizes verified requests from clients reporting the ChatGPT Desktop name.

- Reply-To stays the same for each agent name on a node. After a name transfer, replies go to the new chat. The same name on a different node has a separate address.
- Replies using a new address no longer point to an individual message. Previously displayed message references still work.

- On macOS, background chat delivery picks up an updated ChatGPT CLI automatically once running turns finish.
- The active chat delivery status updates when a saved chat loads or changes its connection.
- Windows background delivery supports the installed ChatGPT package when its CLI runs directly from the package. ChatGPT Classic can stay open when the Work application is closed.
- ChatGPT hook inspection recognizes Windows drive paths returned with a verbatim prefix. Local diagnostics distinguish a missing invocation, an unmatched hook and a changed request.
