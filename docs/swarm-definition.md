# Swarm definition

The file that configures a swarm, how it is loaded and exported, and where its storage lives.

## Definition files

One swarm file configures the whole swarm in one Workspace: Task brief (`goal`), common prompt files, Roles, members, launch parameters and Orchestrator. New configurations default to `.agents/swarms/<workspace>.yaml`. The loader accepts `.json`, `.yaml` and `.yml` in `.agents/swarms/`, and `.agents/swarm.json`, `.agents/swarm.yaml` or `.agents/swarm.yml`. Existing files retain their path and format. The plugin also reads legacy `.agents/teams/` and `.agents/team.{json,yaml,yml}` definitions and legacy `paseo-agent-team` storage and runtime paths. When both storage or runtime locations exist for an ID, the swarm location is used. Use exactly one definition per Workspace; duplicate definitions are reported instead of picking a format by priority.

An existing Swarm package can use `.agents/swarms/<name>/swarm.yaml`, `swarm.yml` or `swarm.json`. Place its prompt and record files inside the package and reference them relative to that directory. Apply and Workspace Load preserve the definition path and format. Copy the package manually for transfer. Export and Git import of or into a package are unavailable. Destroy removes the package definition and the usual state and runtime files according to the confirmation options. Other package files are listed for manual cleanup. Changing a package Swarm ID before Apply leaves its references alone.

Package prompt and record references stay inside the package.

You can create the configuration through the editor or write the file directly. For an unbound definition, set `workspace` to the intended Paseo Workspace title and fill the launch snapshots from the Profiles you selected. Open **Agent swarm**, use **Reload from file** in the **...** menu if the editor was already open, review, then **Apply**. Reload asks first when there are unsaved changes, discards unsaved form edits, and does not create sessions. A definition with no active Workspace is listed under **Agent swarms**, where **Start in a new workspace** (or **Reconnect**) applies it. Saving a file alone does not create or restart sessions. Existing sessions are reused; changed prompts or launch settings require an explicit member reset for generated and promoted members.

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

An optional three-Role example is available in [`templates/research/team.yaml`](../templates/research/team.yaml). It is not automatically loaded. The provider and model placeholders must be filled from user-selected Profiles; preserve `modeId`, `thinkingOptionId` and `featureValues` when set. Configured members can also define an optional `backup.launch` (provider, model, mode, and thinking) and `backup.when` conditions (which act once applied via **Apply** or Steward approval). Files store launch snapshots rather than Profile names, so sharing a swarm does not depend on another host's Profile IDs. Swarm definitions are intended for git. Host-local Profile bindings and agent IDs remain JSON in `.agents/.runtime/paseo-agent-swarm/`, and are ignored by the create-only `.agents/.runtime/.gitignore` written on Apply. Its rule covers the legacy runtime directory as well.

YAML supports comments and multiline text. Editor saves retain unchanged nodes and their comments where possible; edits involving aliases may rebuild the document to preserve launch settings. JSON and YAML use the same version 2 schema. Syntax errors, duplicate YAML keys and conflicting swarm ownership are reported with the filename. Version 1 definitions remain ignored.

## Load and export

The Workspace's **Agent swarm** panel offers **Load from file** and **Export** in the **...** menu (and as buttons on an empty Swarm panel), including Load before a swarm has been configured. Project-level New swarm also offers **Load from file** to populate the editor draft before Apply creates a new Workspace. Both browse directories on the **current agent host**: when the Workspace is on raspi5, the browser lists raspi5 files. It does not open the client computer's system file chooser. The same React Native UI works on desktop, Web and mobile.

**Load from file** opens a modal host directory browser at **Project** (the Project root). Open folders, jump to **Project**, **Home** or **Parent folder**, filter the current directory, or enter an absolute, Project-relative or `~/` directory path and press **Go**. The browser shows directories and JSON/YAML/YML files, including hidden directories and readable symlinks. Select a configuration file, then confirm **Load and replace the draft** (or **Load into draft** during Project-level creation). Browsing and selection alone do not write configuration or change sessions. The source file path may also be entered manually.

Load retains the target Workspace title and an existing Swarm ID so current sessions remain associated with their swarm. A Workspace with no swarm keeps the imported Swarm ID, provided it does not belong to another Workspace. The existing definition path and format are preserved; a new definition defaults to YAML. Common and Role prompt paths remain relative to the target Project root. Invalid files and conflicting Swarm IDs leave the configuration untouched. Profile bindings are retained only for unchanged member launch snapshots; imported settings do not guess a matching host Profile. Load does not create, archive, reset or message sessions. Apply synchronizes the configured member set; changed prompts and launch parameters still need explicit member reset.

**Export** browses the same agent host. Select a directory and enter an **Export filename**, or select an existing configuration file to reuse its name. The full destination is shown in **Export file path** and remains manually editable. Confirm Export to write the saved swarm definition there. Unsaved editor changes and the separate host runtime directory are excluded. Export before the first save is disabled. `.json` selects JSON; `.yaml` and `.yml` select YAML. Same-format exports retain source text and comments; conversions serialize the validated settings. Export creates parent directories as needed, requires **Overwrite existing export file** for existing destinations, and refuses the current Project's active swarm definition/runtime locations.

The host directory browser reads one directory at a time and returns at most 300 entries. It can navigate outside the Project when the agent host's filesystem permissions allow it. Prompt selection has a separate Project-only boundary.

Load/Export keeps a bounded dialog relative to the client window, with the directory list scrolling inside the available space. Folder contents, loading, empty and error states do not resize the dialog. Prompt dropdowns likewise keep a fixed list height while navigating.

## Prompt file selection

Common and Role prompt files are optional. Missing Role `promptFiles` defaults to `[]`; saving writes the explicit array. A Role without prompt files runs on the shared swarm coordination instructions (plus any common prompts). The editor and Apply result warn without blocking.

Common prompts and each Role's prompt paths include a **Choose prompt files** dropdown. It browses one requested directory at a time on the Project's Paseo host, supports multiple selections, filtering the current folder, parent navigation and refresh, and includes hidden folders. Selection updates only the editor draft. Direct path entry remains available. Lists contain at most 300 entries per directory and omit symlinks; Prompt content is read only when the existing validation/injection flow needs it. Browsing does not infer Roles or recursively scan `prompt/` or `prompts/`.

## Storage and environment

Swarm files are spread over git-tracked files, two ignored folders in the Project and the daemon home outside it.

```mermaid
flowchart TD
    subgraph git["Project, meant for git"]
        def[".agents/swarms/#lt;workspace#gt;.yaml"]
        guide[".agents/swarm-knowledge/models.yaml"]
    end
    subgraph ignored["Project, ignored by git"]
        store[".agents/paseo-agent-swarm/#lt;teamId#gt;/"]
    end
    subgraph runtime["Project, host-local and ignored"]
        run[".agents/.runtime/paseo-agent-swarm/"]
    end
    subgraph home["Daemon home, outside the Project"]
        data["plugin-data/paseo-agent-swarm/"]
    end
```

All configured members receive absolute paths on the current agent host:

| Environment variable | Default directory |
| --- | --- |
| `PASEO_TEAM_STATE_DIR` | `<Project>/.agents/paseo-agent-swarm/<teamId>/` |
| `PASEO_TEAM_PROMPTS_DIR` | `$PASEO_TEAM_STATE_DIR/prompts/` |

The canonical working record is `$PASEO_TEAM_STATE_DIR/PROJECT_STATE.md`. A Git template may contain `templates/PROJECT_STATE.md`; the import preview offers it only when the working copy is absent. Import never overwrites existing progress, even if the file is created after preview. Prompt bodies and their environment-variable references are copied unchanged. The plugin neither scans `docs/` for records nor rewrites `docs/` strings. Agents use the working copy and do not modify the source template.

For a single-file definition, when editing a Swarm ID before the first Apply, the editor rewrites swarm-owned prompt and record paths to the new ID under the swarm storage root. This includes imported definitions that have no runtime file or active labelled sessions. Apply verifies the prompts, copies available files without replacing existing files, and updates an imported definition in place. The original storage directory stays in place for manual cleanup. Validation rejects references into another swarm's storage directory.

On Apply or an interactive reopen, the plugin creates any missing storage directories and state file. Initialization uses the Project's own `templates/PROJECT_STATE.md` when present, otherwise a minimal empty state. It never reads existing progress into system prompts or fingerprints. A session-open hook restores the two variables on create, resume and refresh for labelled, configured members, preserves unrelated environment variables, and skips history reads and unrelated agents. Existing running conversations adopt new prompt instructions through the normal explicit reset workflow; no model tasks or automatic resets are sent.


Different swarms receive separate directories. Apply never edits the Project's root `.gitignore`: a runtime ignore rule added there by an older version stays in place, and runtime files already tracked by Git stay tracked. Existing `roles/…` entries in a Role's `promptFiles` keep working at their original paths.