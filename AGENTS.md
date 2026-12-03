# AGENTS.md

This file provides guidance to Coding Agents when working with code in this repository.

A Paseo plugin (`paseo-plugin.json`, id `paseo-agent-swarm`, display name Paseo Agent Swarm) for user-configured teams: extensible Roles define local prompts, members select Paseo Agent Profile launch settings, and one selected member is the Orchestrator. All members run independent reusable sessions in one shared Workspace. Team definitions live in the project repo, one per workspace, as `.agents/swarms/<orchestrator workspace>.yaml` by default (JSON, YAML and YML are supported, including `.agents/swarm.json`, `.agents/swarm.yaml` and `.agents/swarm.yml`), not in plugin settings (see `.forge/adr/`). Domain terms (Project, Workspace, Role, Orchestrator, Team definition) are defined in `.forge/CONTEXT.md`; use them as written.

## Commands

```bash
npm install                        # .npmrc sets legacy-peer-deps (works around an npm 10.9 resolver crash)
npm run typecheck                  # tsc --noEmit; run before every install/reload
npm test                           # vitest unit tests
npx vitest run tests/validate.test.ts            # one file
npx vitest run -t "returns auto only"            # one test by name
PASEO_RESEARCH_E2E=1 npx vitest run tests/research-live.e2e.test.ts   # opt-in live models; costs tokens, retain sessions for review

dev_home="$HOME/.paseo-dev"        # development daemon; see README "Development instance"
paseo daemon config set daemon.mcp.injectIntoAgents true --home "$dev_home"  # before the first start
paseo --home "$dev_home" plugin install "$(pwd)"   # then `plugin ls` must show "running"
paseo --home "$dev_home" plugin reload paseo-agent-swarm
paseo --home "$dev_home" plugin logs paseo-agent-swarm
```

There is no TypeScript build or lint step; Paseo bundles the sources itself on install. The manifest preparation command installs production dependencies (`yaml`) with `npm ci --omit=dev --ignore-scripts` for Git installs. Do not restart a daemon to pick up changes; use `paseo --home "$dev_home" plugin reload`. Run integration checks on the development daemon home (`~/.paseo-dev`, loopback port 6768) with a throwaway Project. The production daemon (`~/.paseo`) runs a released tag that the human installs. Never install, reload, update or remove plugins on the production daemon from an agent session.

## Architecture

Paseo plugins have two runtimes, each with one entry that default-exports a `contribute` function:

- `index.server.ts` registers only the current member/Profile team RPCs. `server/research-team.ts` manages member sessions, prompt injection and reset. `server/team-directory.ts` manages supported files, listing, reconnect, restore and deletion.
- `index.client.tsx` registers `TeamPanel` (configuration), `AgentDashboard` (runtime graph and timeline), and `TeamScreen` (project teams and All agents). `client/ui.tsx` retains shared card, button and layout styles from the original UI. All projects use the same workflow; teams can be created through the UI or loaded from JSON/YAML files. Without a matching definition offer Create configuration (an empty draft) alongside the Workspace Load/Export controls. Do not restore a separate file-loading instructions box. UI creation writes YAML only on Apply. Do not scan prompt directories or prefill Roles, members, Profiles or Orchestrator. Do not restore a separate configuration summary page.
- `shared/research-team.ts` and `shared/research-rpc.ts` hold the active schemas, member identity, prompt rendering and RPC contracts. Shared code must stay pure: no Node or React Native APIs. UI text lives in `shared/messages.ts` in English, Korean, Japanese and Simplified Chinese.

The user-facing flow is Create configuration in the UI or load a JSON/YAML team definition → explicitly configure Roles, prompt paths, members, Profiles and Orchestrator in the editor → Apply → work through native conversations. Apply creates or reuses idle member sessions without sending tasks. Members proactively organize and send their own key findings or blockers. Orchestrator scheduling uses native Paseo messaging with `notifyOnFinish: false`, independently of Paseo parent/child lifecycle.

Key details:

- Current team definitions use `version: 2`, `workspace`, extensible `roles`, named `members`, `launchSnapshot` and `orchestratorMemberId`. Version 1 definitions are ignored and remain on disk. Do not add compatibility UI, automatic conversion or legacy planner flows. Original planner helper modules remain unregistered; they are outside the product workflow.
- Workspace Load/Export RPCs live in `server/research-team.ts`, with UI in `client/TeamConfigTransfer.tsx`. Load validates before replacing the definition and draft, retains the target Workspace title/existing Team ID, and drops Profile bindings only for changed member launch snapshots. Neither operation changes sessions. Export uses the saved file, supports explicit overwrite and format conversion, and rejects active definition/runtime destinations. Load/Export uses `research.browse-host`, `server/host-files.ts` and `client/HostConfigBrowser.tsx` to browse the current agent host, including readable locations outside the Project. It supports folder navigation, Project/Home/parent shortcuts, filtering and export filename entry. It lists one directory with at most 300 entries. Do not add client-device upload/download or system file dialogs.
- JSON/YAML team files use the same schema. Preserve an existing file path/format on Apply and reconnect; new files default to YAML. File edits do not create or reset sessions. Reload from file explicitly replaces the editor draft. `server/team-config.ts` handles parsing and comment-aware YAML serialization.
- Swarm packages use `.agents/swarms/<name>/swarm.{yaml,yml,json}`. Keep prompt and record paths as written in the definition and resolve them within that package for reads. Apply and Workspace Load preserve the definition path and format. Package Export and Git import are unavailable. Destroy only removes the package definition from inside the package and lists its other files for manual cleanup. Skip storage-path rebasing for a package Team ID change.
- Prompt fields support explicit, on-demand Project directory browsing and multi-select via `research.prompt-files`, `server/prompt-files.ts` and `client/PromptFilePicker.tsx`. This lists one directory, includes hidden folders, skips symlinks and caps results at 300. It must never infer Roles or recursively discover prompt files.
- Match each team to its Workspace by title. Preserve unrelated files when allocating a new definition filename. Discover legacy `.agents/teams/` and `.agents/team.{json,yaml,yml}` alongside swarm definitions and retain existing paths and formats. Resolve existing swarm storage and runtime first, with legacy `paseo-agent-team` roots as fallback.
- Stable labels `paseo-agent-team.team`, `paseo-agent-team.member` and `paseo-agent-team.config` identify sessions and prompt/config fingerprints. The Orchestrator also carries `workspace-agents=orchestrator`.
- Orchestrator member proposals use `shared/member-proposal-v2.ts` for validation and relative estimates, `server/swarm-proposals.ts` for the tool and State records, and `client/MemberProposalReview.tsx` and `server/member-selections.ts` for append-only user selections. Legacy member proposals remain read-only. Optional Role grants use `shared/swarm-grants.ts`; enforce them against the current saved Role at every plugin-owned call.
- The Project model guide uses `shared/model-guide.ts`, `server/model-guide.ts` and `client/ModelGuideProposal.tsx`. Version 2 uses field-level evidence with zero-based source indexes and derived confidence. Read v1 values as inferred. Only the review RPC writes `.agents/swarm-knowledge/models.yaml`, preserving comments and checking the baseline under the Project lock. Refuse v1 approvals and keep proposal originals and review records separate. Coverage counts all selectable host models, even when the read tool filters by tags.
- Phase 1 member approval in `server/member-approvals.ts` revalidates the latest selection under the Project lock. `server/generated-layer.ts` verifies the checked-out generated mirror against create-only daemon-home receipts. Keep spec editing and export separate from the additive generated layer. Bind approved launches to the exact selection and grant set, use the normal Apply creation path, and keep generated sessions outside team tools until approval has committed. Native Claude restrictions are best effort.
- `client/MemberLaunchEditor.tsx` edits provider/model/mode/thinking and native feature controls before or after optional Profile selection. Profiles copy settings once; manual edits affect only the member snapshot. Bindings record source provenance, not a launch override. An explicit empty binding detaches a Profile while retaining settings. Catalog refreshes supply choices only.
- Git import uses `client/GitTeamImport.tsx`, `server/git-source.ts`, `server/git-team.ts` and pure `shared/git-team.ts`. Fetch reads a pinned Git object snapshot without checkout/execution. Compare explicit version 2 definitions and their referenced prompts; never infer Roles from directories or copy unrelated research files. Imports are selected per field/file, preserve local identity and unselected settings, reject stale previews and invalid references, and share `research-team.ts`'s Project write queue. Import writes files only; it never applies sessions. Sources expire after 20 minutes or plugin cleanup.
- `shared/team-storage.ts` defines `.agents/paseo-agent-swarm/<teamId>/`, exported as absolute `PASEO_TEAM_STATE_DIR`, with `PASEO_TEAM_PROMPTS_DIR` pointing to its `prompts/` subdirectory. `server/team-environment.ts` injects create-time env and a scoped session-open hook restores it on interactive reopen. Preserve unrelated env and skip history/unrelated sessions. Prompt imports strip a leading source `prompts/` prefix, reject collisions and rewrite config references without altering prompt bodies. `server/prompt-storage.ts` maintains the self-ignored Team store rule; do not modify root ignore rules for these files or move/untrack existing user files automatically.
- Initialize `$PASEO_TEAM_STATE_DIR/PROJECT_STATE.md` from the optional repository `templates/PROJECT_STATE.md` only when absent. Never overwrite working progress, edit source templates, or inject state contents into system prompts/fingerprints. Apply/reopen uses a local Project template or minimal empty state when needed. Do not scan `docs/` or rewrite its references. `server/project-files.ts` supplies guarded file access and exclusive state creation.
- Preserve user-selected provider/model/mode/effort/features. Do not choose automatic modes or replace Profiles. Changed prompt/config fingerprints are pending until explicit per-member reset.
- Read current model/thinking from Paseo session snapshots for display. Keep saved launch parameters distinct from session changes; observing differences must not overwrite either. Default/auto thinking resolution alone is not a manual override. Dashboard refreshes through agent updates and polling.
- Host-local Profile bindings and session IDs live in `.agents/.runtime/paseo-agent-swarm/<teamId>.json`, excluded from git on Apply.
- Team management follows pagination. The generic All agents view's single-page lists remain a known limitation.
- Daemon errors are English. Client UI strings go through `client/i18n.ts` and `shared/messages.ts`.

## Plugin constraints that have bitten this repo

- **Server code must not import `@getpaseo/client`, even with `import type`.** The registry/daemon build rejects it (`paseo-plugin-server-runtime-boundary`), while local `tsc` passes. Derive types from the plugin SDK instead, for example `type PaseoApi = PluginHandlerContext["paseo"]`. `@getpaseo/client` is fine in `tests/`.
- Client code cannot import `server/` or `node:*`; server code cannot import `client/`. No code modules in the repo root other than the two entries.
- Client UI must use React Native primitives only and take every text color from `theme.colors`. Configuration icons use `client/TeamControls.tsx` with translated accessible names and hover/focus hints. Keep primary Apply/Create actions labelled. Load/Export uses the SDK Modal; use SDK ScrollView/TextInput inside it for compact sheet gestures and keyboard handling.
- **Every new user-facing text must be added to all languages at once.** Add the key to `en` in `shared/messages.ts` and to each other resource there (`ko`, `ja`, `zh`), keeping `{{placeholders}}` and plural suffixes identical; never hard-code UI strings in `client/`. A new language needs its resource in `shared/messages.ts`, registration in `client/i18n.ts`, coverage in `tests/messages.test.ts`, its Command Center search `keywords` in `index.client.tsx` (the one per-language list kept outside `messages.ts`), and the Language sections of README and OVERVIEW. Resource keys are language codes (`zh` is Simplified Chinese); i18next falls back from tags like `zh-CN` or `ja-JP` to them, and to `en` when a language is missing.
- `requirements.paseo` in `paseo-plugin.json` must be raised when adopting newer plugin APIs.

## Publishing

- This repository (`Shaun-Z/paseo-agent-team`) is maintained independently of its original upstream. There is no Paseo registry listing; do not open PRs or issues on `getpaseo/plugins` or the original repository.
- Releases follow `.claude/skills/deploy/SKILL.md`: bump the version, tag, push and create a GitHub release on `Shaun-Z/paseo-agent-team`.
- Users install with `paseo plugin add git:Shaun-Z/paseo-agent-team` (optionally `--ref v<version>`) or from a local checkout with `paseo plugin install "$(pwd)"`. Both use the id `paseo-agent-swarm`, so `paseo plugin remove paseo-agent-swarm` before switching between them. A host that still has the earlier `paseo-agent-team` id installed must remove it first.
- Keep `OVERVIEW.md` factual, with no install instructions, and update it and README "Limitations" when behaviour changes.
