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
