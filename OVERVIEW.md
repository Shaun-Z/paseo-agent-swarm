## Concept

Paseo Agent Swarm organizes user-configured agents in one shared Workspace. A Role defines responsibilities and local prompt files. A member has a stable identity, a Role and launch parameters configured manually or copied from a Paseo Agent Profile. Several members can perform the same Role on different providers or models.

The user selects one member as Orchestrator. It discusses direction with the user and wakes configured members through native Paseo messages. Members collaborate directly and proactively send organized key findings or blockers to the Orchestrator. Common prompts, Role prompts and coordination instructions supplement each member's harness instructions.

## Configure and work

Teams can be configured in the UI or loaded from JSON/YAML files. Create configuration opens a draft with no built-in Roles or members. Users explicitly configure Roles, local prompt paths and members, set launch parameters manually or from optional Profiles, and choose the Orchestrator. UI creation saves YAML on Apply. Opening the draft creates no file or sessions. The plugin does not scan prompt directories. Apply writes the team definition and prepares independent idle sessions in the team's Workspace. It does not issue model tasks. The plugin preserves each member's provider, model, mode, effort and feature values.

Users start work in the Orchestrator's native conversation and can enter any member's conversation to give instructions. Members share Project files while maintaining separate conversations. The plugin does not summarize or forward ordinary conversation to the Orchestrator.

There is one team workflow. Earlier version 1 definitions are ignored and remain on disk. Old planner, editor and configuration conversion flows are not exposed.

## Orchestrator proposals

Interactive sessions for the configured Orchestrator receive `swarm_propose_members` from the first launch. Version 2 member proposals include canonical Role grants and two to four compositions. The server validates launch settings against the current catalog and computes relative costs from the Project's model guide. In **Proposals**, users compare compositions, fine-tune launch settings using host catalog choices, and approve the latest saved selection to create Claude members. Earlier member proposals remain readable and require resubmission before selection.

The Project model guide associates each canonical model with explicit provider/model routes. A route can override relative cost tier, context window and maximum output with its own evidence. Guide results show the effective value and its origin. The before and after views show route overrides. Coverage counts mapped and stale canonical models and unmapped host routes, excluding explicitly ignored routes. Version 3 approvals preserve YAML comments and check the relevant entries for changes. Changes to global guide settings check the whole file. Conflicting legacy rows stay visible in Proposals until explicitly resolved.

Approval adds Roles and members in the team's generated layer, with prompts and provenance separate from the saved definition. An authoritative receipt lives in the daemon home. Approval checks that each idle Claude process starts without sending a prompt. On a creation or startup failure, sessions created by that approval are archived and the failed record is kept for retry. Removing a generated member archives its session and preserves its provenance.

The Orchestrator's `swarm_model_guide` tool compares selectable host models with sourced, dated entries in the Project's versionable `.agents/swarm-knowledge/models.yaml`. It counts missing and stale host knowledge, and the Orchestrator reports remaining gaps when research reaches its limit. Its companion `swarm_propose_model_guide` tool proposes updates, including entries for models outside the host catalog. The review shows separate citations or inference for cost, speed and context. Approval saves version 2 YAML only while the submission baseline still matches. Version 1 guide metrics read as inferred, and older proposals need resubmission before approval. Review decisions are stored separately from the submitted proposal.

## Configuration and activity

The **Agent team** panel uses one configuration editor with General, Roles and Members sections. It opens configured teams directly; without a definition the Workspace panel offers Create configuration and Load/Export without a separate file-loading instructions box. There is no separate summary page or Edit team entry. One Role or member expands at a time. Member settings include per-member color style selection, Profile selection, saved/current parameters, native conversation links and explicit per-member reset. Apply stays in the editor; Cancel discards draft changes and restores saved configuration without changing sessions. Open dashboard opens team activity.

Configuration actions use a compact icon toolbar with hover/focus hints and accessible names. Apply and Create configuration remain labelled primary actions. Load/Export uses a Paseo modal, presented as a sheet on compact clients. Section navigation shows Role/member counts; directory and Profile selection use compact rows. Additional explanations expand through Details.

The Load/Export dialog keeps a bounded size relative to the client window while folder contents and loading states scroll inside its directory viewport. Prompt dropdowns also keep a fixed list height, so navigating folders does not resize the picker.

The **Agent dashboard** panel shows activity for that Workspace's team. Overview contains member status, a directed relationship graph and up to five recent messages. Wide panels place the graph and messages side by side. Members with the same Role remain separate nodes. Nodes open native conversations; message counts open the corresponding exchange. Configured members without a session remain visible. Workspaces without a configured team show a configuration entry.

Opposite message directions have separate paths and count badges. Filled arrowheads remain outside cards. Count badges include direction arrows, avoid cards and each other, and render above lines. Selecting a badge opens that direction in Timeline. Pairs without observed communication use a single structural link.

Timeline combines current and archived sessions of configured members. It defaults to member messages, newest first; All activity adds user instructions, local replies, tools and events. Search stays visible while participant, activity and time filters expand on demand. Expanded records expose full text, tool details and native conversation links. Matching records are displayed 20 at a time. Timeline is a read-only user view and does not send history into the Orchestrator's conversation.

The two panels link to each other in the same Workspace. An additional **Team feed** panel is available in the right Explorer sidebar and Workspace tabs. It presents a top-to-bottom chat feed combining structured messages sent through the plugin-injected `team_send_message` tool with causal reconstruction across member timelines (including archived sessions, user directives and Orchestrator replies). Messages default to concise one- or two-line summaries with clickable cite references (`↩`) that jump to the cited message and highlight it, plus collapsible peer discussion threads and a Threads index. Wide containers place the active thread beside the channel.

The tool records each send attempt before delivery and appends its outcome afterward. The feed shows confirmed ledger messages and can reconstruct delivered messages from the recipient's timeline. Pending and failed ledger attempts still reserve their message numbers.

Each member receives a theme-calibrated circular avatar and color identity (auto-assigned or explicitly selected per member in **Agent team**) shared consistently across **Agent team**, **Agent dashboard** and **Team feed**. Changing a member's color updates its visual identity without resetting its session.

The sidebar's **Agent teams** screen retains compact project cards and team actions. **All agents** shows native session trees across projects with activity filters, density controls and closed-session controls.

Provider, model, mode and thinking remain editable before and after choosing a Profile. Host catalog choices and feature toggle/select controls supplement manual entry. Selecting a Profile copies its settings; later member edits do not modify the Profile. Switching to Manual configuration retains settings and removes the source binding. Discovery never applies defaults to the draft.

The member editor compares saved launch parameters with Current session settings. Model, explicit mode and thinking-selection changes receive a separate difference indicator. Dashboard cards display the current model and effective thinking level, refreshed through agent updates and polling. Unreported values remain unknown; default/automatic effort resolution alone is not marked as a manual change. Displaying differences does not overwrite settings: Apply retains the session and reset uses saved launch parameters.

The relationship graph scales down uniformly to its measured available width. Cards, paths, arrowheads and count badges keep their relative positions and interaction targets. Its container reserves the scaled height, recalculates on resize or graph changes, and stays separate from Recent messages. Graphs that fit are not enlarged.

## Team definitions and changes

Import from Git is available when creating or updating a team. The current agent host fetches an HTTPS/SSH repository at a branch, tag or commit, without checkout or repository execution. Users select a version 2 JSON/YAML team definition and compare its explicit Role, member and prompt references with saved local files. Common settings, individual member launch fields and prompt text are selectable independently. New team items start selected for review; existing team updates start unselected. Local-only Roles and members are removed only when selected, while local-only prompt files remain on disk.

Import saves selected prompts and a validated merged definition, retaining existing Team ID, Workspace title, file path and format. It reloads the editor draft without changing sessions. Changed launch snapshots lose only their source Profile binding. Dependent references and missing prompts are checked before writing. A comparison stays pinned to its fetched commit and rejects local edits made after preview. New comparisons and imports can use a source for up to 20 minutes. Operations already in progress keep their source until they finish. A fetch evicts the oldest idle source at the ten-source limit and fails if all ten are in use. Reload clears all sources. Host Git and repository authentication are required. Only referenced text files are imported: no README, research state, experiment files or automatic prompt discovery. Imports reject symlinks, reserved/traversing prompt paths and case collisions, with limits of 512 KiB per file, 100 prompts and 4 MiB total.

New team storage lives under `.agents/paseo-agent-swarm/<teamId>/`, excluded by a self-ignored rule in the store without changing root ignore rules. Members receive absolute `PASEO_TEAM_STATE_DIR` and `PASEO_TEAM_PROMPTS_DIR` variables; the latter points to the state's `prompts/` subdirectory. Imported `prompts/anchor.md` maps to that prompt directory's `anchor.md`, with subdirectories retained and collisions rejected. References are rewritten in the team definition, while prompt contents and environment references remain intact. Existing custom files and unselected paths are retained.

For a single-file definition, a Team ID change before the first Apply rewrites team-owned prompt and record paths under the swarm storage root. This also applies to imported definitions with no runtime file or active labelled sessions. Apply verifies the prompts, copies available files into the new directory, and saves an imported definition in place. Existing files are preserved. The original directory stays in place for manual cleanup. Validation rejects references into another team's storage directory.

The canonical working state is `$PASEO_TEAM_STATE_DIR/PROJECT_STATE.md`. Git import recognizes only the optional `templates/PROJECT_STATE.md` initializer and offers it when the working copy is absent; it never overwrites existing progress or modifies the template. Apply and interactive session opens also initialize missing state from a local Project template or a minimal empty state. State contents are never injected into system prompts or fingerprints. The session-open hook restores paths for configured team members on resume/refresh and skips history-only opens and unrelated agents. Different teams receive separate directories. Repository `docs/` files are not scanned or rewritten as records.

A Project can have multiple teams, each owning one Workspace. New team definitions use `.agents/swarms/<workspace>.yaml`. JSON, YAML and YML files are accepted in `.agents/swarms/`, with single-team alternatives `.agents/swarm.json`, `.agents/swarm.yaml` and `.agents/swarm.yml`. Existing paths and formats are retained. The legacy `.agents/teams/` and `.agents/team.{json,yaml,yml}` definition paths and the legacy `paseo-agent-team` storage and runtime roots are still read. Swarm storage and runtime paths take precedence when both exist for an ID. Multiple definitions for one Workspace are reported as conflicts. Users can configure the whole team by editing these files. Reload from file replaces unsaved form edits, then Apply prepares sessions. File edits alone do not create or restart sessions. YAML supports comments and multiline text; comments are retained where possible, although alias-dependent edits may reformat the document. Definitions use version 2, separate Roles from members and store Profile launch snapshots. Files are intended to be shared through git. Host-local Profile bindings and live session IDs are kept in `.agents/.runtime/paseo-agent-swarm/`, excluded through the Project's `.gitignore` on Apply.

A Swarm package places its definition at `.agents/swarms/<name>/swarm.yaml`, `swarm.yml` or `swarm.json`. Prompt and record references stay relative to the package and must stay inside it. Apply and Workspace Load retain the definition path and format. Package Export and Git import are unavailable in this spike. Destroy lists the remaining package files for manual removal and deletes only the definition inside the package. Package references stay in place on a Team ID change.

Reapplying reuses sessions by team and member identity. Prompt or launch-setting changes are marked pending. Explicit per-member reset archives that member's conversation and creates a fresh one, preserving other sessions. Removing a member and applying archives its session. Profile edits affect a member after the user reselects that Profile, applies and resets the changed member.

After applying an Orchestrator change, reset the former and new Orchestrator's pending sessions to update their Paseo Orchestrator labels.

Teams match Workspaces by the definition's `workspace` title. Reconnect attaches a saved team to an available Workspace after a rename. Restoring a team can recreate its missing Workspace. Deleting a team first previews its member sessions, configuration paths, development records and external references. It archives the labelled member sessions, removes local member directory files and team-owned prompts from both layouts, and removes the definition once file cleanup succeeds. Development records are kept by default. Turning off that option removes all storage directories for the team. Files referenced outside the team’s storage stay in place for manual cleanup. Optional Workspace archiving defaults to off and runs after file deletion. Managed worktrees and separate checkouts are skipped, and a Workspace archive failure leaves deleted files deleted.

The Workspace panel includes Load and Export with a directory browser on the **current agent host**, and Project-level team creation also includes Load to populate the editor draft. For remote Workspaces this lists remote files, including readable locations outside the Project. It starts at the Project root and offers Project, Home and parent shortcuts, directory path entry, current-folder filtering and refresh. It lists directories and JSON/YAML/YML files, with at most 300 entries. It does not open the client device's system file chooser.

Load selects a host file, validates it and replaces the saved configuration and editor draft while retaining the target Workspace title and existing Team ID in an existing Workspace, or populates the draft without saving files or creating a Workspace during Project-level creation. Imported prompt paths use the target Project root. Unchanged member launch snapshots retain Profile bindings; changed snapshots do not choose a matching Profile. Browsing or selecting files does not write configuration, and Load does not change sessions. Apply and explicit reset retain their usual roles.

Export selects a host directory and filename and writes the saved definition, excluding unsaved editor changes and the runtime directory. The destination extension selects JSON or YAML. Same-format copies preserve text and comments. Parent directories are created as needed; overwriting an existing destination requires an explicit option. Active definition/runtime locations in the current Project are excluded. The same directory browser works across desktop, Web and mobile clients.

Common and Role prompt fields offer a dropdown to browse Project directories on the Paseo host, filter the current folder and select multiple files. Hidden folders are included; manual path entry remains available. Browsing only lists the requested directory and does not infer Roles or recursively scan prompt folders. Selections change the draft until Apply.

## Requirements

- Paseo 0.18.0 or later with plugins enabled.
- Ready providers with available models. Agent Profiles are optional templates.
- Native Paseo tools available in each selected harness.
- One shared Workspace in the Project checkout.

## Language

English, Korean, Japanese and Simplified Chinese UI text are included. Daemon-side errors are English.

## Data and privacy

The plugin reads Project, Workspace, provider, Profile and agent metadata; local prompt files; and member conversation histories. It writes team definitions and a local member directory. Member prompts and task content are processed by the selected model providers under their normal behavior. Model turns consume provider usage. The plugin runs no separate external service.

## Limitations

- Optional Role grants govern the plugin's own messaging, model guide, and proposal tools. The `paseo.read` scope lists Paseo provider tools. The guide checks the capability. Phase 1 native tool restrictions are best effort and come with no guarantee. Strict MCP excludes standard Project MCP discovery. User, Project and local Claude settings can add permission allows, and managed policy can take precedence. An unrestricted host shell is outside the approval-store boundary. Only human approval can create generated members in this phase.

- Generated Claude read scopes are advisory. New generated launches add Claude permission denies for built-in reads and edits of `.agents/`, Git metadata, environment files, and common credential paths. Active denies take precedence over allows. Grep and Glob path-specific selectors are ineffective, and built-in search may still expose denied paths or contents. Claude members coordinate through team tools while the plugin reads State server-side. Shell access can bypass the file rules. Existing generated members retain their launch options until they are removed and a replacement is approved.
- Model guide cost and speed tiers are relative estimates. Member composition estimates use the selected provider/model route’s effective cost tier. Entries become stale after 90 days by default, and updates require review. Guide proposal inputs are limited to 256 KiB, and stored diffs to 512 KiB. A separate research member can gather evidence for the Orchestrator, who receives the guide tools.
- Model guide approval governs the plugin workflow and records the review decision. Members with file-write or shell access can edit the guide directly in the shared checkout. Restricting that access for spawned members requires a qualified launch profile.

- Proposed tool permissions and spawning flags are informational. Enforcement is outside this spike.

- Workspace archiving is optional and defaults to off. It applies to title-matched or runtime Workspace candidates that use the Project root checkout, and archives any other active agents in them. Managed worktrees and separate checkouts are skipped. A failed member archive prevents file deletion. A Workspace archive failure occurs after file deletion and leaves the files deleted.

- Load/Export browses the agent host, subject to filesystem permissions and a 300-entry directory limit. It does not upload/download client-device files or open system file dialogs. Prompt file dropdowns remain Project-only, omit symlinks and list at most 300 entries per folder.
- External JSON/YAML edits require reloading the editor before Apply. Reload discards unsaved editor changes. Changed prompts or launch parameters require an explicit member reset. YAML alias-dependent rewrites may reformat comments.
- Feature overrides belong to the selected provider. Manually switching providers clears them. The editor offers to clear draft overrides when feature loading fails. Apply and member reset check explicit feature overrides with the host before changing files or sessions.
- Roles, members and prompt paths are explicitly configured through the UI or a file. There is no prompt directory scan or automatic member Profile or Orchestrator selection.
- Reporting and collaboration rules are prompt instructions. An interactive session-open hook injects the schema-validated `team_send_message` tool and launch-only instructions alongside Paseo's native `send_agent_prompt`. Because plugins cannot remove native tools, agents may use either path; the Team feed merges structured `.agents/paseo-agent-swarm/<teamId>/feed.jsonl` records with causal timeline reconstruction, falling back to heuristic citation matching when parallel tasks share no explicit `replyTo` or `threadId`. Provider behavior determines tool availability, interruptions and user steering.
- Session parameters are the values reported by Paseo. Harness updates may arrive after a change takes effect. Changes in native conversations are not automatically saved as launch defaults.
- The built-in Antigravity adapter cannot inject Paseo tools. The separate `antigravity-cli` adapter supports opt-in tool sharing through ACP. Pi depends on its installed integration.
- Native communication has been verified with an Antigravity CLI coordinator and two Codex members using saved Profiles. Other provider combinations, active interruption and restart recovery need live validation.
- Approval reviewers may require a user-authorized task scope in a member's conversation. The plugin does not grant that authorization or substitute permission settings.
- Shared files require coordination for overlapping edits. Role prompts do not enforce filesystem isolation.
- Timeline ordering depends on Paseo timestamps, which some providers reconstruct. Equal times do not establish cross-session ordering. Graph counts cover current sessions and exclude callbacks. Removed members' history remains accessible in Paseo archives.
- Long histories are backfilled on opening and displayed 20 matching records at a time. Navigation opens conversations rather than individual messages.
- The generic All agents view reads one page of Workspace and agent lists. Team management follows pagination. Historical sub-agent discovery reads the latest 200 timeline items per unarchived agent and may show stale status until new activity arrives.
- Native conversation links require client navigation. Paseo controls sidebar ordering.
