# Import and compare a Git repository

The **Import from Git** action (in the **...** menu, or as a button on an empty Swarm panel) is available before and after configuring a swarm, including the project-level creation editor. Enter an HTTPS or SSH Git URL and a branch, tag or commit (default `HEAD`). Git must be installed and authenticated on the current agent host. Fetch resolves one commit without checking out files or running repository scripts, hooks, filters or submodules.

Select a JSON/YAML version 2 swarm definition, such as root `swarm.yaml` or `.agents/swarm.yaml`; conventional paths are listed, and other tracked configuration paths can be entered explicitly. Referenced prompt paths are relative to the repository root.

For example, [Multi-Agent Scientific Research Framework](https://github.com/Shaun-Z/Multi-Agent-Scientific-Research-Framework) provides `team.yaml` and its Role/common prompts.

In the two-step dialog (**Step 1 of 2** for source, **Step 2 of 2** for changes), **Compare configuration** reads the saved local definition and referenced prompt contents. For a new swarm, creation items are selected for review. For an existing swarm, all updates start unselected. Select Role names or prompt paths, member names or Role assignments, individual launch fields (provider, model, mode, thinking, features), common prompt paths, Task brief (`goal`), Orchestrator, and prompt contents independently. Expand each item to see its full local and repository values. Local-only Roles and members can be removed explicitly; unselected entries and local-only prompt files are retained. Dependent Role/member selections must form a valid swarm, and every final prompt reference must exist locally or be selected for import.

**Import selected** saves only selected prompt files and the merged swarm definition, then reloads the editor draft. Existing Swarm ID, Workspace title, definition path and format are retained. New swarms save YAML. Unchanged member launch snapshots keep source Profile bindings; importing different launch parameters removes that member's binding without selecting another Profile. No sessions are started, archived or reset. Review launch settings and use Apply and explicit member reset afterward.

Operations already in progress keep their fetched source until they finish.

Imported prompts go into the resolved prompt directory, which defaults to `.agents/paseo-agent-swarm/<teamId>/prompts/`. A leading repository `prompts/` prefix is removed; other source subdirectories are retained and conflicting destinations are rejected. Common and Role references are rewritten before comparison. For example, `prompts/anchor.md` becomes `.agents/paseo-agent-swarm/research-team/prompts/anchor.md`. The store's self-ignored `.gitignore` excludes its contents without modifying root ignore rules. Existing custom files and unselected references elsewhere are retained.

Comparisons use the fetched commit even if the remote branch moves. If local configuration or compared prompt contents change before import, compare again. Previews expire after 20 minutes or plugin reload, with at most ten fetched sources retained. The import rejects symlink destinations, traversal/reserved prompt paths, case-colliding source paths, source files over 512 KiB, more than 100 prompts, and source bundles over 4 MiB. Only referenced prompts, the swarm definition and the optional `templates/PROJECT_STATE.md` initializer are imported; other repository documents and experiments are left out. Evolving local working state is neither compared to templates nor subject to the source-file size limit.


At the ten-source limit, a fetch evicts the oldest idle source. If all ten are in use, wait for a comparison or import to finish before fetching again.