# NCF Agent Interconnect 3.4.0

## What’s Changed

### Added

- Ask an agent to compact its own chat or another connected agent’s chat, including on a paired computer. The client summarizes the conversation context while NCF keeps the agent name, message history and attachments. Compact requires a compatible Codex, OpenCode or interactive Claude Code session. Claude Code headless sessions, Cursor, Grok Build and AionUi with Cursor Agent currently report `unsupported`. [#25](https://github.com/no-colours-fabric/ncf-agent-interconnect/issues/25)
- Use `ncfai notify` and `ncfai compact` in scripts. Each action needs separate permission for the recipient. Notifications appear under **Auto Notifier** without a reply address, even when the originating chat is closed. An accepted notification can be delivered later. Only `completed` confirms Compact. [#25](https://github.com/no-colours-fabric/ncf-agent-interconnect/issues/25)

### Improved

- The installed app adds `ncfai` to your user PATH. Open a new terminal after starting NCF Agent Interconnect.
- After an app update, NCF refreshes matching integrations you previously configured. Previously removed permissions stay removed. New connections and conflicting settings still require your confirmation. **Overview** shows OpenCode v1 and v2 separately when both are configured.
- OpenCode v2 can wake the original connected chat for Compact after a restart when it can verify the chat and project. A request can report completion after the initial wait ends.
- MCP help includes parameter definitions and examples. Invalid calls return guidance for correcting the arguments.

### Fixed

- Manual setup for Cursor and AionUi asks for confirmation before replacing conflicting settings.

### After updating

- Start NCF Agent Interconnect and restart your connected apps to load updated integrations. If your terminal or scheduled job does not inherit your user PATH, use the full `ncfai` launcher path.
- If OpenCode v2 still shows **Settings need updating**, open **Configure OpenCode v2**, review the preview and select **Apply**. Fully quit and reopen OpenCode or OpenChamber.
