# Windows packaged OpenCode v2 verification timing

## Objective

Determine whether the Windows 3.1.0 packaged verifier timed out because delivery failed or because its simulated OpenCode v2 scenario needed more time. The package was built once from `acd4ebf1f5791b67a22027062c6f149332746a83`. All local runs used the same Windows x64 EXE and ASAR.

## Findings

- The unchanged verifier stopped at its shared 5,000 ms state transition deadline. Its error did not identify the wait or the cause.
- A separate diagnostic run resolved the ready wait immediately. At 5,014 ms the processed wait rejected while the second authorization was in progress, before any native prompt. Twelve Windows ACL checks across two authorization passes took 6,008 ms in total. With the original rejection intact and no resend, the fixture recorded one native prompt at 6,071 ms and the exact committed projection and receipt at 6,081 ms. This establishes the cause of the diagnostic run's timeout.
- One full verifier run passed on the unchanged EXE after a test-only correction. The correction names the wait phases and gives Windows 15,000 ms for the processed transition. The ready deadline, other platforms' deadlines, assertions, authorization checks, and single send were preserved. The verifier-only commit is `d69c13af8d5317a237c9e5857381102f654a9bc8`.

## Scope

This Windows verifier uses a synthetic OpenCode v2 host and did not run the installed desktop UI. The separate hosted run passed its packaged verifier and reached the UI smoke after installation and an installed ASAR comparison. The job reached its 25-minute limit before the UI smoke returned or an installer was exported. The causes of the hosted UI wait and the first local stock verifier timeout remain unconfirmed. [Hosted Windows run](https://github.com/no-colours-fabric/ncf-agent-interconnect/actions/runs/48950334148)

The real OpenCode v2 CLI delivery acceptance is recorded in [the bind and failed-turn report](opencode-v2-bind-and-failed-turn-2026-12-12.md).
