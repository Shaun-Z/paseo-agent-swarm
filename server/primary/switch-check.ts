import { realpath } from "node:fs/promises";
import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import { MEMBER_LABEL } from "../../shared/research-team";
import { switchRefusals, type SwitchCheck, type SwitchReason, type SwitchRefusal } from "../../shared/kernel-rpc";
import { effectiveGenerated, generatedApprovalState } from "../generated-layer";
import { generatedAgentsByReceipt } from "../generated-members";
import { KernelClientError, type KernelV03Connection, type KernelV03Result } from "../kernel-client";
import { isWaiting, openMessageOutbox } from "../provider-queue";
import { openMoves } from "../member-moves";
import { openOutages } from "../member-outage";
import { backupsInUse } from "../team-runtime";
import { readResearchRuntime, researchContext } from "../research-team";
import { sessionsWithBackgroundWork } from "../session-sync";
import { readConfirmation } from "../shadow/confirmation";
import type { ShadowPaths } from "../shadow/paths";
import { livePolicyProjection } from "../shadow/policy";
import { projectOf } from "../team-directory";
import { CredentialRejected, EffectsBlocked } from "./attachment";
import { contentDigest } from "./content-bundles";
import { NativeNotReady, readMovedWorkspace, type EnrolmentPorts } from "./enrolment";
import type { ControlIndex, Enrolment } from "../shadow/control-store";
import { assertNativeSeq, assertSpawnPolicy, SpawnPolicyRefused } from "./transition";
import { KernelHomeChanged } from "./unavailable";

type Api = PluginHandlerContext["paseo"];

/** What the user sees beside the reasons. */
export type SwitchDetails = Omit<SwitchCheck, "reasons" | "digest">;

/** What the kernel holds for one Swarm (SPEC §14.4 and §14.6). Members are counted, because lowering a setting ends nobody. */
const limits = { generated: 256, depth: 16, others: 512 } as const;

const known = (reason: unknown): reason is SwitchRefusal => switchRefusals.includes(reason as SwitchRefusal);

/**
 * Who repeats each reason when a switch begins. The type makes a new reason name its place.
 * - `review`: `checkNativeSide`, run again inside `exclusive`
 * - `policy`: begin compares the file with the kernel's policy
 * - `authority`: the plan and the kernel compare the mode and every revision
 * - `access`: the fence, the settings and the connection are checked before a transition gets its work
 * - `gate`: every transition step waits for the effect record
 */
export const repeatedBy = {
  placement_unverified: "review", placement_changed: "review", placement_claimed: "review", native_unverified: "review",
  member_without_session: "review", member_on_backup: "review", member_without_parent: "review", spawn_unfinished: "review", too_many_members: "review", update_pending: "review",
  settings_changed: "review", spawn_policy_limit: "review", message_numbers_unreadable: "review", message_numbers_exhausted: "review",
  baseline_missing: "review", comparison_missing: "review", comparison_unconfirmed: "review", comparison_differs: "review",
  comparison_incomplete: "review",
  definition_changed: "policy", spawn_policy_outdated: "policy",
  transition_in_progress: "authority", authority_changed: "authority",
  kernel_home_not_configured: "access", kernel_configuration_invalid: "access", unsupported_platform: "access", credential_rejected: "access",
  foreign_operator: "access", kernel_unavailable: "access", unsupported_version: "access", node_mismatch: "access",
  enrolment_missing: "access", fence_untrusted: "access", kernel_home_changed: "access", stop_unfinished: "access",
  pending_effect: "gate",
} as const satisfies Record<SwitchRefusal, string>;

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
      else if (error instanceof KernelHomeChanged) this.add("kernel_home_changed", { home: error.home });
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
  const { active, history } = await generatedApprovalState(root, projectId, own.team, workspaceId);
  const { launch } = effectiveGenerated(own.team, active);
  const runtime = await readResearchRuntime(root, own.team.id);
  const bound = new Map(runtime?.members.map(member => [member.id, member.agentId]));
  const { policy } = await livePolicyProjection(own.team, { id: projectId, root }, workspaceId, paseo);
  const parented = new Set(policy.members.filter(member => member.parent_member_id).map(member => member.member_id));
  const live = (await Promise.all([...launch].map(async ([memberId, { parent }]) => {
    const agentId = bound.get(memberId);
    const agent = agentId ? (await paseo.agents.ref(agentId).refresh())?.agent : undefined;
    return agent && !agent.archivedAt ? [{ memberId, depth: parent?.depth ?? 0 }] : [];
  }))).flat();
  // A spawn that stopped halfway can leave a session that no approval covers. The kernel would not import it, and Stop All does not end it.
  const open = history.filter(entry => entry.status !== "approved" && entry.intent.workspaceId === workspaceId && entry.sessions.size);
  const unfinished = open.length ? [...(await generatedAgentsByReceipt(paseo, open)).values()].flat().filter(agent => !agent.archivedAt)
    .map(agent => agent.labels[MEMBER_LABEL]!) : [];
  const scope = { root, projectId, workspaceId, teamId: own.team.id };
  const [outbox, outages] = await Promise.all([openMessageOutbox(scope), openOutages(scope)]);
  // Also while the member may be tested: one message can go out then, and the next one waits for the end of that turn.
  const out = (memberId: string, agentId: string) => outages.find(memberId)?.agentId === agentId;
  return { live, unfinished: [...new Set(unfinished)], orphans: live.filter(({ memberId }) => !parented.has(memberId)).map(({ memberId }) => memberId), others: own.team.members.length,
    waiting: outbox.items.filter(isWaiting).map(({ message }) =>
      ({ seq: message.seq, from: message.fromMemberId, to: message.toMemberId, summary: message.summary,
        ...(out(message.toMemberId, message.toAgentId) && { out: true as const }) })),
    sessions: await sessionsWithBackgroundWork(paseo, runtime?.members ?? []) };
}

/**
 * Members that the user can switch back. If Load or an edit has removed the backup from the definition, there is nothing to switch back
 * to: then the comparison with the saved launch decides, and its text names Apply.
 */
async function membersOnBackup(paseo: Api, { projectId, workspaceId, teamId, definition }: Readonly<Enrolment>) {
  const project = await projectOf(paseo, { projectId }), root = await realpath(project.root);
  const { own } = await researchContext({ workspaceId }, paseo, { ...project, root });
  if (!own || own.file !== definition) throw new Error("The saved Swarm does not match its enrolment.");
  const { open } = await openMoves({ root, projectId, workspaceId, teamId });
  return [...new Set([...backupsInUse(own.team, await readResearchRuntime(root, teamId)).members, ...open.map(({ memberId }) => memberId)])];
}

/** Everything that this host can tell without the kernel. Reads only, and takes no lock, so the answer can be out of date. */
export async function checkNativeSide(reasons: SwitchReasons, paseo: Api, index: Readonly<ControlIndex>, row: Readonly<Enrolment>,
  { native, placement }: Pick<EnrolmentPorts, "native" | "placement">, paths: ShadowPaths): Promise<SwitchDetails> {
  const placed = await reasons.run(async () => {
    if (await readMovedWorkspace(placement, index, row)) throw new EffectsBlocked("placement_changed");
  }, "placement_unverified");
  // In another Workspace, every member would look wrong. The placement is the one reason to repair.
  if (placed) await reasons.run(async () => {
    // The kernel would take over the saved launch, but the session runs the backup. An open move counts too.
    const moved = await membersOnBackup(paseo, row);
    if (moved.length) reasons.add("member_on_backup", { members: moved });
    const members = await native.read(row);
    for (const [reason, found] of [
      ["update_pending", members.filter(member => member.pending)],
      ["member_without_session", members.filter(member => member.unbound)],
      ["settings_changed", members.filter(member => !member.unbound && !member.pending && !member.matches && !moved.includes(member.memberId))],
    ] as const) if (found.length) reasons.add(reason, { members: found.map(member => member.memberId) });
  }, "native_unverified");
  let shown: Awaited<ReturnType<typeof generatedMembers>> | undefined;
  if (placed) await reasons.run(async () => {
    const { live, unfinished, orphans, others } = shown = await generatedMembers(paseo, row);
    if (orphans.length) reasons.add("member_without_parent", { members: orphans });
    if (unfinished.length) reasons.add("spawn_unfinished", { members: unfinished });
    const counts = { generated: live.length, depth: Math.max(0, ...live.map(member => member.depth)), others };
    const above = (Object.keys(limits) as (keyof typeof limits)[]).filter(setting => counts[setting] > limits[setting])
      .map(setting => ({ setting, value: counts[setting], limit: limits[setting] }));
    if (above.length) reasons.add("too_many_members", { limits: above });
  }, "native_unverified");
  await reasons.run(async () => { assertSpawnPolicy(row.definition, await native.definition(row)); }, "native_unverified");
  await reasons.run(() => assertNativeSeq(native, row), "message_numbers_unreadable");
  const confirmed = await readConfirmation(paths, row).catch(() => undefined);
  if (!row.baselineTrusted) reasons.add("baseline_missing");
  // A window belongs to the baseline that was trusted when it opened. A new baseline opens another one.
  else if (row.mode !== "shadow" || !row.window) reasons.add("comparison_missing");
  else if (!confirmed) reasons.add("comparison_unconfirmed");
  else {
    const open = confirmed.unpaired.filter(operation => !confirmed.accepted.includes(operation));
    if (confirmed.differences.length) reasons.add("comparison_differs", { operations: confirmed.differences });
    if (open.length) reasons.add("comparison_incomplete", { operations: open });
  }
  return { waiting: shown?.waiting ?? [], sessions: shown?.sessions ?? [],
    ...(confirmed && { confirmation: { confirmedAt: confirmed.confirmedAt, accepted: confirmed.accepted } }) };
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
