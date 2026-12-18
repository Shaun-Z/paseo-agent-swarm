# Observe a Swarm in shadow mode

Shadow mode is opt-in and Linux only: Paseo keeps delivering messages while a local kernel records and compares the plugin's decisions.

```mermaid
flowchart TD
    subgraph native["Native path, unchanged"]
        plugin["Swarm plugin"] -->|"Prompt"| paseo["Paseo"]
        paseo --> member["Member session"]
    end
    plugin -.->|"Decision metadata"| kernel["Local swarm-kernel:<br/>records and compares"]
    kernel -.->|"Open diagnostics"| report["Comparison windows"]
```

On a Linux Paseo host, open the **Shadow mode** Workspace panel, which is organized into six steps (any step can be opened at any time). Build `swarm-kernel` from [swarm-kernel](https://github.com/Shaun-Z/swarm-kernel) at the commit named in [`kernel-protocol/lock.json`](../kernel-protocol/lock.json) (see [Build and start the kernel](swarm-kernel.md#build-and-start-the-kernel)), enter **Path of the swarm-kernel program** (a protocol 0.2 `swarm-kernel` executable with scoped comparison windows and stage queries, outside the host's Project checkouts) and optionally **SHA-256 of the program (optional)**, choose **Save**, and confirm the path using the step's host-local approval command and **I have run the command**. Each privileged action shows its own approval in the step that asked for it.

On that host, use `<daemon home>/swarm-kernel` for every `swarm-kernel --home` command. Use `principal create --kind operator --token-file <file>` for the Operator, then `principal create --kind observer --operator <operator ID> --token-file <file>` for its Observer. Stage the files as `operator.staged` and `observer.staged` in `<daemon home>/plugin-data/paseo-agent-swarm/kernel-control/credentials/`. Use **Start kernel** and **Activate the tokens** in the panel. For rotation, run `principal rotate --id <principal ID> --token-file <staging file>` and activate the staged credential. The CLI requires a new staging filename.

Choose **Enrol** for the saved Swarm, **Turn on** to enable Shadow (and **Turn Shadow off** in the state card when turning it off), then choose **Apply saved Swarm as baseline**. Use **Open diagnostics** to view comparison windows, paired coverage and gaps (any missing observations appear under **Observations that are missing in the report** above **Confirm the report**). A diagnostics approval lasts up to 15 minutes.

The baseline includes the Swarm's spawn settings. If an earlier plugin version applied your baseline, choose **Apply saved Swarm as baseline** again; until then, the Shadow report shows spawns as incomplete. Messages, spawns and the rest of the Swarm keep working through Paseo. [Very large spawn limits](limitations.md#shadow-mode) cannot be compared at all. Shadow mode reports a member on its backup launch as incomplete and names the cause.

Choose **Stage details** on a report row to inspect the native and kernel decisions, filter by classification or comparison code, or open all recorded stages for one attempt. After Reconnect or Restore changes the Workspace, use **Apply saved Swarm as baseline** from the new Workspace to open a comparison window for that placement.

To switch a Swarm's messages from Paseo to the kernel after a clean Shadow report, see [Switch a Swarm to the kernel](swarm-kernel.md).
