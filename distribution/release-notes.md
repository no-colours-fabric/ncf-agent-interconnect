# NCF Agent Interconnect 3.2.0-alpha-1-20261216T124335

Local macOS test build.

- Reply-To stays the same for each agent name on a node. After a name transfer, replies go to the new chat. The same name on a different node has a separate address.
- Replies using a new address no longer point to an individual message. Previously displayed message references still work.

- On macOS, background chat delivery picks up an updated ChatGPT CLI automatically once running turns finish.
- The active chat delivery status updates when a saved chat loads or changes its connection.
- Windows background delivery supports the installed ChatGPT package when its CLI runs directly from the package. ChatGPT Classic can stay open when the Work application is closed.
- ChatGPT hook inspection recognizes Windows drive paths returned with a verbatim prefix. Local diagnostics distinguish a missing invocation, an unmatched hook and a changed request.
