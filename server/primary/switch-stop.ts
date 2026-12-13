import { KernelClientError, type KernelV03Connection, type KernelV03Result } from "../kernel-client";
import { EffectsBlocked } from "./attachment";
import { switchOutcome, type FenceRecord, type FenceStore } from "./fence-store";
import { askAsOperator, stopAsOperator } from "./kernel-stop";
import { unanswered, type StopRequest, type StopResult } from "./stop";
import type { StopClick, StopClicks } from "./stop-click";
import type { PrimaryTransition } from "./transition";

type Mode = KernelV03Result<"swarm.mode.get">;
export type SwitchStop =
  /** The kernel ended the members. Their sessions end when the switch or the hand-back is finished. */
  | { state: "stopped"; result: StopResult; sessionsEnd?: "switch" | "handback" }
  /** The switch was cancelled, so Paseo serves the Swarm again. The caller runs the saved click now. */
  | { state: "native" }
  /** The click is saved and continues by itself. `unsaved` means that only this process knows it. */
  | { state: "after_switch" | "after_handback"; unsaved?: true }
  /** Only for Remove: nothing was changed or saved. */
  | { state: "switching" }
  /** Only for a saved click: it belongs to an earlier switch or hand-back, and was removed. */
  | { state: "outdated" };

const attempts = 4;
const retryMs = 250;
/** The kernel's authority or an open switch moved between two requests. Reading again decides. */
const moved = new Set(["not_kernel_primary", "switch_in_progress", "handback_unfinished", "transition_in_progress"]);

/** A committed hand-back that this host has already recorded. This needs no kernel. */
export function recordedHandback(local: FenceRecord): StopClick["waitsFor"] | undefined {
  if (local.phase !== "reconciling" || local.plan.target === "kernel_primary") return;
  const { receipt } = local;
  const handbackId = "offline" in receipt ? receipt.offline.handbackId : receipt.result.handback_id;
  return handbackId ? { kind: "handback", handbackId, modeRevision: receipt.authority.record.mode_revision } : undefined;
}

/** Whether the kernel still names the switch that the click was made for, open, aborted or committed. */
function current({ record, last_transition }: Mode, waitsFor: StopClick["waitsFor"]) {
  if (waitsFor.kind === "handback") return record.authority === "native" && record.mode_revision === waitsFor.modeRevision;
  const { operationId, modeRevision } = waitsFor;
  // A click can come before the switch has its operation ID. The next switch is then the one it was made for.
  const named = (found?: string) => !operationId || found === operationId;
  if (record.authority === "kernel") return record.mode_revision === modeRevision + 1 && named(last_transition?.operation_id);
  return record.mode_revision === modeRevision && (!record.transition || named(record.transition.operation_id));
}

/** Answer from the host's own record that a hand-back has committed. This needs no kernel. */
export async function stopAfterRecordedHandback(local: FenceRecord, clicks: StopClicks, request: StopRequest): Promise<SwitchStop | undefined> {
  const recorded = recordedHandback(local);
  if (!recorded) return;
  if (request.scope !== "stop_all") return { state: "switching" };
  const { saved } = await clicks.save(recorded);
  return { state: "after_handback", ...(!saved && { unsaved: true as const }) };
}

export const waitingFor = (click: StopClick) => ({ state: click.waitsFor.kind === "switch" ? "after_switch" as const : "after_handback" as const });

/**
 * Remove or Stop All while a switch or a hand-back is open. The kernel's answer chooses what happens, never the saved phase
 * alone. Throws `kernel_unavailable` if nothing was changed or saved, and `outcome_unknown` if members may have ended.
 */
export async function stopDuringSwitch({ fence, planner, clicks, connect, log, limitMs }: {
  fence: FenceStore; planner: PrimaryTransition; clicks: StopClicks; connect: () => Promise<KernelV03Connection>;
  log: (line: string) => void; limitMs: number;
}, request: StopRequest, resumed?: StopClick): Promise<SwitchStop> {
  let click = resumed;
  let waiting: Extract<SwitchStop, { state: "after_switch" | "after_handback" }> | undefined =
    resumed && waitingFor(resumed);
  const wait = async (waitsFor: StopClick["waitsFor"]) => {
    // A saved click keeps its identity. Only a new one follows what the kernel names now.
    if (!resumed) {
      const { click: next, saved } = await clicks.save(waitsFor);
      click = next;
      waiting = { ...waitingFor(next), ...(!saved && { unsaved: true as const }) };
    }
    return waiting!;
  };

  for (let attempt = 0; attempt < attempts; attempt++) {
    if (attempt) await new Promise(resolve => setTimeout(resolve, retryMs));
    const local = await fence.inspect();
    const answer = !resumed && await stopAfterRecordedHandback(local, clicks, request);
    if (answer) return answer;

    let connection: KernelV03Connection, mode: Mode;
    try {
      connection = await connect();
      mode = await connection.request("swarm.mode.get", { swarm_id: fence.scope.swarmId });
    } catch {
      if (attempt + 1 < attempts) continue;
      if (waiting) return waiting;
      throw new EffectsBlocked("kernel_unavailable");
    }
    const { record } = mode;
    if (resumed && !current(mode, resumed.waitsFor)) {
      log(`Swarm ${fence.scope.swarmId}: a saved Stop All belongs to an earlier switch and was dropped.`);
      await clicks.remove(resumed);
      return { state: "outdated" };
    }

    if (record.authority === "kernel") {
      try {
        // The click's own operation ID: after a crash, the repeat returns the first result and ends no later member.
        const result = click ? await askAsOperator(fence, connect, request, limitMs)(`stop:${click.clickId}`)
          : await stopAsOperator(fence, connect, request, limitMs);
        const done = click ?? (request.scope === "stop_all" ? await clicks.read().catch(() => undefined) : undefined);
        if (done) await clicks.remove(done);
        return { state: "stopped", result, ...(record.transition ? { sessionsEnd: "handback" as const }
          : local.phase !== "stable" && { sessionsEnd: "switch" as const }) };
      } catch (error) {
        const reason = error instanceof EffectsBlocked || error instanceof KernelClientError ? error.reason : undefined;
        if (reason && moved.has(reason)) continue;
        // The saved click stays, and the next wake asks again.
        if (reason !== "outcome_unknown" && waiting) return waiting;
        throw error;
      }
    }

    const back = local.mode === "kernel_primary" || switchOutcome(mode, local)?.kind === "downgraded";
    if (request.scope !== "stop_all") return { state: "switching" };
    if (resumed?.waitsFor.kind === "handback" && !back && "plan" in local) {
      log(`Swarm ${fence.scope.swarmId}: a saved Stop All belongs to an earlier hand-back and was dropped.`);
      await clicks.remove(resumed);
      return { state: "outdated" };
    }
    if (back) {
      if (!mode.last_handback) throw new EffectsBlocked("transition_changed");
      return wait({ kind: "handback", handbackId: mode.last_handback.handback_id, modeRevision: record.mode_revision });
    }

    // The switch has not committed. Save the click first, because a crash after the abort would lose it.
    await wait({ kind: "switch", modeRevision: record.mode_revision, ...("plan" in local && { operationId: local.plan.operationId }) });
    try {
      const foreign = local.phase !== "stable" && local.binding?.operatorId !== connection.session.principal.id;
      if (foreign) {
        if ((await planner.takeOver(connection, local.revision)).phase === "reconciling") continue;
      } else {
        if (record.transition) await planner.abort(connection, local.revision, "Stop All");
        await planner.cancel(connection, local.revision);
      }
      return { state: "native" };
    } catch (error) {
      // The commit may have been first, the answer may be lost, or a native effect still runs. The kernel decides again.
      if (attempt + 1 === attempts) log(`Swarm ${fence.scope.swarmId}: the switch is not cancelled yet (${
        error instanceof EffectsBlocked ? error.reason : error instanceof KernelClientError && !unanswered.has(error.code) ? error.code : "no answer"})`);
    }
  }
  if (waiting) return waiting;
  throw new EffectsBlocked("kernel_unavailable");
}
