# Desktop queue delays after NCF reconnection on macOS

On 25 November 2026 the owner reported that incoming NCF Agent Interconnect messages stayed above the composer in several working chats. Selecting the queued message's steering action admitted it. Some chats had just disconnected and reconnected. The investigation used existing production traffic on one Apple Silicon Mac. Times below are Moscow time (UTC+3).

## Project decision for subsequent work

The owner retired elapsed delivery time as a success or failure criterion on 25 November 2026. Subsequent investigations and acceptance checks use delivery mechanisms and observable state transitions. For a busy chat, verify that one complete ordinary user message enters the intended, already active turn automatically, preserves its turn ID, and leaves no queued duplicate. Check a background chat for focus retention and a cold chat for automatic wake and admission under normal desktop launch. Investigate the built-in browser only if the owner reports an observed browser defect. Historical measurements below describe the incident only.

## Running software and delivery route

The active ChatGPT process recorded release 26.1120.50957 at startup and build 30866 in its log. Its installed package reported the same values. The running NCF Agent Interconnect application path resolved to the installed 1.0.0 package. The three chats sampled live had queue-enabled bindings. Their NCF delivery attempts recorded the runtime `codex-queue`. The profile's initial follow-up mode was `steer`.

On the same Mac on 25 November, the earlier process logged release 26.1111.71704 at 14:41:08 and the subsequent process logged release 26.1120.50957 at 14:44:34. These entries establish the change of running version. Its installation trigger is unknown.

The current desktop's packaged JavaScript contained `turn/steer` and `thread/queue/delete`. A literal search of packaged JS, CJS, MJS and HTML outside node_modules found no `thread-follower-steer-turn`, `thread-follower-start-turn` or `thread-owner-discovery`. This is static evidence. No live legacy IPC request was sent during this incident. The [previous same-turn delivery test](chatgpt-live-legacy-delivery-macos.md) used ChatGPT 26.1111.71704 build 29030 and a legacy binding.

## Live queue and transcript correlation

Both local profiles' native queue databases were sampled read-only every second for 90 seconds. At 19:28:43 three distinct NCF entries were present in the active profile, one per chat. Each recipient had already completed a reconnection. The corresponding dispatches were issued and awaiting admission. The transcript was checked after all three entries were released.

| Recipient   | Reconnection confirmed | NCF created | Full user item in transcript | End-to-end delay |
| ----------- | ---------------------- | ----------- | ---------------------------- | ---------------: |
| Coordinator | 19:20:54               | 19:28:32    | 19:29:52                     |           80.5 s |
| Second chat | 19:27:38               | 19:28:40    | 19:30:46                     |          126.0 s |
| Third chat  | 19:24:33               | 19:28:38    | 19:31:22                     |          163.4 s |

All three user items matched the original client message ID and full payload hash within their exact bound chat, allowing the optional trailing newline recognized by the NCF adapter. Each appeared once, under the turn that was running at message creation. For each recipient, the desktop log recorded successful responses to `turn/steer` and then `thread/queue/delete` immediately before the transcript event. Each steer RPC took 1 ms. The owner reported manually releasing queued messages. The RPC logs show the operation and target, but do not identify a physical click.

The retrospective window included 57 inbound queue-route dispatches created between 18:55:00 inclusive and 19:29:00 exclusive across seven recipients. All 57 matched a completed user item in their bound chat by client message ID and full payload hash. Twenty-five took over 60 seconds from NCF creation to that item, seven took over five minutes, and the maximum was 374.2 seconds. This window includes the owner's interventions. It cannot establish the unattended delivery rate or UI render time.

Another chat received two earlier messages at 19:17:41, after 374.2 and 345.7 seconds. The disconnect completed at 19:19:44 and reconnection at 19:20:18. The last ordinary message for that recipient in the window also entered before the disconnect. Those earlier deliveries cannot be attributed to reconnecting.

## Why the messages wait

The installed NCF adapter attempts a direct `turn/steer` when it has a shared connection to the owner and can identify its active turn. The shared control socket expected by this adapter was absent in the affected profile when inspected. Its separate client path can insert a persistent queue row. The NCF binding and the desktop's consumption of that row are distinct operations.

In this desktop build, the server-backed queue's resume handler returns while the current turn is `inProgress`. Its send-now handler can steer a selected row into a streaming turn and then delete the queue row. The observed desktop RPC sequence matches this second path. This explains how the owner could deliver pending messages without ending the turn. Completing one turn also need not admit every queued row at once. During an earlier burst, several messages entered the coordinator's transcript up to 54.9 seconds after the turn that was active at their creation had ended.

No working chats were steered, restarted or reconfigured by the investigator. The measurements establish a delay between enqueue and admission in this running release. Whether any particular item would wait indefinitely without intervention, and whether merely changing tabs could release it, remain unverified.

The experimental schema generated locally from the current bundled CLI lists queue add, list, update, delete, reorder and start, plus a separate `turn/steer`. The queue-add parameters are `clientUserMessageId`, `input`, `responsesapiClientMetadata` and `threadId`. There is no explicit queue-add option in that schema asking the desktop owner to steer the row. An authorized owner-side operation to consume one exact queued submission into an expected active turn is a proposed integration contract. Its availability to NCF under normal launch has not been demonstrated on this build.

## Direct comparison with 26.1117.41037

Compared the official Apple Silicon 26.1117.41037 archive (desktop build 29803, CLI 0.171.0-alpha.13) with the installed 26.1120.50957 package (desktop build 30866, CLI 0.171.0-alpha.13.2). Read the desktop resources and package metadata directly. The downloaded members passed ZIP CRC verification. macOS verified the extracted old CLI bundle signature. The active desktop's startup log identified stdio as its local App Server transport. The November 23 release notes for the 26.1120 desktop series describe preview and review changes. [Official archive feed](https://persistent.oaistatic.com/codex-app-prod/appcast-26.1117.41037.xml) · [OpenAI changelog](https://learn.chatgpt.com/docs/changelog)

Generated the experimental JSON protocol schema with each bundled CLI. Both expose the same 189 client request names and 87 server notification names. The schemas for queue add, queue start, queue update, turn steer, thread inject items and starting an MCP event stream match. The changed individual v2 schemas add the `daybreakProgramPropagationEnrolled` thread property. The remote-control and pairing request names also match.

In both desktop packages the server queue's resume handler returns when the current turn is in progress. The separate send-now branch can steer a selected entry during streaming and delete it. This holds for the host and renderer implementations. The local-chat MCP App submission handler in both versions passes `queueModeOverride: "queue"`. Both local daemon selection branches still require an opt-in and a usable daemon on a supported platform. Neither inspected package's JS, CJS, MJS or HTML outside node_modules contains the literal legacy steer or owner-discovery method names.

### Isolated two-process check

Ran the same event-driven test against both exact CLIs with a fresh temporary profile for each run. Two independent stdio App Servers shared that test profile. A local synthetic provider streamed reasoning on the owner's turn until the test released it. The external client used the correct chat and turn IDs. An active reasoning event established the starting state. Another reasoning event after enqueue, a queue read, the accepted owner steer and the completed user item established the ordering. Elapsed time was not an acceptance condition.

| Operation while the original turn was active                                   | Result on both versions                                                                                                                                                               |
| ------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| External client reads the thread and calls `turn/steer`                        | The client reports `notLoaded`; steer returns `thread not found`.                                                                                                                     |
| External client calls `thread/resume`, then retries steer                      | Resume reports an active writer. Steer still returns `thread not found`.                                                                                                              |
| External client calls `thread/inject_items`                                    | Returns `thread not found`.                                                                                                                                                           |
| External client calls `thread/queue/add` with a full multiline Unicode message | The server echoes the exact body and client message ID. One copy stays in the queue while the original turn is held. No matching user item is observed in that turn during the check. |
| Either client calls `thread/queue/start`                                       | The external client is asked to resume the thread. The owner reports an active or pending turn.                                                                                       |
| Owner connection calls `turn/steer` with a distinct full multiline message     | Returns the original turn ID. A completed ordinary user item has the exact text in that same turn.                                                                                    |

The controls establish which connection can steer. The fixture had no GUI. The stock desktop evidence above comes from real working chats and includes owner interventions. No unattended full-message delivery into an existing background GUI turn, with focus preserved, was demonstrated on 26.1120.50957. A paired third-party Remote Control client was not tested. The test concerns macOS arm64. [App Server steering contract](https://learn.chatgpt.com/docs/app-server)

### Can the receiving agent pull the message?

The installed NCF Agent Interconnect 1.0.0 MCP implementation guards reads of messages already in a native delivery attempt. While an incoming row is ready and its dispatch is in progress or uncertain, `agent_read` cannot release that body and `agent_history` withholds its text and attachments. An eligible incoming NCF message can instead be returned through an agent-initiated `agent_read` before native dispatch reserves it. This produces a tool result in the calling chat. The App Server's separate `thread/queue/list` can inspect queued input without consuming the row. Neither read operation performs the desktop's send-now action.

### Candidate change in the desktop-owned CLI

The public source tag matching the bundled CLI in build 30866 contains `QueuedItemService::watch_external_messages`. The process discovers external queue changes for loaded chats and looks up the thread in its own manager. Its dispatch task returns when the thread reports `AgentStatus::Running`. The existing idle branch can start a new turn. Removing the running-state guard alone would still leave the idle-only behavior. [Queue extension source](https://github.com/openai/codex/blob/rust-v0.171.0-alpha.13.2/codex-rs/ext/queue/src/service.rs)

A candidate patch would add an opt-in delivery mode for authorized NCF submissions and handle it inside the desktop-owned process using the same active-turn validation and ordinary user-input path as steering. Preserve the original client message ID. Coordinate queue consumption with manual send, turn changes and recovery so an uncertain submission cannot produce a duplicate. A formatted message heading alone cannot authorize this behavior. This uses the existing durable queue and ordinary stdio desktop connection. It does not require a second owner or a UI click. [App Server steering contract](https://learn.chatgpt.com/docs/app-server)

The installed desktop contains an executable override branch. During a patched-binary trial, verify that a normal GUI launch selected the intended CLI and that this process owns the target turn. Check automatic delivery in a busy background chat and separately check chat wake and admission after a cold restart. No custom CLI was built, selected or installed in this assessment.

The installed build's CLI reports `0.171.0-alpha.13.2`. Its executable is listed by hash in the outer macOS bundle's `_CodeSignature/CodeResources`. An in-place edit would invalidate that resource seal. In the desktop's App Server host, the executable resolver checks `CODEX_CLI_PATH` and accepts an external executable path before selecting the bundled CLI. This is a launch-time selection. Building a matching patched CLI separately can be done while agents work; activating it for a GUI-owned session requires a new owner process. Persistent selection through an ordinary GUI launch and acceptance of a custom build have not been demonstrated. No stock hot-reload mechanism for the compiled queue handler was identified. [Apple code signing technical note](https://developer.apple.com/library/archive/technotes/tn2206/_index.html)

### Alternative in the desktop JavaScript layer

In 26.1120.50957, the packaged App Server host JavaScript and a renderer bundle both contain a queue controller with separate resume and send-now branches. Send-now can address a queued item in a named streaming conversation, pass its original client user message ID to the steering operation and remove its queue entry after that operation. A desktop-side integration could consume a queue-change event in the controller that owns the chat and invoke the existing send-now path for an explicitly authorized NCF item. A proof would need an unselected chat, a preserved turn and client message ID, a single complete user item, an empty corresponding queue entry and unchanged selection. The presence of bundled code does not establish that this controller is active for every background chat. No public extension entry point to load such a handler into an already running stock desktop was verified. No desktop JS patch was installed or run.
