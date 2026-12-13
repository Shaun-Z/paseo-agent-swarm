import { realpath } from "node:fs/promises";
import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import { switchRefusals, type SwitchCheck, type SwitchReason, type SwitchRefusal } from "../../shared/kernel-rpc";
import { activeGenerated, effectiveGenerated } from "../generated-layer";
import { KernelClientError, type KernelV03Connection, type KernelV03Result } from "../kernel-client";
import { isWaiting, openMessageOutbox } from "../provider-queue";
import { readResearchRuntime, researchContext } from "../research-team";
import { sessionsWithBackgroundWork } from "../session-sync";
import { livePolicyProjection } from "../shadow/policy";
import { projectOf } from "../team-directory";
import { CredentialRejected, EffectsBlocked } from "./attachment";
import { contentDigest } from "./content-bundles";
import { NativeNotReady, readMovedWorkspace, type EnrolmentPorts } from "./enrolment";
import type { ControlIndex, Enrolment } from "../shadow/control-store";
import { assertNativeSeq, assertSpawnPolicy, SpawnPolicyRefused } from "./transition";

type Api = PluginHandlerContext["paseo"];
/** The report that the user has confirmed, for exactly this baseline and window. */
export type ComparisonConfirmation = { windowId: string; baselineDigest: string;
  /** False if the report has the gap `apply_before_window`: the window opened too late to compare the Apply. */
  applyCovered: boolean };

/** What the user sees beside the reasons. */
export type SwitchDetails = Omit<SwitchCheck & { available: true }, "available" | "reasons">;

/** What the kernel holds for one Swarm (SPEC §14.4 and §14.6). Members are counted, because lowering a setting ends nobody. */
const limits = { generated: 256, depth: 16, others: 512 } as const;

const known = (reason: unknown): reason is SwitchRefusal => switchRefusals.includes(reason as SwitchRefusal);

/** One entry for each reason. Only the panel turns it into text. */
export class SwitchReasons {
  readonly found: SwitchReason[] = [];

  add(reason: SwitchRefusal, details: Omit<SwitchReason, "reason"> = {}) {
    // Both credentials can be refused, and each has its own file to repair.
    if (!this.found.some(item => item.reason === reason && item.role === details.role)) this.found.push({ reason, ...details });
  }

  /** Run one check. A check that cannot be completed is a reason too, so it never counts as passed. */
  async run(check: () => Promise<unknown>, otherwise: SwitchRefusal) {
    try {
      await check();
      return true;
    } catch (error) {
      if (error instanceof CredentialRejected) this.add("credential_rejected", { role: error.role });
      else if (error instanceof NativeNotReady) this.add(error.reason as SwitchRefusal, { members: [...error.members] });
      else if (error instanceof SpawnPolicyRefused && error.aboveLimit.length) this.add("spawn_policy_limit", { limits: error.aboveLimit });
      else {
        const reason = error instanceof Error && "reason" in error ? error.reason : undefined;
        this.add(known(reason) ? reason : otherwise);
      }
      return false;
    }
  }
}

/** The generated members whose sessions still run, as the kernel would import them. */
async function generatedMembers(paseo: Api, { projectId, workspaceId, definition }: Readonly<Enrolment>) {
  const project = await projectOf(paseo, { projectId });
  const root = await realpath(project.root);
  const { own } = await researchContext({ workspaceId }, paseo, { ...project, root });
  if (!own || own.file !== definition) throw new Error("The saved Swarm does not match its enrolment.");
  const { launch } = effectiveGenerated(own.team, await activeGenerated(root, projectId, own.team, workspaceId));
  const runtime = await readResearchRuntime(root, own.team.id);
  const bound = new Map(runtime?.members.map(member => [member.id, member.agentId]));
  const { policy } = await livePolicyProjection(own.team, { id: projectId, root }, workspaceId, paseo);
  const parented = new Set(policy.members.filter(member => member.parent_member_id).map(member => member.member_id));
  const live = (await Promise.all([...launch].map(async ([memberId, { parent }]) => {
    const agentId = bound.get(memberId);
    const agent = agentId ? (await paseo.agents.ref(agentId).refresh())?.agent : undefined;
    return agent && !agent.archivedAt ? [{ memberId, depth: parent?.depth ?? 0 }] : [];
  }))).flat();
  const outbox = await openMessageOutbox({ root, projectId, workspaceId, teamId: own.team.id });
  return { live, orphans: live.filter(({ memberId }) => !parented.has(memberId)).map(({ memberId }) => memberId), others: own.team.members.length,
    waiting: outbox.items.filter(isWaiting).map(({ message }) =>
      ({ seq: message.seq, from: message.fromMemberId, to: message.toMemberId, summary: message.summary })),
    sessions: await sessionsWithBackgroundWork(paseo, runtime?.members ?? []) };
}

/** Everything that this host can tell without the kernel. Reads only, and takes no lock, so the answer can be out of date. */
export async function checkNativeSide(reasons: SwitchReasons, paseo: Api, index: Readonly<ControlIndex>, row: Readonly<Enrolment>,
  { native, placement }: Pick<EnrolmentPorts, "native" | "placement">, confirmed?: ComparisonConfirmation): Promise<SwitchDetails> {
  const placed = await reasons.run(async () => {
    if (await readMovedWorkspace(placement, index, row)) throw new EffectsBlocked("placement_changed");
  }, "placement_unverified");
  // In another Workspace, every member would look wrong. The placement is the one reason to repair.
  if (placed) await reasons.run(async () => {
    const members = await native.read(row);
    for (const [reason, found] of [
      ["update_pending", members.filter(member => member.pending)],
      ["member_without_session", members.filter(member => member.unbound)],
      ["settings_changed", members.filter(member => !member.unbound && !member.pending && !member.matches)],
    ] as const) if (found.length) reasons.add(reason, { members: found.map(member => member.memberId) });
  }, "native_unverified");
  let shown: Awaited<ReturnType<typeof generatedMembers>> | undefined;
  if (placed) await reasons.run(async () => {
    const { live, orphans, others } = shown = await generatedMembers(paseo, row);
    if (orphans.length) reasons.add("member_without_parent", { members: orphans });
    const counts = { generated: live.length, depth: Math.max(0, ...live.map(member => member.depth)), others };
    const above = (Object.keys(limits) as (keyof typeof limits)[]).filter(setting => counts[setting] > limits[setting])
      .map(setting => ({ setting, value: counts[setting], limit: limits[setting] }));
    if (above.length) reasons.add("too_many_members", { limits: above });
  }, "native_unverified");
  await reasons.run(async () => { assertSpawnPolicy(row.definition, await native.definition(row)); }, "native_unverified");
  await reasons.run(() => assertNativeSeq(native, row), "message_numbers_unreadable");
  const matching = row.window && confirmed?.windowId === row.window.id && confirmed.baselineDigest === row.baselineDigest;
  if (!row.baselineTrusted) reasons.add("baseline_missing");
  // A window belongs to the baseline that was trusted when it opened. A new baseline opens another one.
  else if (row.mode !== "shadow" || !row.window) reasons.add("comparison_missing");
  else if (!matching) reasons.add("comparison_unconfirmed");
  return { waiting: shown?.waiting ?? [], sessions: shown?.sessions ?? [],
    ...(matching && { confirmation: { applyCovered: confirmed.applyCovered } }) };
}

/** What the kernel must agree to. Begin checks the same under the lock. */
export async function checkKernelSide(reasons: SwitchReasons, connection: KernelV03Connection, row: Readonly<Enrolment>,
  authority: KernelV03Result<"swarm.mode.get">, { native }: Pick<EnrolmentPorts, "native">) {
  if (authority.record.transition) reasons.add("transition_in_progress");
  else if (authority.record.authority !== "native") reasons.add("authority_changed");
  await reasons.run(async () => {
    const accepted = await connection.request("policy.get", { swarm_id: row.swarmId }).catch(error => {
      // The kernel knows the Swarm, but it has never accepted a baseline for it.
      if (error instanceof KernelClientError && error.code === "not_found") return undefined;
      throw error;
    });
    if (!accepted) return reasons.add("baseline_missing");
    const { digest, policy } = accepted;
    const text = await native.definition(row);
    if (contentDigest(text) !== digest) throw new EffectsBlocked("definition_changed");
    assertSpawnPolicy(row.definition, text, policy);
  }, "kernel_unavailable");
}
