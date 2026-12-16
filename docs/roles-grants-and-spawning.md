# Roles, grants and spawning

What a Role may do, how members spawn other members, and how generated members are promoted. Spawned members need no user approval within the spawn policy. For the dashboard that records spawns see [Dashboard and Swarm feed](dashboard-and-feed.md).

## Role permissions

The swarm panel puts descriptive help for promoting generated members and configuring spawn grants behind information icons.

Open a Role’s **Permissions** in guided creation or the saved swarm editor. **Default** omits `grants`: all configured members can use plugin messaging to all recipients, the Orchestrator can read and propose model-guide updates, and spawning is disabled. **Custom** writes an explicit list, including an empty list when every switch is off. Switching to Custom starts with the Role’s applicable Swarm defaults.

If the Orchestrator shares a Role, confirm that its other members will gain the same model-guide permissions. Toggle permissions individually, or use the **...** menu at **Permissions**, **Swarm**, and **Limits for spawned members** for **Select all** / **Clear all**. Open **Applies to** on a grant to scope message recipients, Project-relative file globs, HTTPS hosts or delegated Paseo provider-tool names (or keep **All members** / **All listed tools** checked). An empty scope leaves the grant unrestricted within its existing enforcement.

Unknown message recipients and invalid scopes block Apply. Workspace grants set a ceiling on what this Role can delegate to spawned members. Configured members retain their provider settings, and the provider determines how much of the requested native restriction it supports. When spawning is allowed and no configured Role can spawn, **Allow the Orchestrator’s Role to spawn** adds the grant to the draft.

**Apply** saves it. Grant-only changes preserve the configured-member fingerprint. Promoted sessions retain their approval and pending-reset checks. Plugin calls check the saved grants; the plugin rechecks the saved Role on every call. An omitted policy keeps the existing defaults, and an empty list denies those operations. After a change to Swarm tool access, the editor lists affected conversations. Use Paseo’s **Reload agent** action once each conversation is idle.

## Spawn policy

A spawn request is started or turned down at once; nothing waits for your approval.

```mermaid
flowchart TD
    req["A member asks to spawn"] --> retry{"Same request this session<br/>already made?"}
    retry -->|Yes| existing["Return the existing member"]
    retry -->|No| valid{"Grant, new IDs and launch<br/>settings are valid?"}
    valid -->|No| error["Error to the requesting member"]
    valid -->|Yes| policy{"Within the spawn policy?<br/>enabled, provider, count, depth, rate"}
    policy -->|No| refused["Refused with reasons,<br/>recorded in the feed"]
    policy -->|Yes| check{"Session starts and passes<br/>the idle check?"}
    check -->|No| failed["Archive it and keep<br/>a failed record"]
    check -->|Yes| done["New member is ready for its task"]
```

In **General**, configure **Members that start members** (the Swarm’s spawn policy). Spawning is allowed by default on every provider, with at most six active generated members and depth two; turn it off or narrow the providers (one switch per provider) and limits there.

Existing host-local hint dismissals still apply to their swarm. The spawn-role guidance reappears when the set of Roles with `swarm.spawn` changes. The spawn warning stays visible while spawning is allowed and no Role has that grant.

A Role with `swarm.spawn` starts a child within its grants immediately, with no user approval, and its prompt encourages spawning when work splits into independent parallel parts, every suitable member is busy, or a specialty is missing. Requests outside the limits or the provider allowlist are refused with the reason.

The Orchestrator and authorized ancestors can terminate generated descendants. **Stop all generated members** (at the end of **Members that start members**) asks first in a dialog naming how many members with a session will stop, turns spawning off first, and then archives the generated sessions deepest first. The Agent dashboard feed records spawning, refused requests and termination.

In **Members that start members**, turn on **Limit spawns** to save a per-Swarm rolling limit in `spawnPolicy.rate`. Set `windowMinutes` (1–1,440) and `maxSpawns` (0–1,000). The panel shows usage for the saved window. Requests over the limit are refused, and the tool reports when another rate slot opens. A maximum of zero refuses every new spawn request. Historical manual approvals and restores are outside the rate count.

Editing the draft does not change the window the server enforces until **Save** (or **Undo changes**).

Provider-native subagents, such as Claude's Agent tool, stay inside one member's session. They are not Swarm members and are outside these limits.

## Generated members

Spawning can create Claude, OpenCode, Pi, Codex, and agy members through Apply. All supported providers are selected by default. If you add a provider after narrowing the allowlist, the editor shows that provider’s native limitations before you confirm. Save applies the revised allowlist. Each spawn checks idle startup before committing and sends no model prompt; the parent then sends the new member its task. The saved definition stays separate from the additive `generated/` layer in the swarm's State.

The generated layer records the spawn request, grants, launch options, and Role prompts. The daemon keeps the authoritative approval outside the checkout and checks the generated files against it before use. A create or startup failure archives that attempt's members and retains a failed record for retry.

Below **Members**, the **Generated members** section lists each generated member as a row (an open row shows saved and current settings). Remove a generated member (it asks in a dialog) to archive its session and descendants while retaining their approval history. Released member and Role IDs can be reused once no active generated member uses them.

Pi and Codex receive messaging on reserved create, with calls gated on the committed receipt. A launch wrap verifies the Codex thread’s observed sandbox, network, and approval policy before the receipt commits. agy opens an ACP session and receives messaging on reload. A creation or startup failure triggers archival of the failed sessions and keeps the failed record for retry. Removing a generated member archives its session and preserves its provenance.

A launch wrap exposes and preapproves the exact Paseo MCP tool list for generated Codex members, and verifies the effective list before the first turn of each thread open. Generated Codex members require `daemon.mcp.injectIntoAgents` for granted Swarm tools. Their Paseo MCP allowlist is derived from `team.message`, `swarm.spawn`, and `swarm.propose`. Approval policy stays `never`. Swarm checks permissions on every call. The launch check compares the exact effective tool list with the grants before any turn and records it in the approval receipt. Spawning rejects `paseo.read` for generated Codex members because Paseo's native provider tools cannot enforce Swarm grant revocation on each call.

The Swarm feed records each new session when a spawned member is restored or re-spawned.

## Promote a generated member

Use **Promote generated members** at the head of **Generated members** to select active generated members and preview their promotion to the Swarm definition in a two-step dialog. Keeping the member ID preserves its session and launch settings until reset. Renaming the member archives the session and the next Apply starts a new one. Rename a shared Role to copy its prompt when another generated member still uses it. A parent with live generated children keeps its ID unless those children are promoted together or terminated first. Promotion retains the original approval history and removes the member from spawn limits.
