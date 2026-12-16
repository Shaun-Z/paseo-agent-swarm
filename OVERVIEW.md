# Paseo Agent Swarm: overview

A factual description of what the plugin does. Install steps are in the [README](README.md); each topic below has a guide under [`docs/`](docs/).

## Concept

Paseo Agent Swarm organizes user-configured agents in one shared Workspace. A Role defines responsibilities and optional local prompt files. Common prompt files are also optional. A Role with no prompt files runs on the shared swarm instructions and any common prompts; the editor and Apply result warn without blocking. A member has a stable identity, a Role and launch parameters configured manually or copied from a Paseo Agent Profile. Several members can perform the same Role on different providers or models.

The user selects one member as Orchestrator. It discusses direction with the user and wakes configured members through native Paseo messages. Members collaborate directly and proactively send organized key findings or blockers to the Orchestrator. Common prompts, Role prompts and coordination instructions supplement each member's harness instructions.

## Configure and work

Swarms can be configured in the UI or loaded from JSON/YAML files. Create configuration opens a draft with no built-in Roles or members. Users explicitly configure Roles, local prompt paths and members, set launch parameters manually or from optional Profiles, and choose the Orchestrator. UI creation saves YAML on Apply. Opening the draft creates no file or sessions. The plugin does not scan prompt directories. Apply writes the swarm definition and prepares independent idle sessions in the swarm's Workspace. It does not issue model tasks. The plugin preserves each member's provider, model, mode, effort and feature values.

Users start work in the Orchestrator's native conversation and can enter any member's conversation to give instructions. Members share Project files while maintaining separate conversations. The plugin does not summarize or forward ordinary conversation to the Orchestrator.

There is one swarm workflow. Earlier version 1 definitions are ignored and remain on disk. Old planner, editor and configuration conversion flows are not exposed.

## Ways to build a swarm

Every saved swarm names one Orchestrator. Members are added in these ways:

- **Configure them yourself.** Create configuration in the UI, load a JSON/YAML file, start from a template, or import a definition from a Git repository. These members are fixed: they cannot be terminated and the definition can be versioned.
- **Draft with an agent.** In the guided creation flow, choose explicit launch settings for the Swarm steward and review its proposed Roles, prompt text and members before Apply. The Steward stays with the swarm to propose later changes.
- **Let members spawn members.** A member whose Role grants `swarm.spawn` can create and terminate descendants on allowed providers within the count and depth limits, without user approval. The Agent dashboard feed shows each spawn; requests outside the limits are refused with the reason.

Moving members between Swarms, Role permissions and the spawn limits are in [Configure a swarm](docs/configure-a-swarm.md) and [Roles, grants and spawning](docs/roles-grants-and-spawning.md).

## Drafting and the Steward

During creation, **Draft with an agent** starts the Swarm steward with the user's exact launch settings, remembered per host. It first inspects the Workspace read-only (README/docs, structure, build files, languages, tests/CI and agent prompts), then combines the findings with the Task brief, which wins any conflict.

Without a brief it infers the purpose from Workspace content; a brief is required for a root containing only hidden scaffolding or symlinks. It also receives the host catalog and Project model guide and returns Roles, prompt text, members and an Orchestrator. Review shows the rationale naming Workspace facts and brief points that shaped the draft.

It submits drafts through its own tool, receives no member tools and is not a member. Its conversation stays open for refinement; newer revisions load on request. Permission waits and provider failures show a sanitized detail alongside recovery guidance. Unfinished creation (draft fields, step and pending drafter) is saved per target in host-local Project runtime storage and restored after reopening.

Workspace rows display a **Configuring swarm** badge; **Resume** under **Continue** on Agent swarms opens Workspace-level or Project-level drafts. The badge has no press action in the host API. Unreadable draft records are listed as path warnings without hiding valid drafts; their own target stays blocked until the user repairs the record or explicitly cancels the saved creation.

Apply, Cancel creation or a matching definition clears a resumable draft. Agent swarms lists drafts for archived or missing Workspaces with their Project, Workspace ID and last update, and offers **Discard** while the Workspace is inactive. Definition and prompt files still wait for Apply.

Apply keeps the Steward with the swarm, adopting a project-level draft's owned temporary Workspace as the swarm Workspace; Cancel archives the session and temporary Workspace with guarded cleanup.

For a saved swarm, the **Steward** tab shows any pending change first under **Waiting for your review** (a complete new definition and prompt texts, with an outline and diffs) and then the Steward. The user edits the change or keeps talking to the Steward, then approves or discards it (**Stop Steward** and **Discard change** ask first before acting). Approval rejects stale or invalid changes and applies through the normal Apply path, keeping the spawn policy and the limits for turns at the same time. Nothing is written before approval.

## Spawning and Proposals

**Proposals** shows model-guide updates. When it is empty, it explains that model-guide proposals appear when you ask the Orchestrator for one, that spawning needs no approval and shows in the Agent dashboard feed, and that swarm configuration changes go through the **Steward** tab. Historical member-proposal and spawn-proposal records remain on disk but are no longer shown. **Draft with an agent** is available when creating a new swarm; existing swarms are edited manually.

Spawning is allowed by default on every provider, with at most six active generated members and depth two. A Role with `swarm.spawn` creates generated descendants on the allowed providers within the configured count and depth, with no user approval; its prompt encourages spawning for independent parallel work, busy members or a missing specialty. Out-of-policy requests are refused with the reason and recorded in the Agent dashboard feed. An identical retry from the same parent session returns the existing member. Termination archives generated descendants and retains their history. Released member and Role IDs can be reused once no active generated member uses them. Stop All turns spawning off and then archives generated sessions deepest first.

The Project model guide associates each canonical model with explicit provider/model routes. A route can override relative cost tier, speed tier, context window and maximum output with its own evidence. The guide tool defaults to one compact line per entry and can filter by exact model, provider or route. Detail provides full saved entries, notes, sources and the origin of resolved route metrics.

Both views mark routes that are unavailable on the current host. Both modes page by canonical model ID, with whole-host coverage on the first page. Use each cursor with the same filters. Fetch detail for the specific entries a proposal changes. The before and after views show route overrides. Coverage counts mapped and stale canonical models and unmapped host routes, excluding explicitly ignored routes.

Version 3 approvals preserve YAML comments and check the relevant entries for changes. Changes to global guide settings check the whole file. Conflicting legacy rows stay visible in Proposals until explicitly resolved.

The Orchestrator's `swarm_model_guide` tool compares selectable host models with sourced, dated entries in the Project's versionable `.agents/swarm-knowledge/models.yaml`. It counts missing and stale host knowledge, and the Orchestrator reports remaining gaps when research reaches its limit. Its companion `swarm_propose_model_guide` tool proposes updates, including entries for models outside the host catalog. The review shows separate citations or inference for cost, speed, context and maximum output. Version 1 guide metrics read as inferred, and older proposals need resubmission before approval. Review decisions are stored separately from the submitted proposal.

## Configuration and activity

The **Agent dashboard** panel shows activity for that Workspace’s swarm. **Overview** shows **Needs you** (members needing attention), member cards in definition order, a **Messages** section, and **Who talks to whom** (**Open map** opens the constellation map). It uses the same deduplicated swarm ledger and native session history as Feed, so recorded exchanges survive member resets. Choose **1h**, **24h** (the default), **7d**, or **All** in the **Messages** menu or on the map.

Arrows on the map show communication direction, with newer exchanges drawn brighter. Swarm-spawned members with a displayed parent orbit it as small satellites. Their spawn links stay visible across ranges, while their communication links are thinner. Each member can also show up to six tiny provider-native subagent dots and an overflow count.

Running subagents pulse, and finished subagents fade and age out of the selected range. A Workspace without a swarm shows **Create configuration** (or, if any swarm file in the Project has an error, *"A swarm file of this Project cannot be used"* with the file path and **Swarm settings** instead).

The **Swarm feed** combines current and archived sessions of configured members with the structured ledger, with **View** menu switches for **Orchestrator replies**, **All local replies**, and **System events**. It is a read-only user view and does not send history into the Orchestrator's conversation.

The tool records each attempt before sending. The sender sees **Accepted by Paseo** once Paseo takes the message into its queue, with a best-effort hint if the recipient was running (and open messages in Feed show **Accepted by Paseo (may wait for the recipient’s current turn)**). A message waiting for a Swarm provider slot is **Queued**. The persisted `delivered` status records Paseo's acceptance. Recipient timeline events show when messages reach a session. Pending and failed ledger attempts still reserve their message numbers.

When a member stops after a turn error (such as a usage limit, network error, refused content, or sign-in failure), the plugin detects the failure when the turn ends and holds new `team_send_message` deliveries to that member (up to 24 hours after sending, or the message's later deadline) under Paseo or in a kernel version that can hold messages. **Agent dashboard** shows the status and **Try again**, and the plugin notifies the user and senders if waiting messages expire or end at a switch or hand-back. An optional per-Swarm **Automatic “continue”** switch (off by default) sends such a member `"continue"` after some of these errors, which uses quota without asking. Configured members can also define a **backup launch** and switch via **Switch to backup** and **Switch back** in **Agent dashboard**, or automatically when applied conditions are met (which starts a new session with a handoff file and sends `"continue"`, except after an automatic switch for low quota if Paseo held no messages; the plugin never switches back by itself).

Each member receives a theme-calibrated circular avatar and color identity (auto-assigned or explicitly selected per member in **Agent swarm**) shared consistently across **Agent swarm**, **Agent dashboard** and **Swarm feed**. Changing a member's color updates its visual identity without resetting its session.

Details: [Configure a swarm](docs/configure-a-swarm.md), [Dashboard and Swarm feed](docs/dashboard-and-feed.md), [Swarm definition](docs/swarm-definition.md) and [Import from Git](docs/git-import.md).

## Changes and reapply

Reapplying reuses sessions by swarm and member identity and updates them in place: prompt changes are appended as updated instructions and the session reloads when idle, and model, mode, thinking and feature changes apply to the open conversation. Apply compares with the launch each session last confirmed (or its observed settings), not the definition on disk.

The server applies feature options; a provider rejection keeps the member pending and is reported by Apply. Model, mode and thinking change through the conversation composer, stay pending until the session shows them, and are retried when the swarm panel or dashboard next opens. A Steward approval writes its prompt files only after Apply's refusal checks pass.

A provider or Orchestrator change hands off to a new session that reads a transcript of the previous one, which is archived; Apply refuses it while that member runs a turn. Explicit per-member reset archives that member's conversation and creates a fresh one, preserving other sessions. Generated and promoted members still need reset for changed settings. Removing a member and applying archives its session.

Profile edits affect a member after the user reselects that Profile and applies.

After an Orchestrator change, Apply hands off the former and new Orchestrator so their Paseo Orchestrator labels match.

## Requirements

- Paseo 0.19.0 or later with plugins enabled.
- Ready providers with available models. Agent Profiles are optional templates.
- Native Paseo tools available in each selected harness.
- One shared Workspace in the Project checkout.

## Language

English, Korean, Japanese and Simplified Chinese UI text are included. Daemon-side errors are English.

## Data and privacy

The plugin reads Project, Workspace, provider, Profile and agent metadata; local prompt files; and member conversation histories. It writes swarm definitions and a local member directory. Member prompts and task content are processed by the selected model providers under their normal behavior. Model turns consume provider usage. The plugin runs no separate external service.

Kernel observation starts off for every Swarm. An Operator can enrol a Swarm, enable Shadow and apply a baseline through host-local approval. Shadow sends bounded decision metadata to a separately started local kernel. Prompt and message text stay on the native path. The kernel stores comparison evidence outside the Project. Paseo continues to deliver messages and the existing Feed continues to show them during kernel outages.

On Linux with local storage, a Swarm with a `token+passphrase` Operator and a confirmed Shadow report without unexplained differences can be switched to the local kernel through **Swarm kernel**, using terminal approval. Every Swarm stays on Paseo until its own approval, agents cannot switch, and there is no automatic fallback to Paseo if the kernel stops answering. While the kernel is in charge, `team_send_message` routes through the kernel and **Apply**, spawning, **Reset**, and spawn-setting changes are refused until hand-back. Details are in [Switch a Swarm to the kernel](docs/swarm-kernel.md).

## Security and providers

These statements summarise the provider and security limits; the full list is in [Known limits and caveats](docs/limitations.md).

- Optional Role grants govern the plugin's own messaging, model guide, and proposal tools. Roles with `swarm.propose` or `paseo.read` can read the Project model guide. The `paseo.read` scope limits which provider-tool names can be delegated. Native Paseo tools follow host settings, and the scope has no effect on model-guide reads. The Paseo SDK has no atomic idle-only reload operation. Use **Reload agent** in each affected conversation once it is idle. Native tool restrictions are best effort and come with no guarantee. Strict MCP excludes standard Project MCP discovery. User, Project and local Claude settings can add permission allows, and managed policy can take precedence. An unrestricted host shell is outside the approval-store boundary. Native spawning in Off and Shadow uses the saved provider allowlist and the other spawn policy limits. Requests within policy need no human approval.

- Generated OpenCode members use supported v2 per-tool permissions and have shell and the native subagent action disabled. Path scopes and sensitive-path rules are not enforced. Roles with shell or host-scoped fetch grants cannot be spawned on OpenCode. Provider and Project integrations can still expose capabilities beyond this profile.
- Pi can use the host’s files, shell, and extensions. Swarm enforces its own tool grants only. Reloading a Pi session before its first message can fail because its transcript does not yet exist.
- Codex runs shell in a read-only or workspace-write sandbox with network disabled and no approval elevation. Role path scopes, apps, and connectors are outside the profile. Host-scoped fetch grants are refused and native delegation can still be explicitly requested. Reload before its first turn can fail. agy uses Default permission mode and can use host files, shell, and tools. An unanswered permission request can stall unattended work.
- Generated Claude read scopes are advisory. New generated launches add Claude permission denies for built-in reads and edits of `.agents/`, Git metadata, environment files, and common credential paths. Active denies take precedence over allows. Grep and Glob path-specific selectors are ineffective, and built-in search may still expose denied paths or contents. Claude members coordinate through swarm tools while the plugin reads State server-side. Shell access can bypass the file rules. Existing generated members retain their launch options until they are removed and a replacement is spawned.

## Limitations

The complete list is in [Known limits and caveats](docs/limitations.md).
