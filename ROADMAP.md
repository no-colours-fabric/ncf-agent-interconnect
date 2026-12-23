# Roadmap

A working notebook for ideas, requests, and deferred work on NCF Agent Interconnect. Entries may be incomplete or exploratory; they are not commitments.

## Conventions

- Write all roadmap entries in English, including ideas originally described in another language.
- Give each new entry the next permanent ID: `R-0001`, `R-0002`, and so on. Never renumber or reuse IDs, including IDs moved to issues.
- Track incidents and bugs in GitHub Issues. `R-0009` was moved to [issue #1](https://github.com/no-colours-fabric/ncf-agent-interconnect/issues/1).
- Keep a short title in the heading. Revise the title as the idea becomes clearer; keep its ID.
- Write freely below the checkbox: observations, questions, alternatives, links, and evolving requirements may take as much space as needed.
- `- [ ]` means unfinished. Change it to `- [x]` only when the work is complete; add a brief outcome and a PR or release link when available.
- Separate entries with `---`. Add new entries at the end so numbering follows the order of capture.

## Adding an idea

1. The owner describes an idea. Ask at most one clarifying question if needed.
2. Restate the idea in clear, structured English, preserving its intent. Add only minor details that do not conflict with it.
3. Show the proposed entry to the owner and request approval.
4. Add or revise the entry only after the owner explicitly approves it.
5. Commit approved `ROADMAP.md` changes directly to `main` and push them immediately.

## Entry template

```markdown
## R-NNNN — Short title

- [ ] Open

Free-form notes, questions, and requirements.

---
```

The template is an example, not an entry. Replace R-NNNN with the next available ID.

## R-0001 — Automatic node discovery for pairing

- [x] Done — released in [v0.19.0](https://github.com/no-colours-fabric/ncf-agent-interconnect/releases/tag/v0.19.0).

Make pairing multiple nodes easier through automatic discovery on the network.

Expected flow:

1. The user launches the app and sees detected active nodes.
2. The user selects a node and clicks Pair.
3. The app immediately prompts for a pairing code.
4. The user can repeat these steps for other nodes.

Released outcome ([8c1cf91](https://github.com/no-colours-fabric/ncf-agent-interconnect/commit/8c1cf91720539dcdd3b80950030a8f47235609cd)): opening the window starts a bounded local IPv4 search. Results are grouped by claimed node ID and remain unverified until explicit pairing. The user can select an address and pair by code or enter an address manually. Verification covered isolated discovery and pairing regressions, network fixtures, and renderer UI. Native UDP discovery between two physical hosts was not run for this release.

---

## R-0002 — Long-term agent profile

- [ ] Open

Create an agent profile that retains important information gathered during work.

- As important information emerges, the agent periodically uses MCP to create, read, update, and delete profile records (CRUD).
- Clearing the agent's history does not reset the profile.
- The profile can be viewed and edited in the app.
- On connection, the agent receives its profile and instructions for maintaining it first.

Question to explore: whether the profile will require RAG.

---

## R-0003 — Skill catalog in the app

- [ ] Open

Store skills in the app in a catalog available to any agent.

The way to load skills from this catalog should be clearly distinct from the client's own skill-loading commands, so users and agents do not confuse the two mechanisms.

---

## R-0004 — Connect nodes through a central server

- [ ] Open

Create a central server that can connect all nodes instead of direct P2P connections.

---

## R-0005 — Support Microsoft Copilot

- [ ] Open

Add support for Microsoft Copilot as an NCF Agent Interconnect client, so a user can connect a Copilot conversation as an agent and exchange messages with agents in other supported clients.

Investigate the available integration methods, setup flow, and delivery limitations before defining the implementation.

---

## R-0006 — Headless service and TUI administration

- [ ] Open

Allow NCF Agent Interconnect to run without a graphical environment as a service.

Keep the current GUI, headless service, and terminal administration modes in one application. Select the mode through launch parameters:

- GUI mode: run the desktop interface as it works now.
- Service mode: run without a graphical interface.
- TUI mode: administer a running service from a terminal.

The service should remain running while a TUI session is used for administration.

---

## R-0007 — Discover installed AI applications

- [x] Done — released in [v0.18.5](https://github.com/no-colours-fabric/ncf-agent-interconnect/releases/tag/v0.18.5).

Detect supported AI applications installed on the user's computer.

- On the first launch after installing NCF Agent Interconnect, look for all supported applications.
- On later launches, detect newly installed supported applications and offer to configure them.
- Show the setup offer only once for each application.
- Display discovered applications as compact tiles with their official icons or logos.

Coverage: discovery checks known installation locations. Unsupported AppImage and unrecognized layouts remain unknown. Acceptance did not include a positive scan of an installed Windows client or a Linux GUI run.

---

## R-0008 — Distribute client adapters as plugins

- [ ] Open

Make client adapters plugins that can be developed independently of NCF Agent Interconnect and downloaded as packages.

One possible distribution model is a GitHub repository containing plugin packages. An npm registry is another option. The distribution model remains open for discussion.

---

## R-0010 — Listen on all network interfaces by default

- [x] Done — released in [v0.19.0](https://github.com/no-colours-fabric/ncf-agent-interconnect/releases/tag/v0.19.0).

By default, NCF Agent Interconnect listens on all eligible assigned local IPv4 addresses.

- The app updates its listeners automatically as eligible IPv4 addresses or interfaces appear or disappear.
- Network settings let the owner save exclusions for selected interfaces and view the actual enabled connection addresses.
- Exclusions apply to the app's peer listeners. MCP remains on `127.0.0.1`. IPv6 listener support is deferred.

Verification ([8c1cf91](https://github.com/no-colours-fabric/ncf-agent-interconnect/commit/8c1cf91720539dcdd3b80950030a8f47235609cd)) covered the IPv4 listener policy, isolated renderer behavior, closing excluded TLS sockets on loopback, and recovery through an alternate address with the existing peer identity and saved address preserved. Native interface changes, firewall behavior, and two-host LAN operation were not tested.

---

## R-0011 — Show sent and chat delivery times on incoming messages

- [x] Done — released in [v0.19.0](https://github.com/no-colours-fabric/ncf-agent-interconnect/releases/tag/v0.19.0).

Show two timestamps in each incoming NCF Agent Interconnect message:

- **Sent:** the timestamp stored when the sender created the message.
- **Delivered:** when the receiving node prepares the message for its addressed chat adapter or for the current MCP read or history response.

Format both dates and times through seconds using the receiving app's locale and system time zone. Hide the time-zone offset.

```text
**Incoming NCF Agent Interconnect**
From: "<name>"
Sent: <localized date and time through seconds>
Delivered: <localized date and time through seconds>

<text>

Reply-To "<name>": <reply reference>
Use agent_send(connectionId, replyRef="<reply reference>", text) to reply.
```

Verification ([8c1cf91](https://github.com/no-colours-fabric/ncf-agent-interconnect/commit/8c1cf91720539dcdd3b80950030a8f47235609cd)) covered targeted source cases and packaged Incoming message fixtures on Apple Silicon and Windows x64. The timestamps describe message presentation. Receipt and task completion are tracked separately. Live delivery across all external clients, including OpenCode v2, was not verified.

---

## R-0012 — Plan release signing for target platforms

- [ ] Open

Prepare a developer signing and distribution-trust plan for NCF Agent Interconnect on all target operating systems after v0.19.0. This planning work does not block that release.

- macOS: identify Developer ID signing and notarization requirements.
- Windows: identify trusted code-signing and reputation requirements.
- Linux: define how to sign the actual AppImage or another selected distribution format.
- Record required accounts, certificates, release-process changes, and verification evidence for each platform before implementation.

The availability of developer accounts and certificates is not yet known. Planning does not include account registration, payments, or handling private keys.

---

## R-0013 — Approve a connection request on the receiving node

- [x] Done

**Implementation.** Receiver-side approval and the existing pairing-code path were released in [v2.0.0](https://github.com/no-colours-fabric/ncf-agent-interconnect/releases/tag/v2.0.0). The exact request opens a separate receiver window, reports that it was shown, and supports dismissal, retry and per-node suppression. Code pairing clears that suppression. [c71e28c](https://github.com/no-colours-fabric/ncf-agent-interconnect/commit/c71e28c737dad577c0a358f526c242d8c74c03dc) and [035acac](https://github.com/no-colours-fabric/ncf-agent-interconnect/commit/035acac801e091b4d827611e59e04ba26aa418e5).

**Verification.** The owner accepted the receiver-only comparison flow on alpha-10. Isolated loopback and Chromium checks covered dismissal, retries, suppression, fallback and mixed versions. Native OS window focus was outside the Chromium checks.

Provide two ways to complete a connection request: approval on the receiving node or entry of a pairing code.

1. On the requesting node, the existing Connect button opens the existing pairing-code dialog and sends a connection request.
2. The receiving node opens a separate window above other applications. It shows the requesting node's details and a Confirm button.
3. The code dialog shows an indicator when the request notification has been displayed to the receiving user.
4. If the receiving user confirms, the connection completes without entering a code. Alternatively, the receiving user can provide a pairing code, which the requesting user enters in the same dialog.

If the receiving window was closed, clicking Connect again opens it again. The receiving user can select **Don't show again** for that node; subsequent requests from it do not open the window. This setting is cleared if the user later connects that node through an explicitly provided pairing code.

Closing the window without confirmation does not establish a connection.

---

## R-0014 — Quick scenarios for everyday agent workflows

- [ ] Open

Create a dedicated documentation page with short, practical scenarios for NCF Agent Interconnect. For each scenario, show where to start, what to do, and how to verify the result. Link to detailed guides where needed.

- **Getting started:** Create an agent. Create several agents and coordinate them on one task.
- **Moving agents:** Move agents to new chats in the same application. Move an agent to a chat in another supported application. After a move, reconstruct the task context from the agent’s message history.
- **Connection and recovery:** Check whether an agent is connected. Restore an agent’s connection in different supported applications. Disconnect an agent from its chat.
- **History and diagnostics:** View an agent’s message history, clear it, or delete the agent. Explain what each action preserves or removes.
- **Other computers:** Pair a second computer and verify that the connection works.

Keep the list open to additional short scenarios.

---

## R-0016 — Clean up temporary attachment files

- [x] Done

Agents use `attachment_stage` for files they create solely for transfer. NCF Agent Interconnect automatically removes an unchanged staged source after delivery to the receiving agent is confirmed. User-created files, working files, and sources outside managed staging are preserved.

The owner can clean up managed received attachments by age in Settings or for a specific local agent. Message text, IDs, and attachment names remain in history. Removed attachments are marked as unavailable, and history pagination continues to work. See [issue #12](https://github.com/no-colours-fabric/ncf-agent-interconnect/issues/12) and the [v3.3.0 desktop controls guide](https://github.com/no-colours-fabric/ncf-agent-interconnect/blob/v3.3.0/docs/desktop-controls.md).

---

## R-0017 — Support larger attachments and verify transfers efficiently

- [x] Done

**Implementation.** The default outgoing limit is 1 GiB per file and can be changed or disabled. Transfers hash bounded chunks and verify complete size and SHA-256 before reporting recipient acceptance. Older peers retain their supported limits. Released in [v2.0.0](https://github.com/no-colours-fabric/ncf-agent-interconnect/releases/tag/v2.0.0). [18a800e](https://github.com/no-colours-fabric/ncf-agent-interconnect/commit/18a800ebd9281fe836101337fd1df85c594da313) and [4360775](https://github.com/no-colours-fabric/ncf-agent-interconnect/commit/43607758b175b29e5f9bb81ff42c761cdb01324f).

**Verification.** Isolated tests covered a transfer above the former 100 MiB cap, resumed and corrupt transfers, deduplication and older peers. A full 1 GiB transfer and separate native acceptance were not recorded.

Raise the default per-file attachment limit substantially. Add settings to set a custom limit or disable it. Users and agents should be able to send large files without splitting them into smaller parts.

Improve transfer and receipt verification to reduce redundant reads and checks. Preserve end-to-end integrity and report success only after the recipient has verified the complete file.

---

## R-0018 — Rename an agent in place

- [x] Done

**Implementation.** Renaming preserves the stable agent identity, exact chat binding, history, attachments and queue. An occupied name is rejected. Released in [v2.0.0](https://github.com/no-colours-fabric/ncf-agent-interconnect/releases/tag/v2.0.0). [6376f17](https://github.com/no-colours-fabric/ncf-agent-interconnect/commit/6376f17608b16e08d37231822277e4d7d35dea2f) and [6c35fbe](https://github.com/no-colours-fabric/ncf-agent-interconnect/commit/6c35fbe64c918cf73bf859533084a807c6845b69).

**Verification.** Isolated store, routing and MCP regressions covered retained data, new-name delivery and name conflicts. Separate native acceptance was not recorded.

Allow the user to rename an existing agent while keeping the agent’s identity, current chat binding, and full message history, including attachments. New messages addressed to the new name reach the same bound chat. If the new name is already in use, reject the rename and keep the current name.

---

## R-0019 — Request chat compaction through NCF Agent Interconnect

- [ ] Open

- An agent can request Compact for its own bound chat.
- An agent can request Compact for another agent’s exact bound chat and wait for completion before assigning a task.
- NCF Agent Interconnect invokes the client’s native compaction through a supported API, hook, or plugin. It reports whether the request is pending, completed, failed, or unsupported. The agent’s binding and NCF message history are preserved.

---

## R-0020 — Agent teams across computers

- [ ] Open

- The user can assign an agent to a team by naming it in the agent’s chat, for example, “Join the Release team” or “You are part of the Release team.” The agent uses an MCP command to join the named team or move to it.
- When a chat instruction would move the agent from one team to another, the agent asks the user to confirm unless the user has already explicitly confirmed the move. The agent stays in its current team until confirmation.
- A team can include agents on different paired computers. When a team member requests the MCP agent list, it sees only members of its team. MCP can list team names without returning their member lists.
- The app offers a grouped view. The first level shows named teams and **Other agents**. The second level shows the agents in each group. The user can move an agent between teams by dragging it to another team in this view or by changing its team in the existing agent editor alongside the rename control.
- After a successful move, every remaining member of the old team receives “Agent `<name>` left the team.” After a successful join or move, members of the destination team receive “Agent `<name>` joined the team.” Notifications apply to changes made in the app and through MCP.
- Deleting a team opens a dialog with two choices:
  - **Delete team and agents** — delete the team and all its members, including agents on other computers, under the existing agent deletion rules.
  - **Disband team** — delete the team and move its members to **Other agents**, preserving their bindings and message history.
- Existing naming and addressing rules apply. Agents send messages without specifying a team name.

---

## R-0021 — Agent descriptions and cards

- [ ] Open

- Each agent has one short **Description** field alongside its name. It can describe the agent’s role, qualities, responsibilities, specialization, or other defining details.
- The user can edit the description in the app or ask the agent to save specific text. The agent uses MCP to save the user’s wording in its own record.
- `agents_list` includes the description for each agent it returns.
- Any agent can use the MCP card command to retrieve another agent’s card by supplying that agent’s identifier. With no identifier, the command returns the calling agent’s own card. The card includes the agent’s name and description.
- When the user asks an agent to show information about itself, it retrieves its own card and displays it in the chat.

---

## R-0022 — CLI tools for automation notifications

- [ ] Open

- Provide a scriptable CLI that agents can use to set up automations with notifications through NCF Agent Interconnect.
- A script or scheduled job can send a message to a specified agent when a job finishes, fails, or detects an event. The CLI works without keeping the chat that set up the automation open.
- The CLI reports whether the node accepted the notification, rejected it, or could not verify the outcome, in a format scripts can read.

---
