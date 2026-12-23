# Disposable Responses model for a desktop delivery trial

Requires Node.js 22 or later and the installed vendor CLI. The fixture creates a fresh temporary Codex profile. It serves synthetic model responses over authenticated loopback HTTP. It does not install an adapter, configure an existing profile, provide a ChatGPT account, or launch a desktop window.

## Check the fixture

Run `node smoke.mjs "<absolute path to vendor CLI>"`. On Windows use the already verified, runnable vendor CLI for the installed package. The script starts a local model, starts one real App Server over stdio, submits a test message, observes a reasoning event, releases the model, and verifies the final assistant text and completed turn ID. It removes its disposable profile on completion. A pass verifies the model fixture alone.

## Use with an isolated App Server

1. Run `node model.mjs` and keep its stdin open. Its first JSON line supplies a new `profile`, `workspace`, `keyFile`, and `expectedFile`.
2. Start the test App Server in that workspace. Set its child-process `CODEX_HOME` to the new profile and `FIXTURE_KEY` to the exact UTF-8 contents of `keyFile`. The generated configuration selects the local Responses provider. Keep these variables scoped to the test child. Use the existing platform-specific test harness to connect the test clients. The fixture has no desktop login credentials.
3. A user message containing exactly `NCF-QA-HOLD-A` makes the first matching model request stream reasoning until you enter `release A` in the fixture console. Use a different label for every independent hold. A normal request returns `NCF-QA-OK`.
4. To check what the model received, write the exact formatted _synthetic_ NCF message to `expectedFile` in UTF-8 before submitting it. Include the envelope and line breaks, with no extra BOM or terminal newline. The fixture reports `exactUserText: true` only if an individual user text in that request equals the whole file. Its logs omit prompts and key values. Compare the actual native item and client ID separately.
5. End the isolated clients, enter `quit`, then remove this run's temporary directory. A manual run retains its directory for inspection.

## Delivery evidence

- **Busy recipient.** Record the exact chat and turn IDs when a reasoning delta arrives. Offer one NCF message through the candidate adapter while the response is held. Record admission under the original turn, with the expected client ID and complete ordinary user text. Release the model to allow the pending request to finish. Check for a subsequent model request containing that text, one native copy, one NCF receipt and no matching queued item. Record separately whether admission occurred before or after release.
- **Sleeping recipient.** Persist a synthetic chat, unload it, verify its ID and `notLoaded` state. Keep an independent control turn held. Submit one distinct NCF message to the sleeping chat. Verify that the target starts processing, the fixture receives the expected full text, one ordinary user item appears once, and the control turn stays active. Repeat a previously saved pending dispatch with a reconstructed adapter to exercise recovery.
- **Desktop observation.** State who created the target chat. A successful desktop connection or list request does not identify which chat is displayed. For a GUI result, identify a chat created or selected in the isolated GUI through a matching test marker and ID. Observe another selected tab throughout delivery, and inspect the recipient afterwards. Record manual opening, steering, connection requests and inbox reads separately. If the GUI asks for sign-in in the empty profile, report the protocol result and mark GUI delivery untested. Use only ordinary desktop sign-in when separately authorized. The fixture does not authenticate the desktop.
