# Known limits and caveats

What the plugin does not guarantee. Each item is a current behaviour; for how a feature works, see its guide: [Configure a swarm](configure-a-swarm.md), [Roles, grants and spawning](roles-grants-and-spawning.md), [Dashboard and Swarm feed](dashboard-and-feed.md), [Model guide](model-guide.md), [Swarm definition](swarm-definition.md), [Git import](git-import.md), [Shadow mode](shadow-mode.md) and [Swarm kernel](swarm-kernel.md).

## Limitations

### Security and isolation

- All members share one checkout. Coordinate overlapping edits.
- Role prompts do not enforce filesystem isolation.
- Native tool permissions are provider-specific. Swarm checks its own tools, including spawning, termination and recipient-scoped messaging, against the current Role grants and generated membership.
- Role `grants` restrict only the plugin's own swarm messaging, model guide and proposal tools. Native Paseo tools follow host settings.
- Paseo's daemon-wide `daemon.appendSystemPrompt` applies to every agent, including Swarm members. The plugin cannot suppress it. Put instructions shared by one Swarm in `commonPromptFiles` in the swarm definition. Reserve `daemon.appendSystemPrompt` for instructions intended for every agent on the daemon.
- Automatic approval review can reject peer-requested tool calls without a recognized user-authorized task scope. The plugin preserves the selected Profile and does not grant that authorization automatically.
- Model guide approval records provenance and human review within the plugin. Members with file-write or shell access can edit `.agents/swarm-knowledge/models.yaml` directly in the shared checkout. Restricting that access for spawned members requires a qualified launch profile under ADR T3/T4.

### Roles, grants and spawning

- The `paseo.read` scope limits which provider-tool names can be delegated. It has no effect on model-guide reads.
- The Paseo SDK has no atomic idle-only reload operation. After a change to Swarm tool access, use **Reload agent** in each affected conversation once it is idle.
- Native spawns within policy run without human approval in Off and Shadow. Out-of-policy requests are refused.
- Spawning uses the Swarm provider allowlist and also needs the parent Role's `swarm.spawn` grant.
- Paseo can resume an archived session, including after a reset during a turn. Apply keeps the runtime-bound spec session and rearchives eligible duplicates from the same Swarm and Workspace.

### Providers (generated members)

#### Claude

- Claude native tool restrictions are best effort and come with no guarantee. The plugin requests strict MCP, connector opt-out, a grant-derived native tool list, and denial of native subagents.
- Strict MCP excludes standard Project MCP discovery. Claude still loads user, Project and local settings, which can add permission allows, and managed policy can take precedence.
- An unrestricted host shell is outside the daemon approval-store boundary.
- Read scopes for generated Claude members are advisory. At launch, the plugin adds Claude Read and Edit deny rules for Project State and configuration under `.agents/`, Git metadata, environment files, and common credential paths. Claude enforces active denies before allows. [Claude permission rules](https://code.claude.com/docs/en/permissions)
- The deny list covers built-in file tools. Grep and Glob have no working path-specific selectors. Claude applies Read denies to built-in search on a best-effort basis, so search can still expose matching paths or contents.
- Shell access can bypass both read scopes and path denies.
- Generated members use swarm tools for coordination, and the plugin reads their saved prompts and State server-side.
- Existing generated members keep their original launch options and get the new deny list once they are removed and a replacement is spawned.

#### OpenCode

- Generated OpenCode members require a verifiable v2 runtime (2.0.10 or later).
- OpenCode applies its supported per-tool permissions. Path scopes and sensitive-path rules are not enforced.
- Shell and native subagent launches are disabled for generated OpenCode members. Roles with shell or host-scoped fetch grants cannot be spawned on OpenCode.
- Project extensions and other configured integrations can expose additional capabilities.

#### Pi

- Pi 1.x (1.8.0 or later) can use the host’s files, shell, and extensions. Swarm enforces its own tool grants only.
- Paseo attaches swarm messaging on create without reloading Pi. An explicit reload can fail before Pi has written a transcript.
- Pi offers MCP tools only inside its `codemode` scripts.
- Paseo does not report running background commands for Pi, so a post-switch reload runs as soon as the session is idle and can end them.

#### Codex

- Codex 0.x (0.173.0 or later) runs shell inside a read-only sandbox or a workspace-write sandbox when the Role grants file writes. The profile disables sandbox network access and approval elevation.
- Path scopes are not enforced, apps and connectors can remain available, and explicit native delegation may still be possible. Host-scoped fetch grants are refused.
- Explicit reload before the first Codex turn can fail because there is no saved transcript.
- Spawning verifies the native thread’s actual sandbox, network, and approval policy through a Paseo launch wrap. A mismatch triggers archival of the failed sessions, with incomplete cleanup reported. The host receipt records the observed policy.

#### agy

- agy 1.x (1.5.1 or later) can use host files, shell, and tools. Swarm enforces its own tool grants.
- Generated agy uses its Default mode, which asks according to the harness’s permission settings. This mode can pause until someone answers a permission prompt, so unattended work can stall.
- New or provider-changed agy members (`antigravity-cli`) default to skipping permission prompts and sharing Paseo tools so they can run unattended; the editor warns when a member lacks them.
- Tool injection must be supported by each harness. For agy, use the separate `antigravity-cli` adapter with **Share Paseo tools with Antigravity** enabled. The built-in Antigravity adapter cannot inject those tools. Pi depends on its installed integration.

#### All providers

- Not every provider combination, active user interruption or daemon restart recovery has been validated live.

### Messaging and Feed

- Reporting rules are prompt instructions. Agent behavior and user steering depend on the provider. Members organize and send their own reports; the plugin does not summarize or relay ordinary conversation.
- Plugins cannot hide Paseo's native `send_agent_prompt`. Interactive configured member sessions receive the schema-validated `team_send_message` tool via `agent.open.before` alongside it.
- The Swarm feed combines structured `feed.jsonl` entries with causal timeline reconstruction for native or historical messages. It may fall back to time-window inference when multiple unrelated tasks run concurrently without `replyTo`/`threadId`.
- Native sends, human turns and provider subagents bypass the provider concurrency cap.
- Under Paseo, deferred messages expire after 30 minutes by default and resume on the next swarm activity or panel refresh after a plugin reload. Under the kernel, messages of a switched Swarm wait after a daemon restart until an app connects, a session works, or another plugin call arrives (after which a timer repeats the attempt); they are not lost, though they can expire.
- The Feed has no per-member view. Anyone who can call this plugin's RPCs on the host can read the whole Feed of a swarm. No Swarm tool returns it to an agent, but `feed.jsonl` (and `feed-kernel.jsonl` after a kernel hand-back) are files in the swarm's state directory, so an agent with file access can read and edit them.
- The Feed of a swarm has no size limit. Each refresh reads and returns all of its messages, so it becomes slower in a long-running swarm.
- A power loss can remove the last messages from `feed.jsonl` without a trace. Later messages then get the same numbers again, so a `#N` in an agent's conversation can name another message. A damaged line is skipped in the Feed.
- Timeline-only envelopes retain their display text, and historical deliveries without a matching delivery ID can appear separately from the ledger entry.
- Structured sends verify the live sender. Uncapped structured sends check existing runtime member bindings and can use unique live session labels during binding recovery, with an Apply reminder.
- If delivery succeeds and the ledger confirmation cannot be written, the tool reports both outcomes. The recipient's timeline can still supply the message to the feed.
- Timeline ordering uses Paseo timestamps; restored history may have reconstructed times. Equal timestamps do not establish order across sessions.
- Communication links show recorded messages between displayed members and exclude callbacks. Removed members' native sessions remain in Paseo archives.
- If archived session history is unavailable, Overview and Feed show a single summary with the affected members. Those sessions are checked again when the dashboard is reopened.
- The panel backfills configured members' histories on opening. Very long histories may take time to load.
- Navigation opens a conversation, since the plugin API does not expose jumping to an individual message. Native conversation links require client navigation support, and Paseo controls sidebar ordering.
- Current-session parameters reflect Paseo's reported snapshot. A harness may report a change after it takes effect; unreported values remain unknown. Session changes are not automatically saved as future launch defaults.
- The generic **All agents** view reads one page of workspace and agent lists. Swarm management follows pagination. Historical sub-agent discovery in All agents reads the latest 200 items of each unarchived agent, and historical status may lag activity.

### Member outages

- Member outage detection and message holding were tested with simulated failures only.
- The plugin holds only messages sent with `team_send_message`. Native `send_agent_prompt` and user input still reach a member that cannot work.
- Do not use the automatic resume (`autoResume`) of the `usage-monitor` plugin beside this feature, whether **Automatic “continue”** is on or off. With the switch on, both would continue the same session.
- **Automatic “continue”** is off by default, continues work without asking (using quota, also at night), and is stored per Workspace on the agent host (a missing or damaged file means off).
- Pi gets no automatic `"continue"` because the plugin does not know Pi's error texts, so every Pi failure counts as `unknown`.
- When Pi's provider program has ended, **Try again** is refused until the session is reloaded in Paseo.
- `"continue"` can be lost but is never repeated. If the plugin stops during the call, it may not arrive or may arrive late. If Paseo's answer is lost, the Feed says that it was not confirmed.
- A session archived at the same moment could be opened again.
- If the plugin cannot prove from the session's timeline that the failed turn was the last one, it sends nothing.
- If Paseo does not answer the call, **Stop All**, a switch, and a hand-back can wait up to 150 seconds for Paseo's answer.
- Under Paseo, each failed try uses up one message (including a message handed over just before the failure became known); the plugin does not send it again. A message already being handed over when the outage began is not held and ends as uncertain at its normal deadline.
- Under Paseo, a waiting message expires 24 hours after it was sent, or at its normal deadline if that is later.
- Detection needs Paseo's lifecycle hooks. A turn that never ends is not detected, and a failed turn without a turn ID counts again each time it is reported.
- An unrecognised error text is shown as `unknown error` (`unknown`), and the next message is tried at once.
- Without a choice in the **Provider errors** plugin setting, the plugin recognises errors by the provider's ID only. A provider entry added under its own name (such as `claude-work` extending `claude`) is not recognised as Claude: every failure, including a usage limit or a sign-out, counts as `unknown error` (`unknown`), the next message is tried at once (waiting only after repeated failures), no reset time is shown, there is no automatic `"continue"`, and failure backup conditions never switch (**Try again** still works). Selecting a base provider in **Provider errors** applies to error texts only; quota, limits, and launches stay with the provider's own ID, and a wrong choice can name a wrong reason.
- For Pi, the plugin recognises only the refused-key error of DeepSeek (`401: {"message":"Authentication Fails`), which counts as a missing sign-in. Pi passes on the error text of the service behind it, so every other Pi error counts as `unknown`.
- If the file that records which members cannot work is damaged, the member counts as able to work and the dashboard names the file.
- Outage notices are in English only (Dashboard and Feed are in all four languages). Times depend on the host clock.

### Backup launches

- On Paseo daemon 0.21.0 with real Codex, Pi, and Paseo usage data, live checks cover **Switch to backup** by button, **Switch back**, refusing the old session after a switch, automatic switching on `runtimeLostAfter` and low Codex weekly quota (once per window, including with another account's reading out of date), keeping a member on its backup across a plugin reload and a second **Apply**, and unapplied conditions doing nothing.
- Not checked live (automated tests and simulated errors only): `usageLimitOver` and `signedOutAfter`, Claude, OpenCode, and agy as primary launches, native clients (such as the phone app), and accounts refreshed by hand beyond the editor text.
- Saved `backup.when` conditions act only after **Apply** or Steward approval (including after an update from a version without automatic switches).
- A member can reach its usage limit before a low quota reading is seen: quota is read after a turn, at most once every 2 minutes per host, and Paseo keeps its own copy for some minutes (failure conditions then apply). After a plugin start, the quota condition waits for the next turn that ends.
- Quota is read only after a turn, from a reading that can be about 15 minutes old for Claude (since Paseo 0.21) and about 5 minutes old for the other providers. A provider that goes on with paid credits when a window is empty can therefore spend some before the switch. Codex does this without an error, also when the 5-hour window is full again but the weekly one is empty. A threshold well above 0 lowers that risk.
- The plugin judges each account by itself (an old reading of another account does not matter). For an account that Paseo does not read again by itself (such as Antigravity; see [Which readings count](dashboard-and-feed.md#switch-to-a-backup-launch)), the condition works for at most 15 minutes after each refresh in Paseo.
- A reading of the member's own account that Paseo reports as old, or with a window whose reset has passed, never switches. A last good reading that Paseo shows as new after a failed re-read can still count until its window resets.
- If the quota could not be read at **Switch back**, the first reading after it counts as the state at the return. A window that became empty in between does not switch the member again.
- A provider without readable quota on this host never switches for quota; two windows with the same ID count as no reading.
- One usage reading decides a quota switch. A backup account that becomes low while the new session is created is used anyway; if the backup then stops too, messages wait and the dashboard shows it.
- Two Swarms on one host do not coordinate their backup switches.
- At a switch, the backup's provider receives a handoff file with the end of the conversation (up to 400 entries and 96 KB, text and tool names only) that only the primary's provider had seen.
- Native `send_agent_prompt` is not controlled, and neither is an old session that a user opens in Paseo.
- An older plugin version's **Apply** drops the record that a member is on its backup and gives that member a new session of its primary launch, so members it spawned lose their parent (as after a Reset). `v0.5.17` ignores the `backup` field and its **Apply** removes it from the definition file, so you have to set it again (from reading `v0.5.17`, not run).
- If the runtime file lists a member twice, every Swarm tool refuses that member until **Apply** repairs the file.

### Storage, files and Git

- Sessions applied by earlier versions have no recorded launch. Apply compares them with the model, mode and thinking the session reports and treats an unreported value as unchanged. It never removes a feature option it has no record of setting; reset the member if such an option must go.
- Generated and promoted members still need an explicit reset for changed prompts or launch parameters.
- A provider handoff carries the previous conversation as a text transcript (the most recent 400 timeline entries, at most 96 KiB), not native provider history. Prompt updates are appended instructions; earlier instructions remain in the conversation.
- External JSON/YAML edits are not automatically applied to sessions. Reload discards unsaved editor changes. YAML comments are preserved where possible; alias-dependent rewrites can reformat them.
- External file writes can race prompt creation: an interrupted Apply may leave newly created prompt files while the definition and sessions stay unchanged; retrying the same draft reuses identical content.
- Managed prompts and state are local and ignored under `.agents/paseo-agent-swarm/`; swarm definitions remain separately versionable. Existing files are not automatically moved or untracked. YAML prompt paths remain Project-relative; environment variables are supplied to members for working-file access. Apply/reset is still required to update session instructions.
- Git import requires host Git access and a version 2 swarm definition with explicit prompt paths. It does not infer Roles from prompt directories, merge arbitrary repository files, or synchronize future repository updates automatically. Preview compares saved files and importing replaces the editor draft.
- Load/Export browses the selected agent host; filesystem permissions determine which locations are readable or writable. There is no client-device upload/download or system file dialog.
- Unfinished creation drafts stay on the current host (up to 2 MiB per target); they do not sync across hosts. Drafts for archived or missing Workspaces are kept until explicitly discarded.
- **Also archive Workspace** applies only to the swarm’s binding-resolved Workspace candidates (title fallback only when unbound) that use the Project root checkout. Paseo also archives any other active agents in those Workspaces. Managed worktrees and separate checkouts are skipped.
- A failed member archive prevents file deletion. Workspace archiving runs after file deletion, and a Workspace archive failure leaves the files deleted.
- Compact clients present Load/Export in a Paseo sheet; modal size and gestures follow the host client.

### Model guide

- Model guide costs and speeds are relative estimates. Entries become stale after 90 days by default. The plugin does not fetch sources or refresh knowledge automatically.
- The Orchestrator reads coverage with the guide tool. A separate research member with the proposal grant can submit findings directly for human review.
- Guide proposal inputs are limited to 256 KiB, and stored diffs to 512 KiB.

### Shadow mode

- Shadow is opt-in per Swarm. The plugin and Paseo still authorize and deliver messages, even if the separately running kernel is stopped, slow or incompatible. A handoff means Paseo accepted the prompt into its queue.
- Comparisons cover instrumented plugin decisions. Native `send_agent_prompt` bypasses capture, so its total volume can remain unknown. Shadow reports show which plugin operations were compared and which observations are missing, late or expired. Native sends and model consumption are outside that comparison.
- Shadow cannot compare spawns for a Swarm whose spawn limits exceed 256 generated members or a depth of 16, even with a new baseline. The plugin does not lower the limits.
- After a Workspace move, Feed and status comparisons remain incomplete in the previous window until the Operator applies a new baseline. Stage details show decision metadata and comparison codes.
- The Shadow panel uses an explicit host-local approval for every privileged action. The Operator and Observer tokens belong in owner-only files outside the checkout.
- An unsandboxed member running as the same OS user can impersonate the Operator, tamper with comparisons or replace a writable kernel binary.
- Shadow evidence defaults to 30 days of retention, configurable in the kernel home.
- Shadow provisioning currently requires Linux and procfs. Other hosts continue to use native delivery.
- Shadow mode reports a member on its backup launch as incomplete and names the cause.
- For Shadow, the SHA-256 of the kernel binary is optional. Without it, a replaced binary is started without a question, and a newer kernel version changes the ledger for good at its first start (so an older kernel refuses it). Switching to the kernel always requires the SHA-256.

### Swarm kernel

- Switching to the kernel is supported only on Linux with the plugin's records on a local disk (`unsupported_platform` on other hosts). macOS and Windows are not verified.
- Multi-device swarms are not supported; the kernel uses local IPC only.
- If the kernel does not answer while in charge, there is no fallback to Paseo; messages wait.
- If the Operator has no passphrase set, the panel's pre-switch check does not report it: the Swarm closes, the terminal approval fails, and the Swarm returns to Paseo only after **Cancel the switch** or the five-minute timeout.
- While a switch waits for terminal approval (up to five minutes), the Swarm closes and delivers no messages. During a hand-back's approval, the kernel continues delivering.
- Waiting messages that are not delivered before a switch or hand-back finishes are listed in the result and never sent again.
- While the kernel is in charge, **Apply**, spawning, **Reset**, and changes to the spawn settings are refused; hand the Swarm back first.
- Native `send_agent_prompt` still bypasses the kernel and is not recorded in its ledger.
- A Swarm cannot switch if it has more than 256 live generated members, a spawn chain deeper than 16, or more than 512 configured members, or if its spawn settings exceed 256 generated members or depth 16.
- A switch to the kernel is refused while a member is on its backup launch or a backup move is open.
- Each bound session reloads once after a switch. If Paseo reports background commands for a session, the reload waits for them unless you choose to end them; for providers that do not report background commands (such as Pi), the session reloads as soon as it is idle and can end them.
- The plugin can neither refuse nor cancel a change of model, mode, or thinking in the composer. A client suspended mid-push can still write an earlier approved value, and the user can change these settings by hand at any time. Neither touches the kernel's messages or permissions.
- The kernel keeps all audit records for now, so the ledger only grows (the panel shows its size on this host; a deletion rule comes later).
- **Remove** and **Stop All** end members in the kernel while Paseo archives their sessions later, so some may still run when the answer appears. Until hand-back, the Feed shows no entry for ended members; at hand-back, one entry per ended member is written with the hand-back time and without cause or person (if writing one fails, it stays missing).
- **Stop All** during an uncommitted switch cancels the switch and stops through Paseo, turning spawning off; a new switch is refused while a saved **Stop All** is unfinished. **Stop All** between the commit and end of a hand-back is saved, runs after **Finish hand-back**, and turns spawning off (excluding members approved after the click). **Remove** is refused in both phases.
- After a hand-back, `feed-kernel.jsonl` beside `feed.jsonl` is a display copy and not proof, because agents with file access can edit it. A message not yet copied before a second switch gets that later session, and if a member had two sessions in one kernel period, the copy names only the last.
- A hand-back can turn automatic spawning off in the saved definition and reformat YAML aliases. A session not reopened after a hand-back keeps the kernel's wording in its instructions, while its messages work normally.
- Holding messages for members that stopped after an error requires a kernel version that can hold messages; with an older kernel, nothing about outages is shown and messages are delivered as before.
- Under the kernel, a member that cannot work does not hold up messages to other members of its provider.
- A turn that fails while the plugin is off is not noticed, and the Feed has no entry for a failure that happened before the plugin first read the kernel's state on a connection.
- A session without a reported turn end is left out for at most 30 seconds; if the plugin restarts while its file cannot be written, those 30 seconds start again.
- Under the kernel, the expiry line for a sender goes to the member, so a replaced session gets it too; if a member was removed and its ID is reused, the new member gets that line.
- The plugin checks for expired messages after a start, then every minute while messages are queued, otherwise every 10 minutes, so a notice can arrive late. If the plugin stops between sending a notice and recording it, the user can get that notice twice.
- Both the switch and hand-back confirmations list at most 50 waiting outage messages and count the rest.
- If a member stops after the pre-switch check, its messages wait until the switch's time limit (at most 60 seconds) and then end. After a plugin restart in the middle of a switch, the plugin no longer knows which messages were given up, so they wait until the time limit.
- On hand-back, if Paseo limits notices at that moment, the user's notice for ended messages is not repeated. Offline hand-back cannot ask the kernel and shows no list of waiting outage messages.
- Under the kernel, `"continue"` still goes directly to Paseo (it is not a Swarm message), and nothing is sent while the kernel cannot be reached or if the kernel version cannot hold messages.
- Under the kernel, the answer to a sender shows a time up to 5 minutes later than the one in the dashboard.
- Under the kernel, if the turn after `"continue"` runs longer than 30 minutes, the kernel can hand over one held message (Paseo queues it behind the running turn); if the end of that turn is never reported, the next test waits up to 30 minutes.
