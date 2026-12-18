# Switch a Swarm to the kernel

The Swarm kernel (`swarm-kernel`) is a standalone Rust daemon that takes over message identity, Role grant checks, routing, delivery state, and the audit ledger for a Swarm while Paseo continues to host the UI and agent sessions. Nothing switches by itself: every Swarm stays on Paseo until you explicitly approve a switch for that Swarm, and agents cannot switch a Swarm.

> [!IMPORTANT]
> **What a switch costs:** While a switch waits for your terminal approval (up to five minutes), the Swarm closes and delivers no messages. Once the kernel is in charge, **Apply**, spawning, **Reset**, and changes to the spawn settings are refused. Hand the Swarm back to Paseo first for those actions.

## Requirements

- **Linux host with local storage:** The kernel runs only on Linux with the plugin's records on a local disk. Other hosts show an unsupported-platform reason. macOS and Windows are not verified.
- **Single device only:** The kernel uses local IPC only. Multi-device swarms are not supported.
- **Operator passphrase (`token+passphrase`):** The Swarm's Operator must have a passphrase set before you choose **Switch to the kernel**. The panel's check does not detect a missing passphrase: if none is set, the Swarm closes, the approval command fails in the terminal, and Paseo stays in charge only after you choose **Cancel the switch** or the five-minute wait expires.
- **Clean Shadow report:** The Swarm must be enrolled in [Shadow mode](shadow-mode.md) and have a confirmed comparison report with no unexplained differences.
- **Size and spawn limits:** The Swarm cannot switch if it has more than 256 live generated members, a spawn chain deeper than 16, or more than 512 configured members, or if its spawn settings exceed 256 generated members or depth 16.
- **No member on backup:** A switch to the kernel is refused while any member is on its backup launch or a backup move is open.

Messages for members that stopped after an error are held only by a kernel version that can hold messages.

For the full list of limits, see [Known limits and caveats](limitations.md#swarm-kernel).

## Observe in Shadow mode first

Enrol the Swarm, enable Shadow mode, and apply a baseline in the **Shadow mode** panel as described in [Observe a Swarm in shadow mode](shadow-mode.md). That setup already creates the kernel folder (`<daemon home>/swarm-kernel`), the `swarm-kernel` binary, and the Operator principal.

Once the Swarm has recorded work without unexplained differences, open the diagnostics report in **Shadow mode** and choose **Confirm the report** to save your confirmation for the **Swarm kernel** panel.

## Build and start the kernel

A Swarm's records belong to the kernel folder it was enrolled with in Shadow mode (`<daemon home>/swarm-kernel`). Use that same kernel folder here; choosing another folder prevents the Swarm from switching.

1. If needed, build `swarm-kernel` from a checkout of [swarm-kernel](https://github.com/Shaun-Z/swarm-kernel) at the commit named in [`kernel-protocol/lock.json`](../kernel-protocol/lock.json) by running `cargo build --release` at its root (the Rust toolchain is pinned by `rust-toolchain.toml` there; the binary is `target/release/swarm-kernel`), and note its SHA-256 digest.
2. Create a Driver principal for the kernel-primary connection in the same kernel folder:

   ```bash
   swarm-kernel --home <kernel-home> principal create --kind driver --operator <operator-id> --token-file <driver-token-file>
   ```

3. Set a passphrase on the Operator in **your own terminal** (never in a terminal inside Paseo, the app, or an agent chat):

   ```bash
   swarm-kernel --home <kernel-home> operator passphrase set --id <operator-id>
   ```

   Keep both the passphrase and the printed recovery code secret.
4. Start the kernel by hand:

   ```bash
   swarm-kernel --home <kernel-home> serve
   ```

5. Open the **Swarm kernel** Workspace panel (also reachable from the **...** menu in **Agent swarms** and **Agent dashboard**) and open **Edit the kernel paths**. It suggests **Kernel folder**, **Kernel binary**, and (if saved in Shadow) **SHA-256 of the binary**; enter **File with the Operator token** and **File with the Driver token** (owner-only `0600` files outside every Project checkout) yourself, then check and save all five values. Switching to the kernel always requires the SHA-256. In Shadow mode it is optional; see [Shadow mode limits](limitations.md#shadow-mode).

## What changes under the kernel

- **Messages:** `team_send_message` routes through the kernel. A message to a busy recipient is sent to Paseo's queue at once.
- **Refused actions:** **Apply**, spawning, **Reset**, and spawn-setting changes are refused until you hand the Swarm back to Paseo.
- **Composer changes:** The model, mode, and thinking of a session can still be changed beside the input field, and an app paused in the middle of an earlier change can still write the old value. The kernel does not control this. Messages and Role permissions are not affected.
- **Native sends:** Paseo's native `send_agent_prompt` still bypasses the kernel and is not recorded in the kernel's ledger.

## Switch to the kernel

The following flow shows how **Swarm kernel** moves a Swarm from Paseo to the kernel.

```mermaid
flowchart TD
    ready["Ready in Swarm kernel"] -->|"Switch to the kernel"| check["Confirm differences, waiting messages,<br/>and background work"]
    check --> close["Swarm closes:<br/>no messages delivered"]
    close --> approve["Run operator approve in your terminal<br/>within 5 minutes"]
    approve -->|"Approved"| commit["Kernel takes charge;<br/>sessions reload once"]
    approve -->|"Timed out or Cancel the switch"| native["Paseo stays in charge"]
```

1. Open **Swarm kernel** and check the state card: it shows who is in charge and the next action, with steps sorted under **The way to the kernel** (extra actions such as **Open the Shadow panel** are in the **...** menu; if refused, follow the listed reasons and choose **Check again**).
2. Choose **Switch to the kernel**. Review and confirm the behaviour differences, the note about changing model, mode, and thinking beside the input field, any waiting native messages (messages that cannot be settled as delivered are listed after the switch and never sent again), any messages that wait for stopped members, and any sessions with background commands:
   - Messages can wait for members that stopped after an error and have not shown yet that they can work again. Choose **Cancel** and wait until those members work again, or turn on **Give up these messages**. A given-up message still goes out if its recipient can take it during the switch. Otherwise it ends and is listed in the result. The dialog lists up to 50 messages and counts the rest.
   - For providers that report background commands, sessions wait until those commands finish unless you choose **End background commands when a session reloads**.
   - For providers that do not report background commands (such as Pi), the panel names those members before the switch and reloads them as soon as they are idle, which ends any running background commands.
3. Choose **Switch to the kernel** in the confirmation dialog to start (or **Cancel** to stay on Paseo). The Swarm closes immediately and refuses new messages.
4. After a short time (often about half a minute) while the Swarm settles, the panel shows the `operator approve` command in a box with **Copy the command**. Run it in your own terminal and enter the Operator passphrase within five minutes, or choose **Cancel the switch** in the panel.
5. Once approved, the kernel takes charge and each bound session reloads once so its instructions point to `team_send_message`.

If you run **Stop All** while a switch is waiting for approval (uncommitted), the switch is cancelled and **Stop All** stops generated members through Paseo, turning automatic spawning off. A new switch is refused while a saved **Stop All** is still unfinished.

## Look after a switched Swarm

- **No automatic fallback:** If the kernel stops answering, the panel reports it and the Swarm waits; Paseo does not take over delivery. Start `swarm-kernel serve` again or hand the Swarm back offline.
- **Daemon restarts:** After a Paseo daemon restart, no retry timer starts on its own. Messages of a switched Swarm wait until an app connects, a session works, or another plugin call arrives; after that, a timer repeats the attempt. They are not lost, though they can expire.
- **Needs your decision:** Uncertain messages, uncertain `archive`/`cleanup` actions, or unresolved earlier actions appear under **Needs your decision**. Uncertain messages and `archive`/`cleanup` actions each require their own terminal approval with the Operator passphrase; decisions from an earlier action need no passphrase (they use a host-local terminal approval, or your click alone when no kernel runs). Nothing there is decided by a timer.
- **Sessions still to reload:** Sessions waiting on a turn, background commands, or an unclear message appear under **Sessions still to reload** until they reload. Their `team_send_message` calls already go through the kernel.
- **Remove and Stop All:** Both end members in the kernel; Paseo archives their sessions later, so some may still appear running briefly with links in the panel. The Swarm feed shows no entry for ended members until hand-back.
- **Ledger growth:** **Details** in the panel shows **The kernel's records on this host** with their size. During the trial nothing is deleted from the ledger, so it only grows; a deletion rule comes later.

## Hand back to Paseo

1. In **Swarm kernel**, choose **Hand back to Paseo** and confirm (or **Cancel** to stay with the kernel). The kernel keeps delivering messages while it waits for your terminal approval. Once approved, the Swarm closes for up to 60 seconds to drain waiting messages. Any messages not delivered by then are listed and never sent again.
   - If messages wait for members that stopped after an error, the dialog lists up to 50 of them and counts the rest. What still waits at the hand-back ends there. You get a notice, and each sending member is told with its next `team_send_message` answer.
   - If that list cannot be read, the dialog says so and you can still hand back. If a message arrives that the dialog did not show, the panel asks again.
   - A stopped member stays marked after the hand-back, so its next messages wait under Paseo.
2. Use **Copy the command** to run the shown `operator approve` command in your own terminal and enter the Operator passphrase, or choose **Cancel the hand-back** in the panel.
3. The plugin drains waiting kernel messages, copies the kernel period's messages to `feed-kernel.jsonl` beside `feed.jsonl` (a display copy, not proof), and returns the Swarm to Paseo.

Sessions are not automatically reloaded on hand-back; any session that is not reopened keeps the kernel wording in its instructions, and its messages work normally. A hand-back can also turn automatic spawning off in the saved definition and reformat YAML aliases. **Stop All** clicked between a hand-back's commit and its finish is saved, runs after **Finish hand-back**, and turns spawning off.

## If the kernel cannot run

If the kernel process is unreachable or cannot start:

1. In **Swarm kernel**, choose **Show the commands**.
2. Stop the kernel process (`status` shows its process ID).
3. Use **Copy the command** for the `prepare` command shown in the panel (no passphrase needed), then for the `downgrade` command shown in the panel (it asks for the Operator passphrase in your own terminal). If `prepare` or `downgrade` refuses because the file exists or the request is old, choose **Prepare again** in the panel and run the new commands.
4. Choose **Finish hand-back** in **Swarm kernel**.

If the Operator was revoked, stop the kernel first, adopt the Swarm with a new Operator in your terminal, start the kernel, settle any pending items in **Needs your decision**, and then hand back normally:

```bash
swarm-kernel --home <kernel-home> swarm adopt --operator <operator-id> --swarm <swarm-id>
```
