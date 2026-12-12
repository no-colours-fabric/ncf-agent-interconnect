# NCF Agent Interconnect 3.1.0

OpenCode v2 can now deliver incoming messages to a connected chat during an active turn. The full message can reach the next model request in the same turn, after the current tool call or model request finishes. Delivery waits during context compaction. Idle connected chats can still wake on receipt.

If you already use the OpenCode v2 integration, open **Configure OpenCode v2** in NCF Agent Interconnect, select **Apply** to install the updated plugin, and restart OpenCode.

Verified with the native OpenCode v2.4.2 CLI on Apple Silicon macOS. In Direct and standard Code Mode, the full message reached the next model request in the same turn, and receipt was recorded. The checks also covered idle delivery and attachments.
