# Configure a swarm

How to create, edit and apply a swarm in the **Agent swarm** panel, and how to change it later. For the file format see [Swarm definition](swarm-definition.md); for Roles, grants and spawning see [Roles, grants and spawning](roles-grants-and-spawning.md).

## Create a swarm

1. Optionally create common and Role prompt files under `.agents/paseo-agent-swarm/<teamId>/prompts/` in your Project. Their paths are explicitly configured; no prompt directories are scanned. Apply creates a self-ignored `.agents/paseo-agent-swarm/.gitignore` to keep local prompts and state out of Git without changing root ignore rules for these files.
2. Open the Workspace's **Agent swarm** panel and choose **Create configuration**, or choose **Agent swarms → New swarm** (or **Create swarm** on a project without a swarm) and then **Create configuration**. Follow **Swarm basics → Roles → Members & Orchestrator → Review & Apply**. Back and Next keep the draft, and Next allows incomplete settings. Review lists blocking issues and optional-prompt warnings; Apply is in the footer of Review and enabled only on a valid Review step (when editing a saved swarm, Apply is in the header). In Members, create a Role by name via **Role → New Role...** and assign it immediately, or choose an existing Role. A new member gets the only Role automatically; the first member becomes Orchestrator. Removing the Orchestrator requires an explicit new choice in the **Orchestrator** row. Configure launch settings manually or copy a Profile from **Start from a Profile**.
3. Alternatively, write `.agents/swarm.yaml` or a `.yaml`, `.yml` or `.json` file under `.agents/swarms/`, optionally adapting [`templates/research/team.yaml`](../templates/research/team.yaml). The single-swarm names `.agents/swarm.yml` and `.agents/swarm.json` are also supported. Set `workspace` to the intended Paseo Workspace title, then use **Reload from file** in the **...** menu. A swarm without an active Workspace appears in **Agent swarms**, where **Start in a new workspace** (or **Reconnect**) applies it.
4. Press **Apply**. Both configuration methods use the same editor. UI creation writes a YAML swarm definition; existing files retain their format. Apply creates or reuses independent idle member sessions without sending model tasks. Before Apply, Create configuration only opens a draft and does not write files or create sessions.
5. Open the Orchestrator's conversation and give it a task. It can wake any configured member by sending a native Paseo message. Members can discuss directly with one another and proactively send curated findings or blockers to the Orchestrator.

Prompt paths are relative to the Project root. Common prompts, the member's Role prompts and the generated coordination instructions are injected as supplemental instructions when its session is created. The harness keeps its own base instructions.

Roles, members and prompt paths are explicitly configured through the UI or a swarm definition file. The plugin does not scan prompt directories or preselect member Profiles or the Orchestrator.

All projects use this workflow. Earlier `version: 1` definitions are ignored and remain on disk; there is no legacy editor, automatic conversion or planner flow. New swarm files avoid existing filenames.

If any swarm definition file in the Project has an error (cannot be read, has a wrong entry, or conflicts with another file), even for another Workspace, **Agent swarm** (as well as **New swarm** and **Create swarm** on **Agent swarms**) shows *"A swarm file of this Project cannot be used"* with the file path, and **Create configuration**, **Load from file**, and **Import from Git** are off. Correct the named file (the plugin leaves it as it is), and the page updates by itself; unreadable Agent Profiles do not cause this state. A draft that was already started stays open, but **Apply** is refused until the file is corrected.

### Draft with the Swarm steward

In the guided flow's first step (**How do you want to start?**), choose **Start blank** or **Draft with an agent**. Drafting uses a multi-line **Task brief** (`goal` in YAML), visible to all members and the drafter, and explicit launch settings. A brief is required only when the Project root has no non-hidden regular file or directory; dotfiles, hidden directories and symlinks do not count. This check lists the top level only.

The last drafter settings are remembered on the current host. The **Swarm steward** session reads Project context and submits a draft through its own tool; it receives no swarm messaging, model-guide or spawn tools. It stays open: reply in its conversation to refine the draft, then choose **Load into editor** for a newer revision.

Permission requests and provider failures show a sanitized detail alongside recovery guidance, and the conversation is kept. Unfinished creation is saved on this host under the Project’s `.agents/.runtime/paseo-agent-swarm/create-drafts/`, including invalid edits, the current step and a pending drafter. Reopening restores it.

Workspace rows show a **Configuring swarm** badge; open the Workspace’s swarm panel, or use **Resume** under **Continue** on Agent swarms (including Project-level drafts). The badge is informational because the host badge API has no press action.

Unreadable draft records are listed as path warnings without hiding valid drafts; their own target stays blocked until the user repairs the record or explicitly cancels the saved creation. Apply, Cancel creation or an existing matching definition clears a resumable draft. Agent swarms lists drafts for archived or missing Workspaces with their Project, Workspace ID and last update.

Use **Discard** to remove an inactive Workspace’s draft (stale configurations ask once more before discarding). No definition or prompt files are written before Apply. Apply keeps the Steward with the new swarm; a project-level draft's temporary Workspace becomes the swarm's Workspace. Cancel archives the session and its temporary Workspace; a failed cleanup shows a manual cleanup message.

The drafter first inspects the Workspace read-only (README/docs, structure, build files, languages, tests/CI and agent prompts), then combines those facts with the Task brief. The brief wins conflicts; without one, the drafter infers the purpose from the Workspace. Review shows its rationale. The generated Role and common prompt text stays in the editor until Apply.

Default paths are `.agents/paseo-agent-swarm/<teamId>/prompts/<roleId>.md` and `_common.md`; untouched defaults follow Team and Role ID edits, and manually edited paths stay as chosen. Clearing prompt text removes its prompt references. Apply checks all targets before creating files, refuses different existing content and lists conflicting paths. Identical content is accepted.

It then creates prompt files without overwriting and uses the normal YAML and idle-session workflow. Unavailable launch choices remain editable and block Review until corrected. If catalog discovery fails, a warning lets the user continue to Apply's host checks.

The Steward also receives the host catalog and the Project model guide, and returns Roles, prompt text, members and an Orchestrator. Review shows a rationale naming the Workspace facts and Task brief points that shaped the draft.

## Change a swarm with the Steward

The **Steward** tab of a saved swarm holds the Steward: a configuration assistant that watches the swarm from outside. It is not a member and does not message members. Ask it in its conversation to add or remove members, change launch settings or update Role prompts, for example after a membership change that affects who talks to whom. When a change is waiting, **Waiting for your review** appears first above the Steward card (without a pending change, the Steward is first); rows open the difference for the definition and each prompt file. Edit the change by hand or keep talking to the Steward (it sees your edits), then **Approve and apply** or **Discard change** (which asks first before discarding). Nothing is written before approval. A change goes stale if the definition or a changed prompt file is edited meanwhile. Start a Steward from the tab if the swarm was not drafted with one; **Stop Steward** asks first before stopping, and deleting the swarm archives it.

A newer proposal replaces the pending one. A proposed change waits as pending until you approve or discard it, and a stale one cannot be approved.

```mermaid
stateDiagram-v2
    [*] --> Pending: Steward proposes
    Pending --> Pending: You edit, or Steward proposes again
    Pending --> Stale: Saved definition or changed prompt file is edited
    Stale --> Pending: Steward proposes again
    Pending --> [*]: Approve and apply
    Pending --> [*]: Discard
    Stale --> [*]: Discard
```

Approval rejects stale or invalid changes and applies the change through the normal Apply path, keeping the spawn policy and the limits for turns at the same time.

## Ways to build a swarm

- **Configure members yourself** as described above, from the UI, a JSON/YAML file, a template or a Git import. These members are fixed.
- **Draft with an agent.** Choose it in Swarm basics, enter an optional Task brief (required for blank Projects), and select the drafter’s provider, model, mode, thinking and features. Review and edit the resulting Roles, prompt text and members before Apply.
- **Let members spawn members.** Grant `swarm.spawn` to a Role. Its members can create and terminate descendants within **Members that start members** in **General**, without asking you; the Agent dashboard feed shows each spawn. Requests outside the limits are refused with the reason.

## Move members between Swarms

In **Members**, use **Move to another Swarm** to move spec or generated members within the Project. Review the target definition, Role and prompt copies, narrowed message scopes, source removals and sessions to archive before confirming. A new Swarm also gets its Workspace. Apply in the target Workspace to start fresh sessions. The source sessions remain in history, and an interrupted move can be resumed from **Members**. Newly copied Role prompts are stored in the target Team prompts directory or under `prompts/` in a swarm package. An interrupted legacy move that would recreate Project-root prompts can be cancelled before either definition is saved.

## Edit a swarm

**Agent swarm** loads swarm definitions from configuration files into one editor. Without a matching definition the Workspace panel offers Create configuration and the Load/Export controls, without a separate file-loading instructions box. New configurations entered through Create configuration use the guided flow.

Existing configurations and loaded definitions show the Workspace name as the title (or **New swarm** while creating) and use **General**, **Roles**, and **Members** sections, expanding one Role or member at a time and showing editable member launch settings.

General contains common prompts, the swarm definition path, **Members that start members**, **Turns at the same time**, and **Automatic “continue”**. Roles contains Role prompt files. Members contains optional Profile selection, editable launch settings, saved/current parameters, native conversation links, and explicit per-member **Reset member session** (available in the member's **...** menu, where it asks in a dialog). Apply stays in the editor header when editing, or in the Review footer during creation. In the **...** menu, **Discard changes** (or **Cancel creation**) asks first when unsaved changes would be lost, then reloads the saved configuration without writing files or changing sessions.

In **General**, below **Turns at the same time**, **Automatic “continue”** sends `"continue"` to a member whose turn stopped for a usage limit, a network error or an overloaded provider; see [When a member stops after an error](dashboard-and-feed.md#when-a-member-stops-after-an-error). It is **off by default**, takes effect at once without **Apply**, continues work without asking, and uses quota, also at night. This setting is saved on the agent host for this Workspace rather than in the swarm definition: Export, Load, and Git import do not carry it, deleting the Swarm removes it, and a missing or damaged file means off.

**Open dashboard** opens swarm activity (in the **...** menu on a phone).

The panel opens configured swarms directly; there is no separate summary page or Edit swarm entry. Each step of the guided flow lists its issues after leaving the step (with **Review** showing the full list), and existing or loaded configurations use the tabbed editor. Member settings include a **Color** menu; see [Dashboard and Swarm feed](dashboard-and-feed.md#member-color-and-avatar).

The configuration panel uses a **...** menu with words for **Load from file**, **Export**, **Import from Git**, **Reload from file** (which asks first when there are unsaved changes), and **Discard changes** or **Cancel creation**. Disabled entries state why. Apply and Create configuration remain labelled primary actions. Load/Export opens a Paseo modal (a sheet on compact clients), keeping the editor in place. **General**, **Roles**, **Members**, **Steward**, and **Proposals** use a segmented control, or a **Section** menu below 600 px; all Roles stand in one card, and all members stand in one card, with the open one unfolding in place. Profile choices and directory entries use compact selection rows. Hover over or focus an information icon to read the field’s help. On touch screens, tap the icon to show or hide it. Warnings and required actions stay visible.

Members can edit Provider, model, mode and thinking (searchable rows that also accept typed values) before or after selecting a Profile; Provider features open in place. Choosing **Start from a Profile** replaces the member's launch settings with that template. Later edits affect only that member and never modify the global Profile. Choosing **None** in **Start from a Profile** detaches the template while retaining settings. Catalog refreshes do not select defaults or rewrite saved values.

Launch settings are stored per member. Manually switching providers clears feature overrides from the previous provider. If feature loading fails with overrides present, the editor lets you clear them from the draft. Apply checks provider/model availability and validates feature overrides with the host. Apply updates configured member sessions in place for prompt, model, mode, thinking, and feature changes; changing a member's provider or Orchestrator choice starts a new session with a handoff, while generated and promoted members require an explicit **Reset member session**.

The member editor shows **Current session** settings alongside the saved launch parameters. Model, explicit mode or thinking-selection changes are marked **Differs from saved settings**, separately from pending prompt/config updates. The Overview member details show the current session’s model and effective thinking level, with a quiet saved value when either differs. Agent updates and polling refresh the current values. Unreported values remain unknown. Provider defaults and automatic thinking resolution do not by themselves indicate a manual change. Displaying differences does not change settings: Apply reuses the session and reset uses saved launch parameters.

### Backup launch

A configured member can have one **backup launch** (provider, model, mode, and thinking) set in **Members**; generated members cannot have one. **Apply** saves it as `backup.launch` in the swarm definition without reloading the member's session. The editor warns if the backup launch's mode allows more than the primary launch's mode.

You can also configure **Switch automatically** conditions (`backup.when`): `failure` (`usageLimitOver`, `signedOutAfter`, `runtimeLostAfter` with durations such as `10m`, `2h`, or `1d`, from 1 minute to 7 days) and `quota` (`remainingAtMost` from 1 to 50 percent, and optionally `resetsLaterThan`). For an account that Paseo reads only when you refresh it there (such as Antigravity), the editor notes that after each refresh the remaining-quota condition works for at most 15 minutes. Conditions act only after **Apply** or Steward approval: conditions from **Load**, **Git import**, hand edits, or an update from an earlier plugin version do nothing until **Apply** (the editor and dashboard card say *"These conditions have not been applied, so they do nothing. Select Apply to confirm them."*). Without conditions, only **Switch to backup** switches.

For providers added under their own name (such as `claude-work` extending `claude`), open the plugin settings screen **Provider errors** (one setting per agent host). It lists each unrecognised provider ID by name with **Errors like** and choices **Unknown (no choice)**, Claude, Codex, OpenCode, agy, or Pi; choosing the base provider lets the plugin recognise failure reasons, read the reset time from Claude's error text, send automatic `"continue"`, and trigger `failure` backup conditions (without a choice, every failure counts as `unknown` and failure conditions never switch). This setting covers error texts only (quota, limits, and launches stay with the provider's own ID) and takes effect from the next failure.

**Apply** leaves a member on its backup. Removing the backup from the definition and applying ends that; if the provider differs, the member gets a new session with a handoff. For how automatic and manual switching behave, see [Switch to a backup launch](dashboard-and-feed.md#switch-to-a-backup-launch).

## Apply, reset and rebind

For each configured member, Apply keeps, updates or replaces the session, and it refuses to replace one that is running a turn.

```mermaid
flowchart TD
    start["Apply, for one configured member"] --> has{"Has a session here?"}
    has -->|No| create["Start a new session"]
    has -->|Yes| same{"Already up to date?"}
    same -->|Yes| keep["Keep it as it is"]
    same -->|No| moved{"Provider or Orchestrator<br/>choice changed?"}
    moved -->|"No"| update["Keep the conversation"]
    moved -->|"Yes, idle"| handoff["Hand off to a new session"]
    moved -->|"Yes, running a turn"| refuse["Apply is refused"]
    update --> now["Apply options, model,<br/>mode and thinking"]
    update --> prompt{"Prompt changed?"}
    prompt -->|"Yes, idle"| reload["Reload now"]
    prompt -->|"Yes, running a turn"| later["Reload after the turn ends"]
```

Reapplying reuses member sessions by swarm and member identity and updates them in place. Changed prompts are added to the conversation as updated swarm instructions. Apply compares with what each session runs, so a launch change made by Load, a hand edit or Git import still reaches the open conversation.

Feature options are applied by the server; if the provider rejects them, the member stays pending and Apply names it, and **Reset member session** (in the member's **...** menu) starts it with the saved settings. Model, mode and thinking change through the open conversation, as if changed there; the member stays pending until its session shows them, and an interrupted change is retried the next time the swarm panel or dashboard opens.

Approving a Steward change writes its prompt files only after Apply's checks pass, so a refused approve leaves every file unchanged and the same change can be approved later. Changing a member's provider, or which member is the Orchestrator, hands off: the new session reads the previous conversation from a handoff file under the swarm state directory, and the old session is archived.

Apply refuses a handoff while that member is running a turn. **Reset member session** (which asks in a dialog) still archives that member's session and creates a fresh one; other members keep their sessions. Removing a member (from its **...** menu, or removing its Role from the Role's **...** menu) asks before acting and archives its session on Apply.

Editing a Paseo Profile does not silently change a member. Reselect the Profile and Apply. The plugin preserves selected modes, effort and feature values without choosing substitute models or permissions.

Swarms follow the host-local runtime `workspaceId` binding while that Workspace is active. Otherwise, they fall back to the definition's `workspace` title; a title cannot claim a swarm bound to another active Workspace. After a sidebar rename, the existing configuration shows a notice; Apply syncs only the saved `workspace` field while preserving the definition path, format, comments and member sessions.

Rename alone does not require member resets. If two bound definitions temporarily share a title during a swap, Apply each to sync them. Load or a new Git import can require applying a renamed Workspace first when its old definition title would conflict. Apply errors appear next to Apply; background refreshes do not keep a completed Apply busy.

A damaged runtime binding or one copied from another Project shows its path and falls back to the Workspace title so Apply can rebuild it; explicit Reconnect moves a binding to the chosen free Workspace. A Project can contain several swarms, each in its own Workspace. **Start in a new workspace** restores a saved swarm when its Workspace is missing.

## Delete a swarm

**Delete swarm** (last entry of **...** on a swarm card in **Agent swarms**) opens a confirmation dialog previewing the member sessions, folded rows for configuration paths and development records, and references outside the swarm’s storage. Confirming archives the swarm’s labelled member sessions, removes local member directory files and swarm-owned `prompts/` folders from both layouts, and removes the definition once file cleanup succeeds. **Keep development records** is on by default. Turn it off to remove all storage directories for the swarm, including the working state, feed and member-written files. External references stay in place for manual cleanup. **Also archive Workspace** is off by default and runs after file deletion. Managed worktrees and separate checkouts are skipped. A Workspace archive failure leaves deleted files deleted.
