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

## Quick start

1. Open the Workspace's **Agent swarm** panel and choose **Create configuration**, or choose **Agent swarms → New swarm** (or **Create swarm** on a project without a swarm) and then **Create configuration**. Follow **Swarm basics → Roles → Members & Orchestrator → Review & Apply**. To start from a file instead, write a swarm definition under `.agents/swarms/` and use **Reload from file** in the **...** menu (see [Swarm definition](docs/swarm-definition.md)).
2. Press **Apply**. Apply creates or reuses independent idle member sessions without sending model tasks. Before Apply, Create configuration only opens a draft and does not write files or create sessions.
3. Open the Orchestrator's conversation and give it a task. It can wake any configured member by sending a native Paseo message. Members can discuss directly with one another and proactively send curated findings or blockers to the Orchestrator.

## Guides

| I want to… | Read |
| --- | --- |
| Create, edit, apply, reset or delete a swarm, or draft one with the Swarm steward | [Configure a swarm](docs/configure-a-swarm.md) |
| Write or share a swarm file, use Load/Export, or find where state is stored | [Swarm definition](docs/swarm-definition.md) |
| Set Role permissions, let members spawn members, or promote generated members | [Roles, grants and spawning](docs/roles-grants-and-spawning.md) |
| Watch a running swarm: Overview, Timeline and Swarm feed | [Dashboard and Swarm feed](docs/dashboard-and-feed.md) |
| Compare and maintain the Project model guide | [Model guide and Proposals](docs/model-guide.md) |
| Import a swarm from a Git repository | [Import from Git](docs/git-import.md) |
| Compare kernel decisions with the native path (Linux, opt-in) | [Shadow mode](docs/shadow-mode.md) |
| Switch a Swarm's messages to the local kernel (Linux, opt-in) | [Swarm kernel](docs/swarm-kernel.md) |
| Know what is not guaranteed | [Known limits and caveats](docs/limitations.md) |
| Work on the plugin | [Development](docs/development.md) |

[`OVERVIEW.md`](OVERVIEW.md) is a factual summary of what the plugin does.

## Language

The UI follows Paseo's app language. English, Korean, Japanese and Simplified Chinese are included. Daemon-side errors are English.

## Limitations

The full list is in [Known limits and caveats](docs/limitations.md). The ones to know first:

- Members can still use Paseo's native `send_agent_prompt`. Plugins cannot hide native tools. Swarm grants apply to the plugin's own tools, native sends bypass the provider concurrency cap, and the Swarm feed reconstructs native sends on a best-effort basis.
- A message marked delivered means Paseo accepted the prompt into its queue.
- Native tool restrictions on generated members are best effort and differ by provider.
- All members share one checkout, and Role prompts do not enforce filesystem isolation.
- Shadow mode is opt-in per Swarm and requires Linux.

## Development

Contributor setup, the development daemon and the test commands are in [Development](docs/development.md).
