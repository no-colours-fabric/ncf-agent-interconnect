# NCF Agent Interconnect 3.3.0

## What’s Changed

### Added

- Incoming messages can wake the original connected OpenCode v2 or OpenChamber chat after a restart, without reopening its project folder manually. If its Git worktree was removed, the same idle chat can resume in the verified main project folder. Messages stay queued if NCF cannot verify the project or chat.
- On macOS, Windows and Linux, incoming messages can wake a connected idle local Grok Build chat through a background task that requires Shell output notifications. On Windows, the task uses PowerShell.

### Improved

- Agents can appear online as soon as automatic delivery to their chat is ready, including after an NCF restart. Agent search includes bound names by default, even when their availability is unknown.
- A busy OpenCode v2 chat can receive messages during the same turn even when the model provider is retrying a request. The message can reach the next model step.
- An unused Cursor or Grok Build delivery retry follows the agent’s current chat after reconnecting or after an approved transfer with history. The retry still runs at most once and carries a possible-duplicate warning.

### Fixed

- Inbox reads can return later messages even when an entire page is held pending delivery confirmation. [#19](https://github.com/no-colours-fabric/ncf-agent-interconnect/issues/19)
- Claude Code can read later messages after an unconfirmed delivery. AionUi can deliver later messages when its chat becomes idle after an unconfirmed send.
- On macOS, background delivery can recover after a ChatGPT update when NCF can still verify the installed CLI. A queued message can wake its idle Codex chat without a second send. Reconnecting to the same Codex chat and profile can record the original receipt when delivery is confirmed. Related: [#11](https://github.com/no-colours-fabric/ncf-agent-interconnect/issues/11).

### After updating

- **OpenCode v2 or OpenChamber:** In NCF Agent Interconnect, open **Configure OpenCode v2** for your existing profile. Review the preview, select **Apply**, then fully quit and reopen OpenCode or OpenChamber.
- **Grok Build:** After restarting Grok Build, reconnect the agent under the same name in the same local chat to start the background task again. The chat must support Shell output notifications. On Windows, use PowerShell. Approve the task if prompted.
