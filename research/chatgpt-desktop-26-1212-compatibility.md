# ChatGPT Desktop 26.1212 compatibility candidate

NCF Agent Interconnect 3.1.1 on Windows 11 was reported to list tools and peers in ChatGPT Work but to reject connect and send. The same computer's CLI could connect. The two reported Desktop builds were 26.1212.4238.0 and 26.1212.5370.0. There is no capture of a failed native invocation from that installation.

## Evidence before updating either working node

- The official Windows update manifest identifies 26.1212.5370.0 as release 26.1212.41730. The macOS archive of the matching release specifies CLI 0.178.0-alpha.5 in its package manifest.
- The Windows branch of the shared Desktop bundle selects either app-contained Core (executables directly under the installed app resources) or a relocated legacy runtime. The app-contained branch does not create the four-file cache required by both Windows resolvers in NCF 3.1.1. Actual selection depends on the package and host settings. The reporter's selection is unknown.
- NCF's Windows startup check also counted every ChatGPT process in the same Windows session. A running Classic executable could block configuration. This explains a false close request, not failures after both apps have exited.
- On macOS arm64 the upstream App Server and Code Mode host at tag rust-v0.178.0-alpha.5 ran with an empty temporary profile, a loopback HTTP MCP and a local scripted Responses endpoint. The configured tool was agent_connect. Both direct and nested dispatch produced one MCP call and one live PreToolUse event with matching thread, turn, call and nickname. This tests the host protocol and does not establish whether Windows Desktop ran the hook.
- In 3.1.1 the reported send diagnostic is generated before an envelope is written, when the invocation metadata or matching hook proof is missing or the argument hash differs. Looking up the control socket happens on a separate path. Its absence alone cannot produce this diagnostic.
- Upstream marks a replayed approval review with review_only. This is not a live invocation. The candidate skips it and continues to exclude subagents.

## Field check on each updated node

Apply the normal setup to one disposable Work chat. Connect a new agent and send one fresh message to another test chat. Verify receipt once in the intended chat. With background delivery enabled, repeat for an idle chat and for an active turn. Record the Desktop and NCF versions, OS, and outcomes separately. An agent listing or a successful CLI-only run does not exercise this path.

On failure, inspect the node's Integrations/Diagnostics/chatgpt.jsonl. The candidate logs bounded stage names and timestamps, with no tool arguments, chat content, tokens, or profile paths. An absent hook event, a failed hook POST, absent invocation metadata and a mismatched witness are distinct observations. The packaged Windows test validates the NCF runtime; only the field check tests the reporter's GUI scenario.

Sources: [Codex host source](https://github.com/openai/codex/tree/rust-v0.178.0-alpha.5), [official Windows manifest](https://persistent.oaistatic.com/codex-app-prod/windows-store-update.json), [official macOS update feed](https://persistent.oaistatic.com/codex-app-prod/appcast.xml).

## Windows Work and local Codex, 17 December 2026

The investigation asks whether an NCF Agent Interconnect connection failure in ChatGPT Work occurs in the Windows hook launcher, in the running session's configuration or before a local Codex thread can handle the call. The [Work and Codex overview](https://help.openai.com/en/articles/20001275-chatgpt-work-and-codex) describes distinct conversation histories. A process list alone cannot identify the host for a particular request.

### Reproduction

Run the [packaged hook probe](../scripts/probe-chatgpt-work-hook.mjs) with a vendor CLI and an installed NCF Agent Interconnect executable. Node.js 22.12 or later suffices. It creates a disposable profile, a loopback Responses fixture and a synthetic MCP endpoint. The test grants trust only in the disposable profile. It matches the authenticated hook POST against the MCP call and the turn started by the test.

```sh
node scripts/probe-chatgpt-work-hook.mjs "$cli" "$app" direct
node scripts/probe-chatgpt-work-hook.mjs "$cli" "$app" nested
```

On Windows 11 with Desktop MSIX 26.1212.5370.0, the vendor CLI 0.178.0-alpha.5, Node.js 24.19.0 and the installed alpha-6 executable, both modes returned one POST, one tool call, the running and completed hook events, and an exact match. macOS arm64 passed both modes with the matching vendor App Server and installed alpha-7. Neither run exercised the signed-in Work GUI.

### Distinguishing failures

In an additional isolated macOS experiment with the same vendor runtime, a test NCF node and loopback model, a session opened before granting trust retained an untrusted hook when the configuration was saved without reloading. The profile query reported trusted. A request to `hooks/list` with the loaded thread ID alone reported untrusted. The same test after an MCP-only reload still produced no hook events. A full reload in the test profile with an empty edit list refreshed the thread and restored the proof. No working profile was reloaded. A missing executable and a missing working directory both produced a started event followed by a failed event. Omitting project trust or using an untrusted project did not disable a trusted user-level hook in these fixtures.

The [upstream hook catalog](https://github.com/openai/codex/blob/rust-v0.178.0-alpha.5/codex-rs/app-server/src/request_processors/catalog_processor.rs) reads a live session for a thread query and loads configuration for a directory query. A missing thread in the inspected server only establishes that this server does not currently have it loaded. [Executor HTTP MCP discovery](https://github.com/openai/codex/blob/rust-v0.178.0-alpha.5/codex-rs/exec-server/src/environment_config.rs) can discover servers independently of the local App Server hook catalog.

### Field evidence

On the affected Windows host, desktop logs placed a Work conversation route around a failed MCP request. NCF logged `connect.no-matching-hook` without a preceding hook registration. The local Codex database and logs showed no corresponding local turn. This is consistent with a different execution path. The available timestamps alone cannot prove which component issued the HTTP request. A separate active writer conflict involved a standalone CLI holding its own thread. The conflict is independent of Work registration.

Preserve the exact-chat check. Neither a conversation identifier from a request nor a recent desktop log entry establishes ownership. Verify registration and conversation-level delivery separately in Work and the local Codex view. An installed adapter reporting ready or a CLI response cannot establish a GUI pass.

On the same Windows installation with alpha-6 unchanged, a new local project chat in **ChatGPT Desktop → Codex → This computer** created a local thread. One hook registration was verified 11 ms later. The agent contacted the other node, received a new arithmetic challenge and returned the expected result. The Windows observer confirmed that the challenge arrived as a new turn without manual input or manual tool confirmation. The sender's journal recorded two send hooks. All three envelopes reached processed, with one return message for the challenge. No alternate CLI or reinstallation was required for this GUI check. A separate read-only attempt to list live threads failed at socket connect with EACCES. No permissions were changed.
