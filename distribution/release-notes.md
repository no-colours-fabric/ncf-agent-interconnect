# NCF Agent Interconnect 3.1.2-alpha-2-20261216T121939

Local macOS test build for ChatGPT Desktop.

- On macOS, background chat delivery picks up an updated ChatGPT CLI automatically once running turns finish.
- The active chat delivery status updates when a saved chat loads or changes its connection.
- Windows background delivery supports the installed ChatGPT package when its CLI runs directly from the package. ChatGPT Classic can stay open when the Work application is closed.
- ChatGPT hook inspection recognizes Windows drive paths returned with a verbatim prefix. Local diagnostics distinguish a missing invocation, an unmatched hook and a changed request.
