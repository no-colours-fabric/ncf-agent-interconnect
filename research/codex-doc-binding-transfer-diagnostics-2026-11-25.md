# Codex binding transfer diagnostics for Док

On 25 November 2026, the owner authorized moving the existing `Док` binding
to the current chat while preserving its history. The expected flow is to
offer the transfer choice in the destination chat, then confirm the
history-preserving transfer.

## Observation

- On initial connection, retry and the later transfer request,
  `agent_connect` returned `The requested name is already bound. Use its
original Codex chat or restore the Desktop integration.` No transfer choice
  or current-chat confirmation was returned.
- Read-only node status showed a running node, existing Codex binding
  generation 2, and six unread messages. Its `codex-desktop` adapter reported
  `ready`, `exactSession: true`, `receiveActive: true` and no error. It last
  verified its desktop owner at 24 November 2026 20:29:04 MSK. These fields
  describe the saved binding.
- Host: macOS 26.5.2 (25F84), arm64. Installed bundles: ChatGPT 26.1120.50957
  (30866) and NCF Agent Interconnect 1.0.0 (bundle build 1.0.6). Active process
  versions were not established. Two visible Codex IPC socket candidates passed
  file type, user ownership and directory permission checks. Those checks do
  not establish connectivity or ownership of a chat.

## Failure path

At workspace SHA `d21566cb2b06e6d831a03a8a5e90c7acb31810b9`, `connectAutomatic`
enters `requestCodexRecovery` after desktop owner discovery returns no admitted
owner for the requesting chat. For an occupied name, recovery requires the
requesting chat, saved binding and saved adapter to match, and the saved adapter
to qualify for queue recovery. The observed error is raised at that gate, before
the usual transfer offer. Static inspection of the installed package confirmed
the same error and requesting-chat check in `build/core/service.js`.

The reason no desktop owner admitted the requesting chat and the specific
condition that rejected recovery remain unverified. No credentials, chat
contents or private paths are included. No settings, binding or history were
changed. The NCF message to Bob was not sent.

## Scenario comparison

| Scenario                                             | Evidence                                                                                                                                                                                                                                                                                                                         |
| ---------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A different chat verified by desktop owner discovery | The isolated MCP fixture offers `nickname_in_use`, retains the old binding until confirmation, then moves the name to the requesting chat. No live transfer of `Док` was run through this path.                                                                                                                                  |
| The original chat during recovery                    | Isolated fixtures cover same-chat queue recovery and reconnection after disconnect with history preserved. A prior live macOS check restored the original chat's desktop route on ChatGPT 26.1111.71704 (29030) and NCF candidate `04fa3417aebc96e3920ca7160c2ce147e41c279d`. The current original `Док` chat was not exercised. |
| A chat with metadata but no desktop owner admitted   | The current live attempt reached the occupied-name guard in `requestCodexRecovery`. The old binding remained present. The attempt never reached the normal transfer offer.                                                                                                                                                       |

Three focused tests in `test-desktop/codex-adapter.test.ts` passed on Node
22.12.0 (`5` TAP tests including subtests, no failures or skips). The first
invocation was blocked at fixture creation by `listen EPERM`. The reviewed
rerun used isolated temporary profiles and local sockets. These tests do not
verify the installed desktop application or the live `Док` transfer.

Related: [occupied-name transfer without a desktop owner](codex-occupied-name-transfer-without-desktop-owner.md).
