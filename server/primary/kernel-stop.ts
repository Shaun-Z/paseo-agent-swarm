import { KernelClientError, type KernelV03Connection } from "../kernel-client";
import { EffectsBlocked } from "./attachment";
import type { FenceStore } from "./fence-store";
import { stopMembers, unanswered, type StopRequest, type StopResult } from "./stop";
import { StopRequests, type SavedRequest, type SavedStop } from "./stop-requests";

const retryMs = 250;

/**
 * Carry out one request with one saved operation ID, whatever number of clicks, windows and restarts ask for it.
 *
 * `ask` throws `kernel_unavailable` if the kernel certainly did not get the request, and `outcome_unknown` if it may have.
 * Every other error is the kernel's definite answer. Only `outcome_unknown` leaves the operation open.
 */
export async function settleStop(fence: FenceStore, request: SavedRequest, ask: (operationId: string) => Promise<StopResult>,
  stillLive: () => Promise<boolean>, log: (line: string) => void = line => console.info(line)): Promise<StopResult> {
  const requests = new StopRequests(fence);
  const settled = new Set<string>();
  // The kernel's answer counts, whatever happens to the record. The next request settles one that is left over.
  const close = async (saved: SavedStop) => {
    settled.add(saved.operationId);
    await requests.close(saved).catch(error => log(`Swarm ${fence.scope.swarmId}: the record of a settled stop was not removed (${
      (error as NodeJS.ErrnoException).code ?? (error instanceof EffectsBlocked ? error.reason : "unknown")})`));
  };
  const terminated: StopResult["terminated"] = [];
  for (;;) {
    const saved = await requests.open(request, settled);
    let result: StopResult;
    try { result = await ask(saved.operationId); }
    catch (error) {
      const unreached = error instanceof EffectsBlocked && error.reason === "kernel_unavailable";
      // Nothing was sent now, but an earlier attempt may have arrived.
      if (unreached && !saved.first) throw new EffectsBlocked("outcome_unknown");
      if (error instanceof EffectsBlocked && error.reason === "outcome_unknown") throw error;
      // The member has ended since the earlier attempt, in another way.
      const ended = !saved.first && error instanceof KernelClientError && error.code === "not_found";
      if (!ended) {
        await close(saved);
        throw error;
      }
      result = { terminated: [] };
    }
    terminated.push(...result.terminated);
    // The kernel can repeat an old result. Members that started since then are not part of it.
    const again = !saved.first && await stillLive().catch(() => { throw new EffectsBlocked("outcome_unknown"); });
    await close(saved);
    if (!again) return { ...result, terminated };
  }
}

/** Send one operation as the Operator. After a lost answer this repeats the same operation until `limitMs`. */
export function askAsOperator(fence: FenceStore, connect: () => Promise<KernelV03Connection>, request: StopRequest, limitMs: number,
  now = Date.now) {
  return async (operationId: string) => {
    const until = now() + limitMs;
    let mayHaveIt = false;
    for (;;) {
      try {
        const operator = await connect().catch(() => { throw new EffectsBlocked("kernel_unavailable"); });
        if (operator.signal.aborted) throw new EffectsBlocked("kernel_unavailable");
        try { return await stopMembers(fence, operator, request, operationId); }
        catch (error) {
          if (error instanceof KernelClientError && unanswered.has(error.code)) mayHaveIt = true;
          throw error;
        }
      } catch (error) {
        const lost = error instanceof KernelClientError ? unanswered.has(error.code)
          : error instanceof EffectsBlocked && error.reason === "kernel_unavailable";
        if (!lost) throw error;
        if (now() + retryMs >= until) throw new EffectsBlocked(mayHaveIt ? "outcome_unknown" : "kernel_unavailable");
        await new Promise(resolve => setTimeout(resolve, retryMs));
      }
    }
  };
}

/** Stop members as the Operator, with an operation ID that is saved until the answer is known. */
export function stopAsOperator(fence: FenceStore, connect: () => Promise<KernelV03Connection>, request: StopRequest, limitMs: number,
  now = Date.now) {
  return settleStop(fence, request, askAsOperator(fence, connect, request, limitMs, now), async () => {
    const { members } = await (await connect()).request("lineage.get", { swarm_id: fence.scope.swarmId });
    return members.some(member => member.state !== "terminated" && (request.scope === "stop_all" || member.member_id === request.memberId));
  });
}
