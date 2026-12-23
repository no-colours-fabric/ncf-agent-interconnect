# OpenCode v2 delivery during an active turn

Determine whether OpenCode can deliver an entire incoming text inside a turn already in progress. The earlier [native CLI matrix](opencode-v2-native-next-round-2026-11-26.md) verified queued delivery and idle wake.

## Native experiment

The isolated test used the official [OpenCode 2.4.2 Darwin arm64 archive](https://github.com/anomalyco/opencode/releases/tag/v2.4.2), SHA-256 `d5a8c9fb4b121ebd531d9369d7ba6ce8af91c9d4d51d6685dbb4e0c7224fa5f3`. The CLI and plugin ran against disposable HOME, XDG and project directories, a loopback provider and two separate native sessions. The provider was a deterministic OpenAI-compatible stub. The stock host scheduled the turns, executed the tool and constructed each provider request. The plugin used the public `ctx.session.prompt({ sessionID, id, text, delivery, resume: true })` interface and subscribed to `session.inbox.delivered`. See the [plugin contract](https://opencode.ai/docs/build/plugins/server/).

1. Start a turn and hold the first provider response open. Submit one new item to the same session from the plugin. Verify the returned ID, delivery mode and full text, including two line breaks, Unicode and a unique trailer.
2. Keep the provider held for a further 300 ms and check that no second model request is issued. Release the first response with a tool call.
3. Hold the model's next response open. Inspect the actual request for the tool result and an exact, full user message. Count delivery events for this inbox item before releasing the final response. Then finish the turn and inspect any subsequent request.

| Mode  | First request after tool result | Delivery events before final response | First provider request with complete text              | Total delivery events for the item |
| ----- | ------------------------------- | ------------------------------------: | ------------------------------------------------------ | ---------------------------------: |
| queue | No incoming text                |                                     0 | Third, after the final response of the original turn   |                                  1 |
| steer | Full text exactly once          |                                     1 | Second, before the final response of the original turn |                                  1 |

Times from native submit, for ordering only: queue reached the second request at +383 ms, produced the terminal response at +407 ms and reached the third request with the text at +420 ms. Steer reached the second request with the text at +342 ms and produced the terminal response at +353 ms. The artificial hold dominates these figures. A provider request already in flight retains its original contents.

The standalone bench is retained locally under `.local/qa/opencode-v2-steer/probe.mjs`. Run with `node probe.mjs /absolute/path/to/official/opencode`.

## NCF integration boundary

At source revision `711a5982ce578d75bd5c5be6c621cfe960d99f54`, `desktop/integrations/opencode-v2.ts` constructs and hashes a queue-mode prompt and checks the returned mode. Readiness also waits on `context.session.wait`. A busy status invalidates the current receive revision and revokes readiness. In `desktop/core/opencode-v2-adapter.ts`, delivery requires a valid arm for the exact bound session. Replacing the mode string alone leaves the busy-session readiness gate in place.

For active-turn delivery, distinguish a verified busy session eligible for steering from idle wake and from unavailable or revoked sessions. Carry the selected mode through prompt construction, hash and returned-item validation. Preserve the owner and generation checks, session preflight and committed delivery-event confirmation. The experiment exercised the native plugin boundary; an end-to-end NCF change, idle-wake regression check and other OpenCode versions are outside its results.

## Active execution after provider retry, 21 December 2026

Investigated a long-running OpenChamber session (session version 2.5.1, NCF Agent Interconnect 3.2.1-alpha-3). A provider transport timeout was followed by a new assistant step in the same execution. Four incoming items waited until interruption. The oldest waited about 114 minutes. Matching the stored projection metadata against the two canonical native modes showed queue for the first and steer for the other three. All four had committed receipts but the corresponding assistant turns ended as aborted before a recorded first token. A receipt alone cannot establish that the model considered the change. The local host event table had no retained event stream, so the precise historical trigger remains unconfirmed.

Replayed a synthetic host sequence on the plugin at d9cf5964 using the isolated host and node fixtures from test-desktop/opencode-v2-plugin.test.ts. Bind a session, issue execution.started and check the steer grant. In the experimental branch of the test emit session.retry.scheduled without a second execution.started. Emit ten step start/end pairs, then a compaction start/end pair, while the native session wait is still busy. The control remained ready for steer. The retry branch remained revoked both before and after compaction. Interruption restored queue readiness. The retry event clears busy and revokes the grant, and this plugin does not subscribe to session.step.started.

In a disposable copy, subscribing to session.step.started and treating it as active execution restored steer. Both fixture branches accepted one exact-session prompt with the full body and one projection before interruption. The installed server bundle defines the step event. This experiment did not exercise a live retry on that server. Before integration, test repeated retries, recovery before binding, compaction, stale steps after termination, priority of terminal events, and the original no-retry path against the native server. No installed plugin, working chats or settings were changed.

### Native retry validation, 2026-12-21

The bundled OpenChamber server (OpenCode 2.5.1, arm64) ran with a 2.4.2 CLI client, isolated HOME/XDG, a disposable NCF node and a loopback model provider. The provider returned HTTP 503 on the first request, then held the second request open while the node sent a follow-up. At b4e799d the host had not emitted a new step when the second request reached the provider. Waiting for step.started alone admitted the follow-up in a second execution.

At ea11e0c, a retry keeps an active session eligible for steer. A fresh step can also establish activity when an execution start was missed. Direct and Code Mode both passed with four different follow-ups after HTTP 503. The provider saw one additional marker on each of four model steps, in order, with no duplicated marker. Each run recorded one execution and five inbox deliveries including the initiating prompt. Both sides recorded processed for all four follow-ups before the test ended. The plugin did not interrupt the provider request. The GUI and the original working session were not part of this isolated test. The precise cause of the original incident remains unverified.
