# Legacy IPC on macOS Apple Silicon

24 November 2026. The OpenAI stable macOS archive lists 26.1111.21308, 26.1111.71025 and 26.1111.71704, followed immediately by 26.1117.31558. Version 26.1111.71704 was published on 18 November at 22:41 UTC (19 November at 01:41 in Moscow).

The downloaded ZIP matched the feed's 835,851,598-byte length and passed its CRC check. macOS codesign verified the extracted bundle's strict signature. Its identifier was com.openai.codex, its build was 29030, and its signing team matched the installed app (2DC432GLL2). The app ran with isolated application data and a temporary Codex home.

The archived desktop started its legacy IPC listener. Initialization with the NCF Agent Interconnect 0.19.0 read-only client identity returned success and a client ID. The bundle contains both thread-follower-steer-turn and thread-follower-start-turn.

A temporary local provider prepared a scratch chat. The unchanged NCF adapter from v0.19.0 could not confirm that the desktop owned that specific chat before timeout. No message was submitted. Delivery to an active turn and browser operation on this build were not verified in this test. The test desktop was closed.

The owner separately reported successful thread-follower-steer-turn on Windows 26.1111.2228.0. No Windows runtime test was performed here.

[OpenAI macOS update feed](https://persistent.oaistatic.com/codex-app-prod/appcast-26.1117.41037.xml)

## Holding the rollback build for manual package updates

On 25 November the extracted 26.1111.71704 CLI reported `in_app_updates` as a stable feature enabled by default in a temporary profile. Its desktop renderer passes the disabled feature state to the updater and contains the managed-status text for Settings > General. OpenAI documents `[features]` with `in_app_updates = false` in the system requirements file, `/etc/codex/requirements.toml` on macOS. After a full quit and relaunch, verify the managed indicator. This device policy controls the built-in updater. A later approved package can be installed manually while the policy stays in effect. No system policy was installed or desktop restarted in this check. [Manage app updates](https://learn.chatgpt.com/docs/enterprise/manage-app-updates) · [System requirements location](https://learn.chatgpt.com/docs/enterprise/managed-configuration#locations-and-precedence)
