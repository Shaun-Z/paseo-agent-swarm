import { lstat, realpath } from "node:fs/promises";
import { join } from "node:path";
import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import { lastRun, type HandbackDetails, type KernelState, type LastRun, type SwitchCheck, type WaitingReload } from "../../shared/kernel-rpc";
import { readKernelFeed } from "../kernel-feed";
import { KernelClientError, type KernelV03Connection } from "../kernel-client";
import { missing, privateRead, privateWrite } from "../shadow/private-files";
import type { Enrolment } from "../shadow/control-store";
import { projectOf } from "../team-directory";
import { EffectsBlocked } from "./attachment";
import { contentDigest } from "./content-bundles";
import type { FenceStore } from "./fence-store";
import { lastMirrorRecord, type MirrorRecord } from "./mirror-record";
import type { ReloadCause } from "./session-reload";
import { PrimaryUnavailable } from "./unavailable";

type Api = PluginHandlerContext["paseo"];
type Checked = Omit<SwitchCheck & { available: true }, "digest">;

/** What the user agrees to. The number of background commands changes all the time, so only whether there are any counts. */
export const checkDigest = ({ reasons, waiting, confirmation, sessions }: Checked) => contentDigest(JSON.stringify([reasons, waiting.map(({ seq, out }) => out ? [seq, "out"] : seq),
  confirmation ?? null, sessions.map(({ memberId, agentId, backgroundWork }) => [memberId, agentId, backgroundWork === undefined ? null : backgroundWork > 0])]));

export const codeOf = (error: unknown) => error instanceof EffectsBlocked || error instanceof PrimaryUnavailable ? error.reason
  : error instanceof KernelClientError ? error.reason ?? error.code : "failed";

const lastRunPath = (fence: Pick<FenceStore, "directory">) => join(fence.directory, "last-run.json");
const lastRunLimit = 4 * 1024 * 1024;

/** Only for the panel, so a result that cannot be kept never holds up a run. */
export async function saveLastRun(fence: Pick<FenceStore, "directory">, result: LastRun) {
  // Before its first switch, a Swarm has no directory, and an empty one would look like lost evidence.
  if (!await lstat(fence.directory).then(() => true, () => false)) return;
  await privateWrite(lastRunPath(fence), JSON.stringify(lastRun.parse(result)), true);
}

export async function readLastRun(fence: Pick<FenceStore, "directory">): Promise<LastRun | undefined> {
  return privateRead(lastRunPath(fence), lastRunLimit).then(text => lastRun.parse(JSON.parse(text)), error => {
    if (missing(error)) return undefined;
    throw error;
  }).catch(() => undefined);
}

function details({ definition, sessions, lost }: MirrorRecord): HandbackDetails {
  const named = (items: readonly { memberId?: string; agentId?: string; usedBy?: string }[]) => items.map(({ memberId, agentId, usedBy }) =>
    ({ ...(memberId && { memberId }), ...(agentId && { agentId }), ...(usedBy && { usedBy }) }));
  return {
    sessions: { archived: named(sessions.archive), mayStillRun: sessions.mayStillRun.flatMap(({ memberId, agentId, candidates }) =>
      (agentId ? [agentId] : candidates.length ? candidates : [undefined]).map(id => ({ ...(memberId && { memberId }), ...(id && { agentId: id }) }))),
      unexplained: named(sessions.unexplained), inUse: named(sessions.inUse), mislabelled: named(sessions.mislabelled), withoutReceipt: named(sessions.withoutReceipt) },
    spawningStopped: definition.spawningStopped, unpublishedApply: definition.unpublishedApply, reformatted: definition.aliasesWrittenOut, lost,
  };
}

/** The result, with what the hand-back wrote beside it. The kernel's record has no text, so the saved Feed adds the summaries. */
export async function describeLastRun(fence: FenceStore, last: LastRun, row: Pick<Enrolment, "projectId" | "teamId">, paseo: Api): Promise<KernelState["last"]> {
  const mirror = last.state === "returned" ? await lastMirrorRecord(fence).catch(() => undefined) : undefined;
  if (!mirror) return last;
  const ended = mirror.messages ?? [];
  const saved = ended.length ? await projectOf(paseo, { projectId: row.projectId }).then(async ({ root }) =>
    readKernelFeed(await realpath(root), row.teamId, Infinity)).then(({ messages }) => messages, () => []) : [];
  const summaries = new Map(saved.map(({ seq, summary }) => [seq, summary]));
  return { ...last, details: details(mirror), messages: ended.map(({ seq, from, to, uncertain }) =>
    ({ seq, from, to, outcome: uncertain ? "uncertain" as const : "not_sent" as const, ...(summaries.has(seq) && { summary: summaries.get(seq)! }) })) };
}

export const shownReload = ({ memberId, agentId, cause }: { memberId: string; agentId: string; cause: ReloadCause }): WaitingReload =>
  ({ memberId, agentId, cause: cause.cause, ...("count" in cause && { count: cause.count }), ...("own" in cause && { own: cause.own, others: cause.others }) });

/** What the kernel says about the Swarm that this host takes for switched. */
export async function kernelFigures(connection: KernelV03Connection, swarmId: string): Promise<NonNullable<KernelState["kernel"]>> {
  const { record } = await connection.request("swarm.mode.get", { swarm_id: swarmId });
  if (record.authority !== "kernel") return { answers: true, returned: true, confirmedAt: Date.now() };
  const { providers, as_of } = await connection.request("swarm.status", { swarm_id: swarmId });
  const sum = (count: (item: (typeof providers)[number]) => number) => providers.reduce((total, item) => total + count(item), 0);
  return { answers: true, returned: false, confirmedAt: as_of.read_at_ms, waiting: sum(item => item.queued + item.dispatching), uncertain: sum(item => item.uncertain) };
}
