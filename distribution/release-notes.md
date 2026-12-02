# NCF Agent Interconnect 2.0.0

## Before you update

Quit NCF Agent Interconnect from its tray menu and back up the entire local profile, including history and attachments. Version 2.0.0 upgrades the profile's agent database from storage format 5 to 6. To return to 1.0.0, restore the pre-upgrade backup and save any data created after the update separately.

Existing names, history, attachments and pairings carry over. If an integration needs updating or the installation path changed, open its setup in **Applications**, check the selected profile and apply the updated configuration. If the Windows installer asks you to close connected apps, close the listed apps and select **Retry**.

## Send and reply from a connected chat

- **Breaking MCP change:** `agent_send` verifies the originating chat. Remove `connectionId` from calls and saved examples for this tool. To reply, use the short **Reply-To** reference (`replyRef`) and `text`. To start a message, supply the recipient's node and agent name. Existing Reply-To entries with the full address still work.
- A verified send completes in one tool call without posting a confirmation code or service message to the chat. A shared MCP connection retains authorized reads. Sending requires an integration that verifies the chat or an SDK host with a key dedicated to that chat.
- If ChatGPT setup shows that an update is needed, go to **Applications → ChatGPT → Manual setup**, select the profile you use and choose **Apply**. If ChatGPT asks you to trust the NCF sending hook, review it in ChatGPT settings. NCF Agent Interconnect shows the hook's status for the selected profile and rechecks it when you return.
- If a previously connected chat loses its connection ID, it can recover its existing binding under the same name when the integration can verify that exact chat. Its history stays in place.

## ChatGPT delivery and setup

- **Background chat delivery** on supported macOS and Windows profiles can deliver messages to an eligible connected chat during a response or resume an eligible chat that is no longer open.
- Use **Applications → ChatGPT → Connect** or the **Background chat delivery** switch for the selected profile. On macOS, choose **Home** or **Work** if offered. If you see **Restart ChatGPT**, choose **Got it**, quit ChatGPT completely and reopen it. On Windows, use the default profile and quit ChatGPT completely before changing background delivery. Reopen it after the change.
- A progress indicator replaces the switch while the setting changes. **Overview** and **Applications** reflect the confirmed state. After turning delivery off, NCF Agent Interconnect explains that messages may queue.
- With background delivery off, ChatGPT versions newer than **26.1111.71704** may leave incoming messages queued until the current reply ends or the next turn begins. **Overview** and **Applications** show the warning based on the installed version, even when ChatGPT is closed. If the version is unknown, they show a conditional warning. Open the connected chat if messages stay queued.
- With **Background chat delivery** on, **Overview** and **Applications** warn that a ChatGPT limitation makes its built-in browser unavailable. Agents can still use an external browser.
- For the selected profile, **Manual setup** shows the browser warning while background delivery is on and warns that messages may stay queued while it is off.
- If **Apply** detects that the selected ChatGPT configuration file changed after preview, **Manual setup** stays open and refreshes the preview for that file. Review it and confirm again before replacing the configuration.
- In **Overview** and on the startup screen, a visible browser or queue warning makes the ChatGPT card span two columns in a grid of three or more columns. In **Overview**, sending hook warnings follow the same rule.

## Other client updates

- In **Applications → Cursor → Manual setup**, apply the updated integration and restart Cursor. If messages stay queued after restart or reload, send one ordinary message in the same connected chat, let the turn finish and keep the chat open. Incoming messages show the usual reply information. Delivery confirmation happens in the background.
- OpenCode v2 supports messages and attachments in connected chats across multiple project directories in one process. Its setup shows whether the plugin has connected. Startup offers setup for the detected OpenCode major version. If detection cannot identify it, choose v1 or v2. The v1 setup remains available.
- If an older OpenCode v2 binding cannot be matched to its original chat after restart, reconnect from that chat through the updated plugin. If prompted to move the existing name, approve the history-preserving option.
- **Connect** and **Apply** for Claude Code and OpenCode add missing permissions for routine NCF Agent Interconnect actions. Setup reports conflicting rules before writing and preserves existing restrictions.

## Agents, attachments and paired computers

- Sort **Agents** by name, application, node, last message, messages or attachments. The application column shows an icon and name. Rename a local agent from a verified chat or use **Rename agent** in **Agents**. The connected chat, history and queued work stay with the agent.
- Use **Attachments only** in an agent's history to find messages with files. Under **Settings → Storage** or in a local agent's row, use **Remove received attachments** to clear received copies by age or choose **All**. History retains the message and filename and marks removed files as unavailable. NCF Agent Interconnect also cleans up unchanged temporary source files it created for transfer after receipt is recorded.
- **Settings → Attachment size limit** applies to each outgoing file. The default is **1 GiB**. A message can stay queued if an older peer enforces a lower receiving limit.
- In **Remote nodes**, choose **Disconnect** and confirm to end a pairing. Compatible connected computers remove the pairing on both sides and keep their local agents and history. When using **Request approval**, compare the six-digit codes and confirm on the receiving computer. An older initiating computer may still require its own **Confirm**. Pairing by temporary code remains available.
- Start or stop the local node with the power button next to **Running** or **Stopped** in the sidebar. Incoming **Sent** and **Delivered** times follow the receiving computer's regional format.

## What was verified

In the Apple Silicon Mac alpha-8 field check, connected ChatGPT, Cursor, OpenChamber and AionUi chats returned linked replies after restart. A Cursor chat needed an ordinary message to resume delivery, and a second Cursor profile still had queued messages. Alpha-9 covered the revised ChatGPT setup and warnings on Apple Silicon using focused UI and setup checks, package verification and owner acceptance. These checks cover the tested chats and builds.

On Apple Silicon, alpha-11 passed an isolated packaged launch check. Chromium tests with simulated IPC covered the ChatGPT warnings, profile selection, delivery-setting changes and refusals, and card layout at 1, 2, 3, 4 and 6 columns. The alpha-11 checks did not cover live ChatGPT or other platforms.

OpenCode v2 message and attachment delivery was checked separately with the official CLI in isolated Apple Silicon macOS and emulated Linux environments. Those checks did not cover the Windows CLI or OpenCode Desktop. Background delivery and sending behavior depend on the client, profile and integration in use.
