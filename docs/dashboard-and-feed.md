# Dashboard and Swarm feed

Where to watch a running swarm. For configuring members see [Configure a swarm](configure-a-swarm.md).

## Agent dashboard

**Agent dashboard** shows activity in the current Workspace's swarm. The header shows how many members are working and how many need you, **Open Orchestrator** (in **...** on a phone and in Feed), and a **...** menu for **Swarm settings**, **Swarm kernel**, and **Shadow mode**. **Overview** shows:

- **Needs you** for members needing attention.
- Member cards in definition order, with **On backup** and **Changes wait for Apply** badges when applicable.
- **Messages** with up to five recent messages, a time-range menu (**1h**, **24h** as default, **7d**, or **All**), and **All messages**.
- **Who talks to whom** with **Open map** to open the full-window constellation map.

Overview uses the same deduplicated swarm ledger and native session history as Feed, so recorded exchanges survive member resets.

Arrows on the map show communication direction, with newer exchanges drawn brighter. Swarm-spawned members with a displayed parent orbit it as small satellites. Their spawn links stay visible across ranges, while their communication links are thinner. Each member can also show up to six tiny provider-native subagent dots and an overflow count.

Running subagents pulse, and finished subagents fade and age out of the selected range. **Open dashboard** and **Swarm settings** switch between panels. A Workspace without a swarm shows **Create configuration** (or, if any swarm file in the Project has an error, *"A swarm file of this Project cannot be used"* with the file path and **Swarm settings** instead).

Each communicating pair has one link. Arrows at both ends show two-way communication.

Tap a member card in **Overview** to open its dialog with status, model, Role, launch, backup details and **Switch back** (when on backup), spawning member (for a spawned member), latest request, and up to 20 native subagents in the selected range. Tap a member on the map to mark its connections and show those same details below the map. **Open chat** opens the native session. **View messages** opens Feed for that member and the selected time range.

Select a message in **Messages** to open the corresponding direction in Feed. Clear the active filter buttons below the Feed toolbar, or clear the range, to see the full exchange. On the full-window map (**Open map**), one finger drags a member or pans the background, and two fingers pan and zoom. The mouse can drag nodes or the background and zoom with the wheel. **Fit** frames all members. Use **Close map**, platform Back, or web Escape to return to **Overview**.

## Swarm feed

**Swarm feed** is a view inside **Agent dashboard** (which opens in the Workspace or the right Explorer sidebar) beside **Overview**. It presents swarm conversations as a chronological Discord/Slack-style feed (**Channel**, **Threads <n>**, **All <n>**). It merges current and archived sessions of configured members with the structured ledger, and is a read-only user view that does not send history into the Orchestrator's conversation. A search field with **Clear search** stays visible, alongside a **Member** menu and a **View** menu (Cozy/Compact and switches for **Orchestrator replies**, **All local replies**, and **System events**). Interactive member sessions receive a launch-only `team_send_message` tool that requires `toMemberId`, `threadId`, a concise `summary`, and optional `replyTo` (`#N`) references, persisting structured records in `.agents/paseo-agent-swarm/<teamId>/feed.jsonl` while delivering via queued native messages. The feed fuses those structured records with causal timeline reconstruction for historical sessions and native `send_agent_prompt` calls, displaying one- or two-line previews (expandable to Markdown, with **Open chat** to open the sender or recipient conversation), clickable cite links that scroll to and highlight the referenced message, and grouped peer threads. Without a swarm, Feed shows **Create configuration**.

Switch between **Overview** and **Swarm feed** in **Agent dashboard** for the same Workspace. Wide containers place the active thread beside the list (with **Close thread**). The feed offers collapsible peer discussion threads.

The tool appends the message with `status: "pending"` before sending. Its result is `accepted` once Paseo accepts the message for the recipient, or `queued` while the message waits in the Swarm outbox for a provider slot. An accepted message may wait for the recipient’s current turn. If the recipient’s last snapshot was running, the result includes a best-effort busy hint. An open message shows **Accepted by Paseo (may wait for the recipient’s current turn)** above its text, and **Queued**, **Expired**, **Delivery unconfirmed**, and **Not delivered** appear as badges. The persisted `delivered` status records acceptance and provides no read receipt. Failed attempts still reserve their message numbers. Replies can cite accepted, legacy, and pending numbers.

A `team_send_message` call ends as accepted, queued or an error, and accepted means only that Paseo took the prompt.

```mermaid
sequenceDiagram
    participant S as Sender
    participant T as team_send_message
    participant F as Swarm feed
    participant P as Paseo
    S->>T: Send a message
    alt A sender, recipient or reference check fails
        T-->>S: Error, nothing sent
    else No limit for the recipient's provider
        T->>F: Record as pending
        T->>P: Hand over the prompt
        alt Paseo takes it
            T->>F: Record as delivered
            T-->>S: accepted
        else Paseo returns an error
            T->>F: Record as failed
            T-->>S: Error, not delivered
        end
    else The provider has a limit
        T->>F: Record as pending
        alt A slot is free, or the recipient is running
            T->>P: Hand over from the outbox
            T-->>S: accepted, or could not be confirmed
        else No free slot
            T-->>S: queued
            Note over T,P: Sent when a slot frees up, or expired
        end
    end
```

When the provider has a limit and Paseo rejects the prompt outright, the message stays queued and is tried again. A queued message expires after 30 minutes by default, or when its recipient can no longer receive it; if a delivery was already attempted, it is marked uncertain instead. Native `send_agent_prompt` calls do not take this path.

## Message delivery limits

In **General** (**Turns at the same time**), set optional per-provider concurrency limits for Swarm messages. A busy recipient keeps its Paseo queue.

## When a member stops after an error

When a turn of a member ends with an error (usage limit, provider overloaded, network error, content refused, sign-in needed, missing runtime, or an unknown error), the plugin records the reason and how long to wait. New `team_send_message` messages to that member then wait, for up to 24 hours after sending or until the message's normal deadline if that is later.

After the wait, one message goes out as a test, and the rest follow after a good turn. Under Paseo the plugin holds the messages; after a plugin reload they move again with the first use of the plugin, such as opening the dashboard or a finished turn. Under the kernel, the kernel holds them if its version can hold messages.

When a member stops, the **Needs you** row in **Agent dashboard** shows the reason, how long the member has stopped, when it can probably work again (or that this is unknown, or to sign in again), how many messages wait, and any planned or sent `"continue"`; a notice also appears in English. `team_send_message` tells the sender that the recipient cannot work and, if known, for how long, never why. If a message expires while waiting, you get a notice and the sending member gets a line with its next `team_send_message` answer.

Do not use the automatic resume (`autoResume`) of the `usage-monitor` plugin beside this feature, whether **Automatic “continue”** is on or off. With the switch on, both would continue the same session. For all caveats and tested scope, see [Known limits and caveats](limitations.md#member-outages).

### Try again

**Try again** sends `"continue"` at once, whether **Automatic “continue”** is on or off and also after the last automatic try, and counts as a try (if the session or its provider is busy, it goes out as soon as they are free).

The button is shown while the member cannot work, and also while it only waits for a test message and none is on its way (for example after its first unknown error). While it waits for a test message, there is no button after a refused content check or if the session was used since the failure.

On a member that stopped on its primary launch, clicking **Try again** stops any automatic switch to its backup for that failure so the primary is tried first until a turn shows the result (*"You asked to try the primary launch again. The automatic switch waits for the result of its next turn."*); the member's next failure makes the conditions count again. There is no time limit: if the member then gets no turn because no message waits and nobody writes to it, it stays on its primary and the automatic switch stays off.

After a refused content check, or if the session was used since the failure, **Try again** works as before and lets one waiting message through as a test. If Paseo refuses **Try again**, the dashboard shows Paseo's text and asks you to reload the session in Paseo and try again; the member stays marked and no held message goes out.

Under the kernel, if the kernel does not confirm the click, the panel reports an error. A failure after the click keeps its own waiting time. If the kernel does not answer, or during a switch or hand-back, the dashboard shows the plugin's last known state without **Try again**.

### Automatic “continue”

**Automatic “continue”** is **off by default**. When enabled in **General** below **Turns at the same time** (see [Edit a swarm](configure-a-swarm.md#edit-a-swarm)), it continues work without asking and uses quota, also at night. It takes effect at once without **Apply**.

| Reason | When | How often per outage |
| --- | --- | --- |
| Usage limit | After the reset time, or after 30 minutes if unknown | Once |
| Network error, provider overloaded | After 1, 5 and 15 minutes | At most 3 times |
| Refused content check, signed out, provider program ended, unknown error | Never; you only get the notice | – |

The `"continue"` prompt tells the member why its last turn stopped, asks it to check what is already done before repeating anything and stop if nothing is left, and states that it comes from the plugin rather than a member or the user. It goes before held messages, which follow after a good turn; once tries are used up, the next waiting message is the test.

Members of one provider start 30 seconds apart, the Orchestrator first, and only when the provider's concurrency limit has a free slot. No `"continue"` is sent if anyone used the session since the failure (any turn or message), if a message waits in the session, or if the member was reset, replaced, terminated, or archived. Turning the switch off cancels any planned `"continue"`.

The **Swarm feed** shows each `"continue"` with the member, reason, and try number. Under the kernel, `"continue"` still goes directly to Paseo and is not a Swarm message.

### Switch to a backup launch

For any configured member with a backup launch (see [Backup launch](configure-a-swarm.md#backup-launch)), **Agent dashboard** shows **Switch to backup** (and **Switch back** once on backup). If **Switch automatically** conditions are set and applied via **Apply** or Steward approval, the plugin also switches the member to its backup automatically when a condition is met:

- **After a failure (`failure`):** `usageLimitOver` switches at once when the usage limit resets later than that time from now; if no reset time is known, it switches once that time has passed since the failure. `signedOutAfter` and `runtimeLostAfter` switch once the member has been signed out or its runtime lost for that time. Other errors (network, provider overloaded, refused content, unknown) never switch automatically.
- **Little quota left (`quota`):** checked after a turn that ended normally; switches when a window of the primary's account has at most `remainingAtMost` percent left and, if `resetsLaterThan` is set, resets later than that time from now. Choose a threshold above what one turn uses: a provider that goes on with paid credits gives no error when a window is empty (see [Limitations](limitations.md)). If several windows meet the condition, the notice and the Feed give the name, percentage, and reset time of the window that resets last, and the card gives only that reset time (or no time if one of them has no known reset time).
  - **Which readings count:** The plugin judges each account by itself; an old reading of another account does not matter. A reading counts when Paseo reports remaining quota for that exact provider, no window's reset time has passed, and either the reading is at most 15 minutes old or Paseo reads that account again by itself (Claude, Codex, Copilot, Cursor, Grok, Kimi, MiniMax, Muse, OMP, OpenCode Go, OpenRouter, Z.ai, read in Paseo 0.19.0 to 0.21.5). For accounts that Paseo reads only when you refresh them there (for example Antigravity), the condition works for at most 15 minutes after each refresh.
  - **When no reading counts:** If no reading counts after a turn, the plugin looks once more about 6 minutes later (unless the member did something in between). If that reading does not count either, **Agent dashboard** shows `"The quota condition of <member> does nothing now"` under **Needs you**, with the reason and a button to the settings. It also appears at once after **Apply** if Paseo gave its usage list and it has no reading that counts for the account (if Paseo gave no list, nothing appears yet until the look after the next turn and the retry about 6 minutes later). The row goes away when a look after a later turn or **Apply** finds a reading that counts. There is no row for a member on its backup, while the kernel serves the Swarm, or while its conditions are not applied; after a plugin start, it can come back only after the next turn or **Apply**. An open dashboard never asks Paseo for usage, and the row gives no notification and no Feed entry.

An automatic switch takes the same path as **Switch to backup** (waiting while the session is busy). Members of one provider account in a Swarm switch at least 30 seconds apart. One failure leads to at most one automatic switch; a quota switch uses up every window that met the condition until that window is read above the threshold or its reset time passes (including a window that meets the condition at the first reading after **Switch back**). A window that still had something left then switches the member once more when nothing is left (0%). If it was already empty when you selected **Switch back**, it does not. The plugin never switches back to the primary launch by itself; choose **Switch back** when ready (a notice states when the primary should work again if the reset time is known).

When you switch to a backup launch (by button or automatically):

- The member keeps its ID, Role, prompts, and grants, and gets a new session.
- The new session receives a handoff file with the end of the old conversation (at most 400 entries and 96 KB, text and tool names only), so the backup's provider receives text that only the primary's provider had seen.
- After a manual switch or a failure switch, the new session gets one `"continue"`, even if **Automatic “continue”** is off (which uses quota). After a quota switch, it gets one only if Paseo still held messages for the old session; otherwise it starts with the next message.
- Messages waiting in the plugin's queue move along. Messages that Paseo already held for the old session are not sent again; they are in the handoff file, and the Feed shows how many there are.
- The old session is archived, and Swarm tools refuse it from the moment of the switch. Shells and subagents that it started do not move. Members that the moved member spawned keep working with it.
- **Switch back** always starts another new session with a handoff file; it does not reopen the old one.

Nothing is switched (by button or automatically) if the session is working, waits for an answer, has background work, or is missing; if the session or launch is no longer the one you saw; if another move of this member is not finished; or while the kernel serves the Swarm or a switch to or from the kernel is open. If the target account is out or low on quota, both buttons ask first (**Switch anyway**).

An automatic switch also does nothing when:

- The member has unapplied changes in the saved definition or prompt files (one notice and one Feed entry; after **Apply**, the plugin checks again; **Switch to backup** still works and starts with the saved prompts).
- The backup's account is out (another member of this Swarm on the same provider is signed out or at its usage limit) or low (at most the member's own `remainingAtMost`, or 10% if it has no quota condition; if the backup's quota cannot be read, the switch still happens); the plugin checks again later.
- Paseo failed three times to create the backup session for this cause. The plugin then gives up for this cause (one notice; **Switch to backup** still works).
- The Swarm is on the kernel (one notice).

The **Swarm feed** shows an automatic switch as *"… was switched to its backup launch automatically"* with the reason or remaining percentage, and records a separate entry with the cause when a member stays for unapplied changes or a backup account that is out or low (giving up after three tries or a Swarm on the kernel gives a notice only). Outage and backup notices are in English only.

## Structured summaries and citations

Structured summaries use one line. Members can cite only structured messages they sent or received. The Swarm ledger supplies the feed's message numbers and explicit citations.

## Agent swarms and All agents

The sidebar's **Agent swarms** screen shows swarm cards and lists projects without a swarm (**Create swarm**). Selecting a card opens the **Agent dashboard** of its Workspace. A card has a **...** menu (**Open swarm settings**, **Agent dashboard**, **Swarm kernel**, and **Delete swarm**), and **Reconnect** when its Workspace was not found.

**All agents** displays native sessions across projects with:

- **All / Working / Awaiting / Idle** filters, a **Density: Normal** menu, a **Show closed** switch, and **Restore hidden** / **Hide closed** buttons.
- **Waiting for its agents** when a subagent works for an idle agent.
- A **...** menu on each card for **Hide from this list** and **Archive conversation** (which asks first before archiving).

Its counts describe agent trees. Configured members without sessions are shown in their swarm's Dashboard.

## Member color and avatar

Each member receives a theme-calibrated circular avatar and color identity (auto-assigned or explicitly selected per member in **Agent swarm**) shared consistently across **Agent swarm**, **Agent dashboard** and **Swarm feed**. Changing a member's color updates its visual identity without resetting its session.
