# Known limits and caveats

What the plugin does not guarantee. Each item is a current behaviour; for how a feature works, see its guide: [Configure a swarm](configure-a-swarm.md), [Roles, grants and spawning](roles-grants-and-spawning.md), [Dashboard and Swarm feed](dashboard-and-feed.md), [Model guide](model-guide.md), [Swarm definition](swarm-definition.md), [Git import](git-import.md) and [Shadow mode](shadow-mode.md).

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
- Deferred messages expire after 30 minutes by default, and resume on the next swarm activity or panel refresh after a plugin reload.
- The Feed has no per-member view. Anyone who can call this plugin's RPCs on the host can read the whole Feed of a swarm. No Swarm tool returns it to an agent, but its ledger `feed.jsonl` is a file in the swarm's state directory, so an agent with file access can read it.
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
