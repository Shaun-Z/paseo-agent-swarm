# Paseo Agent Swarm

A [Paseo](https://paseo.sh) plugin for swarms with user-configured members, Agent Profiles and local Role prompts. All members work in one Workspace and keep independent conversations. The Orchestrator talks with the user, guides the work and wakes the configured members it needs through Paseo's native communication.

A Role defines responsibilities and optional prompt files. A member assigns that Role to user-selected provider, model and launch settings, optionally copied from a Profile. Multiple members can share a Role or Profile, and users can add new Roles at any time.

Originally forked from `gyuha/paseo-agent-team`; this repository is now maintained independently.

## Requirements

- Paseo 0.19.0 or later, with plugins enabled.
- Configured providers/models on the Host; Paseo Agent Profiles are optional templates.
- Paseo tools available to each selected provider for native agent communication.
- A Workspace using the Project checkout; all members share its files.

## Install

From GitHub (latest `main`, or a release tag with `--ref v<version>`):

```bash
paseo plugin add git:Shaun-Z/paseo-agent-swarm
paseo plugin ls
```

From a local checkout:

```bash
npm install
paseo plugin install "$(pwd)"
paseo plugin ls
```

The plugin ID is `paseo-agent-swarm`. If the earlier `paseo-agent-team` plugin is installed, run `paseo plugin remove paseo-agent-team` first. Existing swarm definitions, member sessions and records keep working.

Paseo bundles the TypeScript sources. Use `paseo plugin reload paseo-agent-swarm` after changes; do not restart the daemon.

## Configure a swarm

1. Optionally create common and Role prompt files under `.agents/paseo-agent-swarm/<teamId>/prompts/` in your Project. Their paths are explicitly configured; no prompt directories are scanned. Apply creates a self-ignored `.agents/paseo-agent-swarm/.gitignore` to keep local prompts and state out of Git without changing root ignore rules for these files.
2. Open the Workspace's **Agent swarm** panel and choose **Create configuration**, or choose **Agent swarms → New swarm** and then **Create configuration**. Follow **Swarm basics → Roles → Members & Orchestrator → Review & Apply**. Back and Next keep the draft, and Next allows incomplete settings. Review lists blocking issues and optional-prompt warnings; Apply is enabled only on a valid Review step. In Members, create a Role by name and assign it immediately, or choose an existing Role. A new member gets the only Role automatically; the first member becomes Orchestrator. Removing the Orchestrator requires an explicit new choice. Configure launch settings manually or copy a Profile.
3. Alternatively, write `.agents/swarm.yaml` or a `.yaml`, `.yml` or `.json` file under `.agents/swarms/`, optionally adapting [`templates/research/team.yaml`](templates/research/team.yaml). The single-swarm names `.agents/swarm.yml` and `.agents/swarm.json` are also supported. Set `workspace` to the intended Paseo Workspace title, then **Reload from file**. A swarm without an active Workspace appears in **Agent swarms**, where **Start new workspace** applies it.
4. Press **Apply**. Both configuration methods use the same editor. UI creation writes a YAML swarm definition; existing files retain their format. Apply creates or reuses independent idle member sessions without sending model tasks. Before Apply, Create configuration only opens a draft and does not write files or create sessions.
5. Open the Orchestrator's conversation and give it a task. It can wake any configured member by sending a native Paseo message. Members can discuss directly with one another and proactively send curated findings or blockers to the Orchestrator.

Prompt paths are relative to the Project root. Common prompts, the member's Role prompts and the generated coordination instructions are injected as supplemental instructions when its session is created. The harness keeps its own base instructions.

All projects use this workflow. Earlier `version: 1` definitions are ignored and remain on disk; there is no legacy editor, automatic conversion or planner flow. New swarm files avoid existing filenames.

### Draft with an agent

In the guided flow's first step, choose **Start blank** or **Draft with an agent**. Drafting uses a multi-line **Task brief** (`goal` in YAML), visible to all members and the drafter, and explicit launch settings. A brief is required only when the Project root has no non-hidden regular file or directory; dotfiles, hidden directories and symlinks do not count. This check lists the top level only. The last drafter settings are remembered on the current host. The **Swarm steward** session reads Project context and submits a draft through its own tool; it receives no swarm messaging, model-guide or spawn tools. It stays open: reply in its conversation to refine the draft, then choose **Load into editor** for a newer revision. Permission requests and provider failures show a sanitized detail alongside recovery guidance, and the conversation is kept. Unfinished creation is saved on this host under the Project’s `.agents/.runtime/paseo-agent-swarm/create-drafts/`, including invalid edits, the current step and a pending drafter. Reopening restores it. Workspace rows show a **Configuring swarm** badge; open the Workspace’s swarm panel, or use **Resume** under **Unfinished configurations** on Agent swarms (including Project-level drafts). The badge is informational because the host badge API has no press action. Unreadable draft records are listed as path warnings without hiding valid drafts; their own target stays blocked until the user repairs the record or explicitly cancels the saved creation. Apply, Cancel creation or an existing matching definition clears a resumable draft. Agent swarms lists drafts for archived or missing Workspaces with their Project, Workspace ID and last update. Use **Discard** to remove an inactive Workspace’s draft. No definition or prompt files are written before Apply. Apply keeps the Steward with the new swarm; a project-level draft's temporary Workspace becomes the swarm's Workspace. Cancel archives the session and its temporary Workspace; a failed cleanup shows a manual cleanup message.

The drafter first inspects the Workspace read-only (README/docs, structure, build files, languages, tests/CI and agent prompts), then combines those facts with the Task brief. The brief wins conflicts; without one, the drafter infers the purpose from the Workspace. Review shows its rationale. The generated Role and common prompt text stays in the editor until Apply. Default paths are `.agents/paseo-agent-swarm/<teamId>/prompts/<roleId>.md` and `_common.md`; untouched defaults follow Team and Role ID edits, and manually edited paths stay as chosen. Clearing prompt text removes its prompt references. Apply checks all targets before creating files, refuses different existing content and lists conflicting paths. Identical content is accepted. It then creates prompt files without overwriting and uses the normal YAML and idle-session workflow. Unavailable launch choices remain editable and block Review until corrected. If catalog discovery fails, a warning lets the user continue to Apply's host checks.

### Swarm steward

The **Steward** tab of a saved swarm holds the Steward: a configuration assistant that watches the swarm from outside. It is not a member and does not message members. Ask it in its conversation to add or remove members, change launch settings or update Role prompts, for example after a membership change that affects who talks to whom. It proposes a complete change; the tab shows a summary, an outline, and diffs of the definition and each prompt file. Edit the change by hand or keep talking to the Steward (it sees your edits), then **Approve and apply** or **Discard**. Nothing is written before approval. A change goes stale if the definition or a changed prompt file is edited meanwhile. Start a Steward from the tab if the swarm was not drafted with one; deleting the swarm archives it.

## Ways to build a swarm

- **Configure members yourself** as described above, from the UI, a JSON/YAML file, a template or a Git import. These members are fixed.
- **Draft with an agent.** Choose it in Swarm basics, enter an optional Task brief (required for blank Projects), and select the drafter’s provider, model, mode, thinking and features. Review and edit the resulting Roles, prompt text and members before Apply.
- **Let members spawn members.** Grant `swarm.spawn` to a Role. Its members can create and terminate descendants within the Swarm's spawn policy in **General**, without asking you; the Agent dashboard feed shows each spawn. Requests outside the limits are refused with the reason.

In **Members**, use **Move to another Swarm** to move spec or generated members within the Project. Review the target definition, Role and prompt copies, narrowed message scopes, source removals and sessions to archive before confirming. A new Swarm also gets its Workspace. Apply in the target Workspace to start fresh sessions. The source sessions remain in history, and an interrupted move can be resumed from **Members**. Newly copied Role prompts are stored in the target Team prompts directory or under `prompts/` in a swarm package. An interrupted legacy move that would recreate Project-root prompts can be cancelled before either definition is saved.

The swarm panel puts descriptive help for promoting generated members and configuring spawn grants behind information icons.

Open a Role’s **Permissions** in guided creation or the saved swarm editor. **Default** omits `grants`: all configured members can use plugin messaging to all recipients, the Orchestrator can read and propose model-guide updates, and spawning is disabled. **Custom** writes an explicit list, including an empty list when every checkbox is cleared. Switching to Custom starts with the Role’s applicable Swarm defaults. If the Orchestrator shares a Role, confirm that its other members will gain the same model-guide permissions. Select or clear permissions individually, by group, or across the Role. Expand a checked grant to scope message recipients, Project-relative file globs, HTTPS hosts or delegated Paseo provider-tool names. An empty scope leaves the grant unrestricted within its existing enforcement. Unknown message recipients and invalid scopes block Apply. Workspace grants set a ceiling on what this Role can delegate to spawned members. Configured members retain their provider settings, and the provider determines how much of the requested native restriction it supports. When spawning is allowed and no configured Role can spawn, **Allow the Orchestrator’s Role to spawn members** adds the grant to the draft. **Apply** saves it. Grant-only changes preserve the configured-member fingerprint. Promoted sessions retain their approval and pending-reset checks. Plugin calls check the saved grants. After a change to Swarm tool access, the editor lists affected conversations. Use Paseo’s **Reload agent** action once each conversation is idle.

The Swarm feed records each new session when a spawned member is restored or re-spawned.

In **General**, turn on **Limit spawns** to save a per-Swarm rolling limit in `spawnPolicy.rate`. Set `windowMinutes` (1–1,440) and `maxSpawns` (0–1,000). Requests over the limit are refused, and the tool reports when another rate slot opens. A maximum of zero refuses every new spawn request. Historical manual approvals and restores are outside the rate count.

Provider-native subagents, such as Claude's Agent tool, stay inside one member's session and are not Swarm members.

## Swarm configuration and activity

**Agent swarm** loads swarm definitions from configuration files into one editor. Without a matching definition the Workspace panel offers Create configuration and the Load/Export controls, without a separate file-loading instructions box. New configurations entered through Create configuration use the guided flow. Existing configurations and loaded definitions use **General**, **Roles** and **Members** sections, expands one Role or member at a time, and shows editable member launch settings. General contains common prompts and the swarm definition path; Roles contains Role prompt files; Members contains optional Profile selection, editable launch settings, saved/current parameters, native conversation links and explicit per-member reset. Apply stays in the editor. Cancel discards draft changes and reloads the saved configuration without writing files or changing sessions. **Open dashboard** opens swarm activity.

The configuration panel uses a compact icon toolbar for Load, Export, reload and discard, with hover/focus labels and accessible names. Apply and Create configuration remain labelled primary actions. Load/Export opens a Paseo modal (a sheet on compact clients), keeping the editor in place. General, Roles and Members use a segmented navigation strip with counts; Role/member cards expand individually. Profile choices and directory entries use compact selection rows. Hover over or focus an information icon to read the field’s help. On touch screens, tap the icon to show or hide it. Warnings and required actions stay visible.

**Agent dashboard** shows activity in the current Workspace's swarm. **Overview** shows a constellation of the Workspace’s configured and generated members alongside up to five recent messages. It uses the same deduplicated swarm ledger and native session history as Feed, so recorded exchanges survive member resets. Choose **1h**, **24h** (the default), **7d**, or **All**. Arrows show communication direction, with newer exchanges drawn brighter. Swarm-spawned members with a displayed parent orbit it as small satellites. Their spawn links stay visible across ranges, while their communication links are thinner. Each member can also show up to six tiny provider-native subagent dots and an overflow count. Running subagents pulse, and finished subagents fade and age out of the selected range. **Open dashboard** and **Swarm settings** switch between panels. A Workspace without a swarm shows a configuration entry.

Each communicating pair has one link. Arrows at both ends show two-way communication.

The Dashboard's **Timeline** merges current and archived sessions of configured members. It defaults to member messages, newest first. **All activity** adds user instructions, local replies, tools and events. Search stays visible; participant, activity and date/time controls expand through **Filters**. Expand a record for full text, tool details and native conversation links. Matching records are displayed 20 at a time. History is observed for the user; it is not forwarded to the Orchestrator.

The **Swarm feed** panel opens in the right Explorer sidebar (and optionally as a Workspace tab) to present swarm conversations as a chronological Discord/Slack-style feed. Interactive member sessions receive a launch-only `team_send_message` tool that requires `toMemberId`, `threadId`, a concise `summary`, and optional `replyTo` (`#N`) references, persisting structured records in `.agents/paseo-agent-swarm/<teamId>/feed.jsonl` while delivering via queued native messages. The feed fuses those structured records with causal timeline reconstruction for historical sessions and native `send_agent_prompt` calls, displaying one- or two-line previews (expandable to Markdown), clickable cite links that scroll to and highlight the referenced message, and grouped peer threads.

The tool appends the message with `status: "pending"` before sending. Its result is `accepted` once Paseo accepts the message for the recipient, or `queued` while the message waits in the Swarm outbox for a provider slot. An accepted message may wait for the recipient’s current turn. If the recipient’s last snapshot was running, the result includes a best-effort busy hint. The feed labels accepted outbox messages **Accepted by Paseo**. The persisted `delivered` status records acceptance and provides no read receipt. Failed attempts still reserve their message numbers. Replies can cite accepted, legacy, and pending numbers.

The sidebar's **Agent swarms** screen keeps the project card layout and lists all configured swarms. **All agents** displays native sessions across projects, including activity filters and compact tree cards. Its counts describe agent trees. Configured members without sessions are shown in their swarm's Dashboard.

Members can edit Provider, model, mode and thinking before or after selecting a Profile. Fields accept typed values and offer choices from the Host catalog; Provider features expose the Host's toggle/select controls. Selecting a Profile replaces the member's launch settings with that template. Later edits affect only that member and never modify the global Profile. Choosing Manual configuration detaches the template while retaining settings. Catalog refreshes do not select defaults or rewrite saved values.

The member editor shows **Current session** settings alongside the saved launch parameters. Model, explicit mode or thinking-selection changes are marked **Differs from saved settings**, separately from pending prompt/config updates. The Overview member details show the current session’s model and effective thinking level, with a quiet saved value when either differs. Agent updates and polling refresh the current values. Unreported values remain unknown. Provider defaults and automatic thinking resolution do not by themselves indicate a manual change. Displaying differences does not change settings: Apply reuses the session and reset uses saved launch parameters.

Tap a member to highlight its neighbours and open details below the graph, including status, model and the latest request. A satellite identifies its spawning member. A parent’s card lists up to 20 native subagents in the selected range, with their latest status and time. **Open chat** opens the native session. **View messages** opens Feed for that member and the selected time range. Select a recent message to open the corresponding direction in Feed. Clear the range chip to see the full exchange. In the embedded graph, tap to select and use two fingers to pan and zoom. Paseo handles one-finger swipes. Use **Expand constellation** to open the graph full-screen with range controls, **Fit**, and member details. One finger drags a member or pans the background, and two fingers pan and zoom. Use **Close constellation**, platform Back, or web Escape to return to the embedded view, fitted around the same layout. The mouse can drag nodes or the background and zoom with the wheel in either view. **Fit** frames all members.

## Proposals

**Proposals** shows model-guide updates for human review. When it is empty, it explains that model-guide proposals appear when you ask the Orchestrator for one, that spawning needs no approval and shows in the Agent dashboard feed, and that swarm configuration changes go through the **Steward** tab. Historical member-proposal and spawn-proposal records remain on disk but are no longer shown. The Orchestrator member-proposal tool and composition selection/approval flow have been removed. **Draft with an agent** is available when creating a new swarm; existing swarms are edited manually.

In **Members**, select active generated members and preview their promotion to the Swarm definition. Keeping the member ID preserves its session and launch settings until reset. Renaming the member archives the session and the next Apply starts a new one. Rename a shared Role to copy its prompt when another generated member still uses it. A parent with live generated children keeps its ID unless those children are promoted together or terminated first. Promotion retains the original approval history and removes the member from spawn limits.

Spawning can create Claude, OpenCode, Pi, Codex, and agy members through Apply. When you add a provider to the spawn allowlist, the editor shows its native limitations before you confirm. Saving updates the allowlist. Each spawn checks idle startup before committing and sends no model prompt; the parent then sends the new member its task. The saved definition stays separate from the additive `generated/` layer in the swarm's State. The generated layer records the spawn request, grants, launch options, and Role prompts. The daemon keeps the authoritative approval outside the checkout and checks the generated files against it before use. A create or startup failure archives that attempt's members and retains a failed record for retry. In **Members**, remove a generated member to archive its session and descendants while retaining their approval history. Released member and Role IDs can be reused once no active generated member uses them.

In **General**, configure the Swarm’s spawn policy. Spawning is allowed by default on every provider, with at most six active generated members and depth two; turn it off or narrow the providers and limits there. A Role with `swarm.spawn` starts a child within its grants immediately, with no user approval, and its prompt encourages spawning when work splits into independent parallel parts, every suitable member is busy, or a specialty is missing. Requests outside the limits or the provider allowlist are refused with the reason. An identical retry from the same parent session returns the existing member. The Orchestrator and authorized ancestors can terminate generated descendants. **Stop all generated members** turns spawning off first, then archives the generated sessions deepest first. The Agent dashboard feed records spawning, refused requests and termination.

Generated Codex members require `daemon.mcp.injectIntoAgents` for granted Swarm tools. Their Paseo MCP allowlist is derived from `team.message`, `swarm.spawn`, and `swarm.propose`. Approval policy stays `never`. Swarm checks permissions on every call. The launch check compares the exact effective tool list with the grants before any turn and records it in the approval receipt. Spawning rejects `paseo.read` for generated Codex members because Paseo's native provider tools cannot enforce Swarm grant revocation on each call.

Apply seeds a missing `.agents/swarm-knowledge/models.yaml` from the shipped, sourced baseline. You can copy the YAML into another Project or extend it through Proposals. The Orchestrator can check whole-host route coverage, and members with `swarm.propose` can submit sourced updates for human review. Apply preserves an existing file and shows a warning if it is invalid or seeding fails.

The Orchestrator can consult `swarm_model_guide` to compare selectable host models with the Project's dated knowledge in `.agents/swarm-knowledge/models.yaml`. Its coverage summary counts mapped and stale canonical models separately from unmapped selectable routes. Compact mode is the default, with one line per entry. Filter by exact `modelIds`, `providers`, or `routes` (objects with `provider` and `model`). The first page reports coverage for the whole host, even when filtered. If the result has a `nextCursor`, pass it as `cursor` and repeat the same filters and mode. Each page stays within 8,000 UTF-8 bytes. An oversized entry is identified so the rest of the results can still be read. Before an upsert, request `{ "modelIds": ["your-model-id"], "detail": true }` for the complete saved entry, including notes and sources. Detail also lists selectable modes, thinking options, and effective route metrics with their origin. Both modes mark authored routes that are unavailable on the current host. An explicit ignore list excludes legacy routes from coverage, and suggested model IDs for unmapped routes are hints. A missing file starts as an empty guide. Research continues until the host coverage is complete or the research budget or limit is reached, with any gaps reported.

The version 3 guide keys entries by vendor model ID and explicitly lists each provider/model route. It records cost tier, speed tier, optional context window and optional maximum output separately as `{ value, basis, sourceIndexes? }`. A cited field points to at least one public HTTPS source using a zero-based index into the entry's sources. The guide derives verified confidence when all present metrics are cited. Derived tiers are inferred even when their underlying prices or measurements are sourced. A route can override cost tier, speed tier, context window and maximum output using the same provenance. Routes inherit the model’s values for fields they omit. The guide derives confidence separately for the model and each route. For speed, route confidence uses an explicit override when present, and inherited speed keeps the canonical entry’s evidence. Cost tier 1 is least expensive and 5 most expensive. Speed tier 1 is slowest and 5 fastest.

Submit knowledge updates through `swarm_propose_model_guide`. **Proposals** shows added, changed, and removed entries with their metric evidence and route overrides in the before and after views. Approving saves version 3 YAML and preserves its comments. Version 1 and 2 guides keep their existing route IDs on read, and scalar v1 metrics become inferred. Conflicting legacy rows are excluded from estimates and retained with their original YAML until a proposal explicitly resolves them. Pending legacy proposals require resubmission. An entry-only proposal can be approved after unrelated edits if every touched entry still matches its baseline and its routes remain available. Changes to global settings use a whole-file baseline. Approving one proposal that replaces the ignored routes makes other pending ignore-list replacements stale. Rejecting adds a review record without editing the Project guide or original submission. [Model Researcher role template](templates/roles/model-researcher.md)

Submit guide updates one at a time. The tool accepts up to 256 KiB of input and a 512 KiB stored diff. An interrupted streamed call can appear canceled before it reaches the tool.

## Change a swarm

Reapplying reuses member sessions by swarm and member identity and updates them in place. Changed prompts are added to the conversation as updated swarm instructions; an idle session reloads immediately and a busy one after its turn. Apply compares with what each session runs, so a launch change made by Load, a hand edit or Git import still reaches the open conversation. Feature options are applied by the server; if the provider rejects them, the member stays pending and Apply names it, and **Reset member session** starts it with the saved settings. Model, mode and thinking change through the open conversation, as if changed there; the member stays pending until its session shows them, and an interrupted change is retried the next time the swarm panel or dashboard opens. Approving a Steward change writes its prompt files only after Apply's checks pass, so a refused approve leaves every file unchanged and the same change can be approved later. Changing a member's provider, or which member is the Orchestrator, hands off: Apply writes the previous conversation to a handoff file under the swarm state directory, archives the old session and starts a new one that reads the file. Apply refuses a handoff while that member is running a turn. **Reset member session** still archives that member's session and creates a fresh one; other members keep their sessions. Removing a member and applying archives its session.

Editing a Paseo Profile does not silently change a member. Reselect the Profile and Apply. The plugin preserves selected modes, effort and feature values without choosing substitute models or permissions.

Swarms follow the host-local runtime `workspaceId` binding while that Workspace is active. Otherwise, they fall back to the definition's `workspace` title; a title cannot claim a swarm bound to another active Workspace. After a sidebar rename, the existing configuration shows a notice; Apply syncs only the saved `workspace` field while preserving the definition path, format, comments and member sessions. Rename alone does not require member resets. If two bound definitions temporarily share a title during a swap, Apply each to sync them. Load or a new Git import can require applying a renamed Workspace first when its old definition title would conflict. Apply errors appear next to Apply; background refreshes do not keep a completed Apply busy. A damaged runtime binding or one copied from another Project shows its path and falls back to the Workspace title so Apply can rebuild it; explicit Reconnect moves a binding to the chosen free Workspace. A Project can contain several swarms, each in its own Workspace. **Start in a new workspace** restores a saved swarm when its Workspace is missing.

**Delete swarm** previews the member sessions, configuration paths, development records and references outside the swarm’s storage. Confirming archives the swarm’s labelled member sessions, removes local member directory files and swarm-owned `prompts/` folders from both layouts, and removes the definition once file cleanup succeeds. **Keep development records** is on by default. Turn it off to remove all storage directories for the swarm, including the working state, feed and member-written files. External references stay in place for manual cleanup. **Also archive Workspace** is off by default and runs after file deletion. Managed worktrees and separate checkouts are skipped. A Workspace archive failure leaves deleted files deleted.

## Swarm definition

One swarm file configures the whole swarm in one Workspace: Task brief (`goal`), common prompt files, Roles, members, launch parameters and Orchestrator. New configurations default to `.agents/swarms/<workspace>.yaml`. The loader accepts `.json`, `.yaml` and `.yml` in `.agents/swarms/`, and `.agents/swarm.json`, `.agents/swarm.yaml` or `.agents/swarm.yml`. Existing files retain their path and format. The plugin also reads legacy `.agents/teams/` and `.agents/team.{json,yaml,yml}` definitions and legacy `paseo-agent-team` storage and runtime paths. When both storage or runtime locations exist for an ID, the swarm location is used. Use exactly one definition per Workspace; duplicate definitions are reported instead of picking a format by priority.

An existing Swarm package can use `.agents/swarms/<name>/swarm.yaml`, `swarm.yml` or `swarm.json`. Place its prompt and record files inside the package and reference them relative to that directory. Apply and Workspace Load preserve the definition path and format. For this spike, copy the package manually for transfer. Export and Git import of or into a package are unavailable. Destroy removes the package definition and the usual state and runtime files according to the confirmation options. Other package files are listed for manual cleanup. Changing a package Swarm ID before Apply leaves its references alone.

You can create the configuration through the editor or write the file directly. For an unbound definition, set `workspace` to the intended Paseo Workspace title and fill the launch snapshots from the Profiles you selected. Open **Agent swarm**, use **Reload from file** if the editor was already open, review, then **Apply**. Reload discards unsaved form edits and does not create sessions. A definition with no active Workspace is listed under **Agent swarms**, where **Start new workspace** applies it. Saving a file alone does not create or restart sessions. Existing sessions are reused; changed prompts or launch settings require an explicit member reset.

For example:

```yaml
version: 2
id: research-team
workspace: Research # Initial Workspace title; Apply syncs later sidebar renames.
goal: |
  Investigate and validate a method.
commonPromptFiles:
  - .agents/paseo-agent-swarm/research-team/prompts/research-team-common.md
orchestratorMemberId: anchor-main
roles:
  - id: anchor
    name: Anchor
    promptFiles:
      - .agents/paseo-agent-swarm/research-team/prompts/anchor.md
  - id: programmer
    name: Programmer
    promptFiles:
      - .agents/paseo-agent-swarm/research-team/prompts/programmer.md
members:
  - id: anchor-main
    roleId: anchor
    launchSnapshot:
      provider: YOUR_PROVIDER
      model: YOUR_MODEL
  - id: programmer-main
    roleId: programmer
    launchSnapshot:
      provider: YOUR_PROVIDER
      model: YOUR_MODEL
```

An optional three-Role example is available in [`templates/research/team.yaml`](templates/research/team.yaml). It is not automatically loaded. The provider and model placeholders must be filled from user-selected Profiles; preserve `modeId`, `thinkingOptionId` and `featureValues` when set. Files store launch snapshots rather than Profile names, so sharing a swarm does not depend on another host's Profile IDs. Swarm definitions are intended for git. Host-local Profile bindings and agent IDs remain JSON in `.agents/.runtime/paseo-agent-swarm/`, and are ignored by the create-only `.agents/.runtime/.gitignore` written on Apply. Its rule covers the legacy runtime directory as well.

YAML supports comments and multiline text. Editor saves retain unchanged nodes and their comments where possible; edits involving aliases may rebuild the document to preserve launch settings. JSON and YAML use the same version 2 schema. Syntax errors, duplicate YAML keys and conflicting swarm ownership are reported with the filename. Version 1 definitions remain ignored.

### Load and export

The Workspace's **Agent swarm** panel offers **Load** and **Export**, including Load before a swarm has been configured. Project-level New swarm also offers **Load** to populate the editor draft before Apply creates a new Workspace. Both browse directories on the **current agent host**: when the Workspace is on raspi5, the browser lists raspi5 files. It does not open the client computer's system file chooser. The same React Native UI works on desktop, Web and mobile.

**Load** opens a modal host directory browser at the Project root. Open folders, jump to **Project**, **Home** or the parent, filter the current directory, or enter an absolute, Project-relative or `~/` directory path and press **Go**. The browser shows directories and JSON/YAML/YML files, including hidden directories and readable symlinks. Select a configuration file, then confirm **Load and replace configuration** (or **Load into draft** during Project-level creation). Browsing and selection alone do not write configuration or change sessions. The source file path may also be entered manually.

Load retains the target Workspace title and an existing Swarm ID so current sessions remain associated with their swarm. A Workspace with no swarm keeps the imported Swarm ID, provided it does not belong to another Workspace. The existing definition path and format are preserved; a new definition defaults to YAML. Common and Role prompt paths remain relative to the target Project root. Invalid files and conflicting Swarm IDs leave the configuration untouched. Profile bindings are retained only for unchanged member launch snapshots; imported settings do not guess a matching host Profile. Load does not create, archive, reset or message sessions. Apply synchronizes the configured member set; changed prompts and launch parameters still need explicit member reset.

**Export** browses the same agent host. Select a directory and enter an **Export filename**, or select an existing configuration file to reuse its name. The full destination is shown in **Export file path** and remains manually editable. Confirm Export to write the saved swarm definition there. Unsaved editor changes and the separate host runtime directory are excluded. Export before the first save is disabled. `.json` selects JSON; `.yaml` and `.yml` select YAML. Same-format exports retain source text and comments; conversions serialize the validated settings. Export creates parent directories as needed, requires **Overwrite existing export file** for existing destinations, and refuses the current Project's active swarm definition/runtime locations.

The host directory browser reads one directory at a time and returns at most 300 entries. It can navigate outside the Project when the agent host's filesystem permissions allow it. Prompt selection has a separate Project-only boundary.

Load/Export keeps a bounded dialog relative to the client window, with the directory list scrolling inside the available space. Folder contents, loading, empty and error states do not resize the dialog. Prompt dropdowns likewise keep a fixed list height while navigating.

### Prompt file selection

Common and Role prompt files are optional. Missing Role `promptFiles` defaults to `[]`; saving writes the explicit array. A Role without prompt files runs on the shared swarm coordination instructions (plus any common prompts). The editor and Apply result warn without blocking.

Common prompts and each Role's prompt paths include a **Choose prompt files** dropdown. It browses one requested directory at a time on the Project's Paseo host, supports multiple selections, filtering the current folder, parent navigation and refresh, and includes hidden folders. Selection updates only the editor draft. Direct path entry remains available. Lists contain at most 300 entries per directory and omit symlinks; Prompt content is read only when the existing validation/injection flow needs it. Browsing does not infer Roles or recursively scan `prompt/` or `prompts/`.

## Import and compare a Git repository

The **Import from Git** icon is available before and after configuring a swarm, including the project-level creation editor. Enter an HTTPS or SSH Git URL and a branch, tag or commit (default `HEAD`). Git must be installed and authenticated on the current agent host. Fetch resolves one commit without checking out files or running repository scripts, hooks, filters or submodules. Select a JSON/YAML version 2 swarm definition, such as root `swarm.yaml` or `.agents/swarm.yaml`; conventional paths are listed, and other tracked configuration paths can be entered explicitly. Referenced prompt paths are relative to the repository root. For example, [Multi-Agent Scientific Research Framework](https://github.com/Shaun-Z/Multi-Agent-Scientific-Research-Framework) provides `team.yaml` and its Role/common prompts.

**Compare configuration** reads the saved local definition and referenced prompt contents. For a new swarm, creation items are selected for review. For an existing swarm, all updates start unselected. Select Role names or prompt paths, member names or Role assignments, individual launch fields (provider, model, mode, thinking, features), common prompt paths, Task brief (`goal`), Orchestrator, and prompt contents independently. Expand each item to see its full local and repository values. Local-only Roles and members can be removed explicitly; unselected entries and local-only prompt files are retained. Dependent Role/member selections must form a valid swarm, and every final prompt reference must exist locally or be selected for import.

**Import selected** saves only selected prompt files and the merged swarm definition, then reloads the editor draft. Existing Swarm ID, Workspace title, definition path and format are retained. New swarms save YAML. Unchanged member launch snapshots keep source Profile bindings; importing different launch parameters removes that member's binding without selecting another Profile. No sessions are started, archived or reset. Review launch settings and use Apply and explicit member reset afterward.

Imported prompts go into the resolved prompt directory, which defaults to `.agents/paseo-agent-swarm/<teamId>/prompts/`. A leading repository `prompts/` prefix is removed; other source subdirectories are retained and conflicting destinations are rejected. Common and Role references are rewritten before comparison. For example, `prompts/anchor.md` becomes `.agents/paseo-agent-swarm/research-team/prompts/anchor.md`. The store's self-ignored `.gitignore` excludes its contents without modifying root ignore rules. Existing custom files and unselected references elsewhere are retained.

## Swarm storage environment

All configured members receive absolute paths on the current agent host:

| Environment variable | Default directory |
| --- | --- |
| `PASEO_TEAM_STATE_DIR` | `<Project>/.agents/paseo-agent-swarm/<teamId>/` |
| `PASEO_TEAM_PROMPTS_DIR` | `$PASEO_TEAM_STATE_DIR/prompts/` |

The canonical working record is `$PASEO_TEAM_STATE_DIR/PROJECT_STATE.md`. A Git template may contain `templates/PROJECT_STATE.md`; the import preview offers it only when the working copy is absent. Import never overwrites existing progress, even if the file is created after preview. Prompt bodies and their environment-variable references are copied unchanged. The plugin neither scans `docs/` for records nor rewrites `docs/` strings. Agents use the working copy and do not modify the source template.

For a single-file definition, when editing a Swarm ID before the first Apply, the editor rewrites swarm-owned prompt and record paths to the new ID under the swarm storage root. This includes imported definitions that have no runtime file or active labelled sessions. Apply verifies the prompts, copies available files without replacing existing files, and updates an imported definition in place. The original storage directory stays in place for manual cleanup. Validation rejects references into another swarm's storage directory.

On Apply or an interactive reopen, the plugin creates any missing storage directories and state file. Initialization uses the Project's own `templates/PROJECT_STATE.md` when present, otherwise a minimal empty state. It never reads existing progress into system prompts or fingerprints. A session-open hook restores the two variables on create, resume and refresh for labelled, configured members, preserves unrelated environment variables, and skips history reads and unrelated agents. Existing running conversations adopt new prompt instructions through the normal explicit reset workflow; no model tasks or automatic resets are sent.

Comparisons use the fetched commit even if the remote branch moves. If local configuration or compared prompt contents change before import, compare again. Previews expire after 20 minutes or plugin reload, with at most ten fetched sources retained. The import rejects symlink destinations, traversal/reserved prompt paths, case-colliding source paths, source files over 512 KiB, more than 100 prompts, and source bundles over 4 MiB. Only referenced prompts, the swarm definition and the optional `templates/PROJECT_STATE.md` initializer are imported; other repository documents and experiments are left out. Evolving local working state is neither compared to templates nor subject to the source-file size limit.

## Observe a Swarm in shadow mode

On a Linux Paseo host, open the **Shadow mode** Workspace panel. Configure the absolute path to a protocol 0.2 `swarm-kernel` executable with scoped comparison windows and stage queries, outside the host's Project checkouts. Confirm the path using the panel's host-local approval command. Each privileged action has its own approval.

On that host, use `<daemon home>/swarm-kernel` for every `swarm-kernel --home` command. Use `principal create --kind operator --token-file <file>` for the Operator, then `principal create --kind observer --operator <operator ID> --token-file <file>` for its Observer. Stage the files as `operator.staged` and `observer.staged` in `<daemon home>/plugin-data/paseo-agent-swarm/kernel-control/credentials/`. Use **Start kernel** and **Activate or rotate credentials** in the panel. For rotation, run `principal rotate --id <principal ID> --token-file <staging file>` and activate the staged credential. The CLI requires a new staging filename.

Enrol the saved Swarm, enable Shadow, then choose **Apply saved Swarm as baseline**. Use **Open diagnostics** to view comparison windows, paired coverage and gaps. A diagnostics approval lasts up to 15 minutes.

Choose **Stage details** on a report row to inspect the native and kernel decisions, filter by classification or comparison code, or open all recorded stages for one attempt. After Reconnect or Restore changes the Workspace, use **Apply saved Swarm as baseline** from the new Workspace to open a comparison window for that placement.

## Language

The UI follows Paseo's app language. English, Korean, Japanese and Simplified Chinese are included. Daemon-side errors are English.

## Limitations

- Shadow is opt-in per Swarm. The plugin and Paseo still authorize and deliver messages, even if the separately running kernel is stopped, slow or incompatible. A handoff means Paseo accepted the prompt into its queue. Comparisons cover instrumented plugin decisions. Native `send_agent_prompt` bypasses capture, so its total volume can remain unknown. After a Workspace move, Feed and status comparisons remain incomplete in the previous window until the Operator applies a new baseline. Stage details show decision metadata and comparison codes.
- The Shadow panel uses an explicit host-local approval for every privileged action. The Operator and Observer tokens belong in owner-only files outside the checkout. An unsandboxed member running as the same OS user can impersonate the Operator, tamper with comparisons or replace a writable kernel binary. Shadow evidence defaults to 30 days of retention, configurable in the kernel home. Shadow provisioning currently requires Linux and procfs. Other hosts continue to use native delivery.

- Sessions applied by earlier versions have no recorded launch. Apply compares them with the model, mode and thinking the session reports and treats an unreported value as unchanged. It never removes a feature option it has no record of setting; reset the member if such an option must go.
- Older versions may have added a runtime rule to the Project’s root `.gitignore`. After Apply creates `.agents/.runtime/.gitignore`, you can remove the older rule manually. Existing Git-tracked runtime files stay tracked.

- Older promotions can leave a `roles/` directory at the Project root. Existing `promptFiles` references still work. To relocate those prompts, move the files manually and update their `promptFiles` paths in the swarm definition.

- Unfinished creation drafts stay on the current host (up to 2 MiB per target); they do not sync across hosts. Workspace badges are informational. Use the swarm panel or **Resume** on Agent swarms to continue. Drafts for archived or missing Workspaces are kept until explicitly discarded.

- External file writes can race prompt creation: an interrupted Apply may leave newly created prompt files while the definition and sessions stay unchanged; retrying the same draft reuses identical content.

- Existing host-local hint dismissals still apply to their swarm. The spawn-role guidance reappears when the set of Roles with `swarm.spawn` changes. The spawn warning stays visible while spawning is allowed and no Role has that grant.
- The spawn-rate usage display uses the saved window. Editing the draft does not change the window the server enforces until Save.

- Paseo's daemon-wide `daemon.appendSystemPrompt` applies to every agent, including Swarm members. The plugin cannot suppress it. Put instructions shared by one Swarm in `commonPromptFiles` in the swarm definition. Reserve `daemon.appendSystemPrompt` for instructions intended for every agent on the daemon.
- In General, set optional per-provider concurrency limits for Swarm messages. A busy recipient keeps its Paseo queue. Deferred messages expire after 30 minutes by default, and resume on the next swarm activity or panel refresh after a plugin reload. Native sends, human turns and provider subagents bypass the cap.
- Paseo can resume an archived session, including after a reset during a turn. Apply keeps the runtime-bound spec session and rearchives eligible duplicates from the same Swarm and Workspace.
- Optional Role `grants` restrict the plugin's own swarm messaging, model guide and proposal tools. An omitted policy keeps the existing defaults, and an empty list denies those operations. The plugin rechecks the saved Role on every call. Roles with `swarm.propose` or `paseo.read` can use `swarm_model_guide`. The `paseo.read` scope limits which provider-tool names can be delegated. Native Paseo tools follow host settings, and the scope has no effect on model-guide reads. The Paseo SDK has no atomic idle-only reload operation. Use **Reload agent** in each affected conversation once it is idle.
- Native spawns within policy run without human approval in Off and Shadow. Out-of-policy requests are refused. Claude native tool restrictions are best effort and come with no guarantee. The plugin requests strict MCP, connector opt-out, a grant-derived native tool list, and denial of native subagents. Strict MCP excludes standard Project MCP discovery. Claude still loads user, Project and local settings, which can add permission allows, and managed policy can take precedence. An unrestricted host shell is outside the daemon approval-store boundary.
- Generated OpenCode members require a verifiable v2 runtime (2.0.10 or later). OpenCode applies its supported per-tool permissions. Path scopes and sensitive-path rules are not enforced. Shell and native subagent launches are disabled for generated OpenCode members. Roles with shell or host-scoped fetch grants cannot be approved for OpenCode. Project extensions and other configured integrations can expose additional capabilities.
- Pi 1.x (1.8.0 or later) can use the host’s files, shell, and extensions. Swarm enforces its own tool grants only. Paseo attaches swarm messaging on create without reloading Pi. An explicit reload can fail before Pi has written a transcript.
- Codex 0.x (0.173.0 or later) runs shell inside a read-only sandbox or a workspace-write sandbox when the Role grants file writes. The profile disables sandbox network access and approval elevation. Path scopes are not enforced, apps and connectors can remain available, and explicit native delegation may still be possible. Host-scoped fetch grants are refused. Explicit reload before the first Codex turn can fail because there is no saved transcript. Spawning verifies the native thread’s actual sandbox, network, and approval policy through a Paseo launch wrap. A mismatch triggers archival of the failed sessions, with incomplete cleanup reported. The host receipt records the observed policy.
- agy 1.x (1.5.1 or later) can use host files, shell, and tools. Generated agy uses its Default mode, which asks according to the harness’s permission settings. This mode can pause until someone answers a permission prompt, so unattended work can stall. Swarm enforces its own tool grants.
- Read scopes for generated Claude members are advisory. At launch, the plugin adds Claude Read and Edit deny rules for Project State and configuration under `.agents/`, Git metadata, environment files, and common credential paths. Claude enforces active denies before allows. Generated members use swarm tools for coordination, and the plugin reads their saved prompts and State server-side. The deny list covers built-in file tools. Grep and Glob have no working path-specific selectors. Claude applies Read denies to built-in search on a best-effort basis, so search can still expose matching paths or contents. Shell access can bypass both read scopes and path denies. Existing generated members keep their original launch options and get the new deny list after removal and approval of a replacement. [Claude permission rules](https://code.claude.com/docs/en/permissions)

- Model guide costs and speeds are relative estimates. Entries become stale after 90 days by default. The plugin does not fetch sources or refresh knowledge automatically. The Orchestrator reads coverage with the guide tool. A separate research member with the proposal grant can submit findings directly for human review.
- Model guide approval records provenance and human review within the plugin. Members with file-write or shell access can edit `.agents/swarm-knowledge/models.yaml` directly in the shared checkout. Restricting that access for spawned members requires a qualified launch profile under ADR T3/T4.

- Native tool permissions are provider-specific. Swarm checks its own tools, including spawning, termination and messaging, against the current Role grants and generated membership.

- **Also archive Workspace** is off by default. It applies only to the swarm’s binding-resolved Workspace candidates (title fallback only when unbound) that use the Project root checkout. Paseo also archives any other active agents in those Workspaces. A failed member archive prevents file deletion. Workspace archiving runs after file deletion, and a Workspace archive failure leaves the files deleted. Managed worktrees and separate checkouts are skipped.

- Managed prompts and state are local and ignored under `.agents/paseo-agent-swarm/`; swarm definitions remain separately versionable. Existing files are not automatically moved or untracked. YAML prompt paths remain Project-relative; environment variables are supplied to members for working-file access. Apply/reset is still required to update session instructions.
- Git import requires host Git access and a version 2 swarm definition with explicit prompt paths. It does not infer Roles from prompt directories, merge arbitrary repository files, or synchronize future repository updates automatically. Preview compares saved files and importing replaces the editor draft. At the ten-source limit, a fetch evicts the oldest idle source. If all ten are in use, wait for a comparison or import to finish before fetching again.
- Launch settings are stored per member. Manually switching providers clears feature overrides from the previous provider. If feature loading fails with overrides present, the editor lets you clear them from the draft. Apply checks provider/model availability and validates feature overrides with the host. Existing sessions require explicit reset to adopt saved changes.
- Secondary actions use icons with hover/focus hints and accessibility labels. Compact clients present Load/Export in a Paseo sheet; modal size and gestures follow the host client.
- Load/Export browses the selected agent host and shows at most 300 entries per directory; filesystem permissions determine which locations are readable or writable. Prompt selection is restricted to that host's Project and also shows at most 300 entries per folder. There is no client-device upload/download or system file dialog.
- External JSON/YAML edits are not automatically applied to sessions. Reload discards unsaved editor changes. Generated and promoted members still need an explicit reset for changed prompts or launch parameters. YAML comments are preserved where possible; alias-dependent rewrites can reformat them.
- A provider handoff carries the previous conversation as a text transcript (the most recent 400 timeline entries, at most 96 KiB), not native provider history. Prompt updates are appended instructions; earlier instructions remain in the conversation.
- New or provider-changed agy members (`antigravity-cli`) default to skipping permission prompts and sharing Paseo tools so they can run unattended; the editor warns when a member lacks them.
- Roles, members and prompt paths are explicitly configured through the UI or a swarm definition file. The plugin does not scan prompt directories or preselect member Profiles or the Orchestrator.
- Reporting rules are prompt instructions. Interactive configured member sessions receive the schema-validated `team_send_message` tool via `agent.open.before` alongside Paseo's native `send_agent_prompt`. Plugins cannot hide native tools, so the Swarm feed combines structured `feed.jsonl` entries with causal timeline reconstruction for native or historical messages (which may fall back to time-window inference when multiple unrelated tasks run concurrently without `replyTo`/`threadId`). Members organize and send their own reports; the plugin does not summarize or relay ordinary conversation. Agent behavior and user steering depend on the provider.
- Structured summaries use one line. Members can cite only structured messages they sent or received. The Swarm ledger supplies the feed's message numbers and explicit citations. Timeline-only envelopes retain their display text, and historical deliveries without a matching delivery ID can appear separately from the ledger entry.
- Uncapped structured sends check existing runtime member bindings and can use unique live session labels during binding recovery, with an Apply reminder.
- Tool injection must be supported by each harness. For agy, use the separate `antigravity-cli` adapter with **Share Paseo tools with Antigravity** enabled. The built-in Antigravity adapter cannot inject those tools. Pi depends on its installed integration.
- Native communication has been verified with an Antigravity CLI coordinator and two Codex members using saved Profiles. Other combinations, active user interruption and daemon restart recovery still need live validation.
- Automatic approval review can reject peer-requested tool calls without a recognized user-authorized task scope. The plugin preserves the selected Profile and does not grant that authorization automatically.
- All members share one checkout. Coordinate overlapping edits. Role prompts do not enforce filesystem isolation.
- Timeline ordering uses Paseo timestamps; restored history may have reconstructed times. Equal timestamps do not establish order across sessions. Communication links show recorded messages between displayed members and exclude callbacks. Removed members' native sessions remain in Paseo archives.
- If archived session history is unavailable, Overview and Feed show a single summary with the affected members. Those sessions are checked again when the dashboard is reopened.
- If delivery succeeds and the ledger confirmation cannot be written, the tool reports both outcomes. The recipient's timeline can still supply the message to the feed.
- The panel backfills configured members' histories on opening. Very long histories may take time to load. Navigation opens a conversation, since the plugin API does not expose jumping to an individual message.
- Current-session parameters reflect Paseo's reported snapshot. A harness may report a change after it takes effect; unreported values remain unknown. Session changes are not automatically saved as future launch defaults.
- The generic **All agents** view reads one page of workspace and agent lists. Swarm management follows pagination. Historical sub-agent discovery in All agents reads the latest 200 items of each unarchived agent, and historical status may lag activity.
- Native conversation links require client navigation support. Paseo controls sidebar ordering.

## Development

```bash
npm install
npm run typecheck
npm test
PASEO_STRESS=1 npx vitest run tests/task-046-stress.test.ts   # opt-in stress tests; mocked providers, no prompts
```

### Development instance

Keep the production plugin on a released Git tag. Test the working copy on a second daemon home with its own loopback port and throwaway Projects. Never install, reload or remove the working copy on the production daemon home (`~/.paseo`).

One-time setup:

```bash
dev_home="$HOME/.paseo-dev"
paseo daemon config set daemon.listen 127.0.0.1:6768 --home "$dev_home"
paseo daemon config set daemon.relay.enabled false --home "$dev_home"
paseo daemon config set features.dictation.enabled false --home "$dev_home"
paseo daemon config set features.voiceMode.enabled false --home "$dev_home"
paseo daemon config set pluginsEnabled true --home "$dev_home"
paseo daemon config set daemon.mcp.injectIntoAgents true --home "$dev_home"
paseo --home "$dev_home" daemon start
paseo --home "$dev_home" plugin install "$(pwd)"
paseo --home "$dev_home" plugin ls
```

For restricted Claude tool trials, set `ENABLE_CLAUDEAI_MCP_SERVERS=false` in the dev Claude provider's environment. Merge `"ENABLE_CLAUDEAI_MCP_SERVERS": "false"` into its `env` under `agents.providers`, preserving the other provider settings. This disables cloud connectors that Claude Code fetches from the signed-in account. Check the agent's tool inventory before sending a trial prompt. [Claude Code connector settings](https://code.claude.com/docs/en/mcp#disable-claude-ai-connectors)

After each change:

```bash
npm run typecheck
paseo --home "$dev_home" plugin reload paseo-agent-swarm
paseo --home "$dev_home" plugin logs paseo-agent-swarm
```

To stop the dev daemon, run `paseo --home "$dev_home" daemon stop`. The dev home finds the built-in providers from the host's tooling, but it has its own Agent Profiles, custom provider plugins and settings. Pass `--home "$dev_home"` to every command that changes something.

`client/` runs in the Paseo app, `server/` runs in the daemon plugin process, and `shared/` contains pure contracts, identity and prompt logic. `server/team-directory.ts` manages supported swarm definitions and `server/research-team.ts` manages member sessions. The original planner helpers remain unregistered and are outside the current product workflow.

The opt-in test `PASEO_RESEARCH_E2E=1 npx vitest run tests/research-live.e2e.test.ts` starts real models using Profiles named `Anchor`, `Programmer` and `Mathematician`. `PASEO_RESEARCH_PROFILES` can map those Roles to Profile IDs or names. It tests communication and a single-member reset in a temporary Project, retains sessions for user review and writes `smoke-report.json`. `PASEO_RESEARCH_ARCHIVE=1` explicitly archives the fixture afterwards. A bounded arithmetic probe denied by automatic review may be retried with `PASEO_RESEARCH_PEER_APPROVAL=1` only after the user explicitly authorizes that probe. See [the design and verification notes](docs/research-team-design.md).
