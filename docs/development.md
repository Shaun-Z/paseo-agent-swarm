# Development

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

The opt-in test `PASEO_RESEARCH_E2E=1 npx vitest run tests/research-live.e2e.test.ts` starts real models using Profiles named `Anchor`, `Programmer` and `Mathematician`. `PASEO_RESEARCH_PROFILES` can map those Roles to Profile IDs or names. It tests communication and a single-member reset in a temporary Project, retains sessions for user review and writes `smoke-report.json`. `PASEO_RESEARCH_ARCHIVE=1` explicitly archives the fixture afterwards. A bounded arithmetic probe denied by automatic review may be retried with `PASEO_RESEARCH_PEER_APPROVAL=1` only after the user explicitly authorizes that probe. An early design draft, written in Chinese and not kept current, is in [research-team-design.md](research-team-design.md).

The Rust kernel lives in [swarm-kernel](https://github.com/Shaun-Z/swarm-kernel), with a pinned protocol copy in [`kernel-protocol/protocol/`](../kernel-protocol/protocol/) and [`kernel-protocol/lock.json`](../kernel-protocol/lock.json). For changing the plugin and kernel together (`SWARM_KERNEL_SRC=../swarm-kernel npm test` and `node scripts/kernel.ts sync | check | push-both | test`), see [`kernel-protocol/README.md`](../kernel-protocol/README.md).
