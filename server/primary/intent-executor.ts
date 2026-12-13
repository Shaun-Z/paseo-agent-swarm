import { join } from "node:path";
import { z } from "zod";
import { KernelClientError, type KernelV03Connection, type KernelV03Params, type KernelV03Result } from "../kernel-client";
import { FRAME_MAX, serializeObject } from "../kernel-client/framing";
import { wireV03 } from "../kernel-client/wire-v03";
import { missing, privateRead, privateWrite } from "../shadow/private-files";
import { callIsOver, EffectsBlocked, sessionBindingKey, type DriverAttachment } from "./attachment";
import { contentDigest, type ContentBundles, type PublicationFile } from "./content-bundles";
import type { DrainPermit } from "./drain-permit";
import type { EffectGate, EffectMarker, EffectResolution, NativeClaim, NativeResult } from "./effect-gate";
import type { FenceStore } from "./fence-store";

export type Intent = KernelV03Result<"driver.intents">["intents"][number];
type Session = NonNullable<Intent["expected_session"]>;
type Binding = NonNullable<Intent["binding"]>;
type Placement = NonNullable<Intent["placement"]>;
type IntentState = Intent["state"];
type BindParams = KernelV03Params<"session.bind">;
type ReportParams = KernelV03Params<"driver.intent_report">;

export interface IntentTarget {
  policyRevision: number;
  placementRevision: number;
  projectRef: string;
  workspaceRef?: string;
  /** For an archive, this is the retained binding being archived, even when a new session is current. */
  member?: { id: string; generation?: number; session?: Session; binding?: Binding };
}

export interface NativeIntentCommand {
  readonly intent: Readonly<Intent>;
  readonly requestKey: string;
  readonly fingerprint: string;
  readonly target: Readonly<IntentTarget>;
  readonly launch?: { readonly launch: string; readonly prompt: string };
  readonly files?: readonly Readonly<PublicationFile>[];
}

const ref = z.string().min(1).max(512);
const nativeOutcome = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("bound"), binding: z.strictObject({
    kind: z.literal("paseo"), agent_id: z.string().regex(/^[\x21-\x7e]{1,128}$/),
  }), ready: z.boolean(), evidence: ref }),
  z.strictObject({ kind: z.literal("done"), evidence: ref, placement: z.strictObject({
    project_ref: ref, workspace_ref: ref,
  }).optional() }),
  z.strictObject({ kind: z.literal("refused"), reason: z.string().regex(/^[a-z][a-z0-9_]{0,63}$/), retryable: z.boolean(), evidence: ref }),
  z.strictObject({ kind: z.literal("unknown") }),
]);
export type NativeIntentOutcome = z.infer<typeof nativeOutcome>;
/** `repeatable`: the earlier attempt may have run, and running it again is proven harmless. Only for `archive` and `cleanup`. */
type Lookup = { state: "not_attempted" | "repeatable" | "unknown" } |
  { state: "completed"; fingerprint: string; outcome: NativeIntentOutcome };

export interface NativeIntentAdapter {
  /** Read-only preflight for the exact target, including publication preimages. */
  verify(command: NativeIntentCommand): Promise<boolean>;
  /** Compare the expected native target/preimages at the write boundary. Use requestKey for native idempotency. */
  execute(command: NativeIntentCommand): Promise<NativeIntentOutcome>;
  /** `not_attempted` requires durable proof that the native request key was never dispatched. */
  lookup(requestKey: string): Promise<Lookup>;
  /** For an `archive` or `cleanup` whose outcome is unknown: whether its session has ended. Throws if that cannot be read. */
  ended?(intent: Readonly<Intent>): Promise<string | undefined>;
}

export type IntentExecution =
  | { state: "idle" }
  | { state: "completed" | "refused" | "uncertain" | "paused"; intentId?: string; reason?: string; kernelState?: IntentState; binding?: Binding };

const completion = z.discriminatedUnion("method", [
  z.strictObject({ method: z.literal("session.bind"), params: wireV03["session.bind"].params }),
  z.strictObject({ method: z.literal("driver.intent_report"), params: wireV03["driver.intent_report"].params }),
]);
type Completion = z.infer<typeof completion>;
const receipt = z.strictObject({
  intent: wireV03["driver.intents"].result.shape.intents.element,
  principalId: ref, journalOperation: ref, completion,
});

const receiptName = (operationId: string) => `intent-completion-${contentDigest(operationId).slice(7)}.json`;
export const isCompletionReceipt = (name: string) => /^intent-completion-[0-9a-f]{64}\.json$/.test(name);
export const readCompletionReceipt = async (path: string) => receipt.parse(JSON.parse(await privateRead(path, FRAME_MAX)));

function canonical(value: Record<string, unknown>) {
  return serializeObject(value, FRAME_MAX, true);
}

function immutableIntent({ state: _state, lease_epoch: _lease, outcome_unknown: _unknown, settled_at_ms: _settled,
  reason: _reason, ...identity }: Intent) {
  return canonical(identity);
}

function targetKey(target: IntentTarget) {
  const member = target.member;
  return JSON.stringify([target.policyRevision, target.placementRevision, target.projectRef, target.workspaceRef,
    member?.id, member?.generation, member?.session && sessionBindingKey(member.session), member?.binding?.agent_id]);
}

function bindingIntent(intent: Intent) {
  return intent.kind === "create" || intent.kind === "reset" || intent.kind === "rebind";
}

function archives(intent: Intent) {
  return intent.kind === "archive" || intent.kind === "cleanup";
}

function matchesTarget(intent: Intent, target: IntentTarget) {
  const { member } = target;
  if (intent.member_id !== member?.id || intent.generation !== member?.generation) return false;
  if (intent.expected_session && (!member?.session ||
      sessionBindingKey(intent.expected_session) !== sessionBindingKey(member.session))) return false;
  if (intent.binding && intent.binding.agent_id !== member?.binding?.agent_id) return false;
  if (intent.kind === "create" && member?.session) return false;
  if ((intent.kind === "reset" || intent.kind === "archive" || intent.kind === "rebind") &&
      (!intent.expected_session || !member?.binding)) return false;
  if (bindingIntent(intent) && !member) return false;
  if (intent.kind === "archive" && !intent.binding) return false;
  if (intent.kind === "workspace" && intent.project_ref !== target.projectRef) return false;
  if (intent.kind === "rebind" && !intent.placement) return false;
  return !intent.placement || (intent.placement.project_ref === target.projectRef &&
    (!intent.placement.workspace_ref || intent.placement.workspace_ref === target.workspaceRef));
}

function refusal(error: unknown) {
  if (error instanceof EffectsBlocked) return error.reason;
  if (error instanceof KernelClientError) return error.reason ?? error.code;
  return "intent_unavailable";
}

type IntentPage = KernelV03Result<"intent.list">;
type ListIntents = (params: KernelV03Params<"intent.list">) => Promise<IntentPage>;

export async function* intentPages(filter: Pick<KernelV03Params<"intent.list">, "swarm_id" | "member_id" | "state">, list: ListIntents) {
  const cursors = new Set<string>();
  let cursor: string | undefined;
  for (let page = 0; page < 32; page++) {
    const result = await list({ ...filter, ...(cursor && { cursor }), limit: 200 });
    yield result;
    cursor = result.next_cursor;
    if (!cursor) return;
    if (cursors.has(cursor)) throw new EffectsBlocked("intent_page_cycle");
    cursors.add(cursor);
  }
  throw new EffectsBlocked("intent_page_limit");
}

async function findIntent(intent: Intent, list: ListIntents) {
  for await (const result of intentPages({ swarm_id: intent.swarm_id, ...(intent.member_id && { member_id: intent.member_id }) }, list)) {
    const found = result.intents.find(row => row.intent_id === intent.intent_id);
    if (!found) continue;
    if (immutableIntent(found) !== immutableIntent(intent)) throw new EffectsBlocked("intent_stale");
    return { intent: found, asOf: result.as_of };
  }
}

/**
 * The kernel ended this create, reset or rebind: a termination or a replaced session superseded it, or it expired.
 * Only an attempt that may have run gets a cleanup intent under the same replay key.
 */
export function endedWithoutBind(intent: Intent) {
  return bindingIntent(intent) && intent.state === "failed" && (intent.reason === "superseded" || intent.reason === "expired");
}

/**
 * The kernel closed this exact lease. The state is final, so no completion can follow.
 * The cleanup covers whatever native session this or an earlier attempt left, so `outcome_unknown` does not matter here.
 */
function supersededLease(marker: Readonly<EffectMarker>, live: Intent | undefined) {
  return !!live && endedWithoutBind(live) && live.replay_key === marker.requestKey && live.lease_epoch === marker.leaseEpoch;
}

/** The kernel no longer counts this exact lease as running. An unknown intent proves nothing. */
function released(marker: Readonly<EffectMarker>, live: Intent | undefined) {
  return !!live && (live.state !== "dispatching" || live.lease_epoch !== marker.leaseEpoch);
}

function expectedReportState(params: ReportParams, idempotent: boolean): IntentState {
  if (params.outcome.kind === "done") return "done";
  if (params.outcome.kind === "refused") return params.outcome.retryable ? "pending" : "failed";
  return idempotent ? "pending" : "uncertain";
}

/** Execute one lease at a time. A subsequent call can claim dependents after confirmed completion. */
export class IntentExecutor {
  constructor(readonly fence: FenceStore, private readonly gate: EffectGate, private readonly bundles: ContentBundles,
    private readonly adapter: NativeIntentAdapter, private readonly currentTarget: (intent: Readonly<Intent>) => IntentTarget | undefined) {}

  async runNext(attachment: DriverAttachment, drain?: DrainPermit): Promise<IntentExecution> {
    let intentId: string | undefined;
    let leased: Intent | undefined;
    let started = false;
    try {
      const fence = await this.fence.read();
      if (attachment.swarmId !== fence.scope.swarmId || attachment.nodeId !== fence.scope.nodeId ||
          attachment.kernelHome !== fence.scope.kernelHome || attachment.worker.installation !== fence.scope.installation ||
          (drain ? fence.phase !== "blocking" || fence.revision !== drain.revision : fence.phase !== "stable") ||
          fence.mode !== "kernel_primary" || fence.revisions.mode !== attachment.modeRevision) {
        throw new EffectsBlocked("fence_changed");
      }
      if (await this.gate.pending(this.fence)) throw new EffectsBlocked("pending_effect");
      const { intents } = await attachment.request("driver.intents", { swarm_id: attachment.swarmId, max: 1 });
      const [lease] = intents;
      if (!lease) return { state: "idle" };
      if (intents.length !== 1 || lease.state !== "dispatching" || lease.swarm_id !== attachment.swarmId) {
        throw new EffectsBlocked("invalid_intent_lease");
      }
      const intent = Object.freeze(structuredClone(lease));
      intentId = intent.intent_id;
      leased = intent;
      if (drain && !drain.covers("intent", intentId)) throw new EffectsBlocked("manifest_mismatch");
      if (drain && intent.kind === "workspace" && intent.outcome_unknown &&
          (await this.adapter.lookup(intent.replay_key)).state !== "not_attempted") {
        // An earlier attempt may have run. This drain starts nothing, so there is no local effect to record.
        leased = undefined;
        const { state } = await attachment.request("driver.intent_report", { intent_id: intentId, lease_epoch: intent.lease_epoch,
          outcome: { kind: "uncertain" } });
        if (state !== "uncertain") throw new EffectsBlocked("completion_unconfirmed");
        return { state, intentId, reason: "earlier_outcome_unknown", kernelState: state };
      }
      const target = this.currentTarget(structuredClone(intent));
      if (!target || !matchesTarget(intent, target)) throw new EffectsBlocked("target_changed");
      const authorizedTarget = structuredClone(target);
      const fingerprint = contentDigest(canonical({ intent: immutableIntent(intent), target: targetKey(authorizedTarget) }));
      const operationId = `${intent.intent_id}:${intent.lease_epoch}`;
      const claim: NativeClaim = {
        kind: "intent", claimId: intentId, operationId, leaseEpoch: intent.lease_epoch, requestKey: intent.replay_key,
        nativeHandle: intent.binding?.agent_id ?? authorizedTarget.member?.binding?.agent_id ?? intent.replay_key,
        expectedBinding: intent.expected_session ? sessionBindingKey(intent.expected_session) : intent.replay_key,
        expiresAt: Math.min(attachment.claimDeadline(lease), drain?.deadline ?? Infinity), fenceRevision: fence.revision,
        controlRevision: this.fence.controlRevision(), placementRevision: authorizedTarget.placementRevision,
      };
      let command: NativeIntentCommand;
      let preparedOutcome: NativeIntentOutcome | undefined;
      let kernelState: IntentState | undefined;
      const executed = await this.gate.run({
        fence: this.fence, attachment, lease, claim, drain,
        isCurrent: () => {
          const current = this.currentTarget(structuredClone(intent));
          return !!current && matchesTarget(intent, current) && targetKey(current) === targetKey(authorizedTarget);
        },
        revalidate: async () => {
          const live = await findIntent(intent, params => attachment.request("intent.list", params));
          if (!live || live.intent.state !== "dispatching" || live.intent.lease_epoch !== intent.lease_epoch ||
              live.intent.outcome_unknown !== intent.outcome_unknown || live.asOf.driver_epoch !== attachment.driverEpoch ||
              live.asOf.mode_revision !== attachment.modeRevision || live.asOf.placement_revision !== authorizedTarget.placementRevision ||
              live.asOf.policy_revision !== authorizedTarget.policyRevision) throw new EffectsBlocked("intent_stale");
        },
        prepare: async () => {
          if (drain && intent.kind === "workspace") {
            // Its completion would raise the placement revision, and the kernel would then refuse every commit.
            preparedOutcome = await this.#decline(intent, "switch_in_progress");
            return;
          }
          try {
            command = { intent, requestKey: intent.replay_key, fingerprint, target: authorizedTarget, ...await this.#content(intent) };
          } catch {
            preparedOutcome = await this.#decline(intent, "bundle_unavailable");
            return;
          }
          if (!await this.adapter.verify(structuredClone(command))) {
            preparedOutcome = await this.#decline(intent, "native_precondition_changed");
            return;
          }
          if (intent.outcome_unknown) {
            const evidence = await this.adapter.lookup(intent.replay_key);
            if (evidence.state === "completed" && evidence.fingerprint === fingerprint) {
              preparedOutcome = nativeOutcome.parse(evidence.outcome);
            } else if (evidence.state !== "not_attempted" && !(evidence.state === "repeatable" && archives(intent))) {
              preparedOutcome = { kind: "unknown" };
            }
          }
        },
        invoke: async (): Promise<NativeResult<{ outcome: NativeIntentOutcome; completion: Completion }>> => {
          started = true;
          let outcome = preparedOutcome ?? await this.#invoke(command!);
          let next = this.#completion(intent, operationId, outcome);
          if (!next) {
            outcome = { kind: "unknown" };
            next = this.#completion(intent, operationId, outcome)!;
          }
          if (outcome.kind === "unknown") return { outcome: "unknown", value: { outcome, completion: next } };
          // Save the exact request before attempting kernel completion, even if the socket is gone.
          await privateWrite(this.#receiptPath(operationId), JSON.stringify(receipt.parse({
            intent, principalId: attachment.principalId, journalOperation: operationId, completion: next,
          })), false);
          return {
            outcome: outcome.kind === "refused" ? "refused" : "accepted",
            value: { outcome, completion: next }, evidence: outcome.evidence,
          };
        },
        report: async ({ value: { completion } }, original) => {
          if (completion.method === "session.bind") {
            await original.request("session.bind", completion.params);
            kernelState = "done";
          } else {
            const { state } = await original.request("driver.intent_report", completion.params);
            if (state !== expectedReportState(completion.params, original.idempotentLifecycle)) {
              throw new EffectsBlocked("completion_unconfirmed");
            }
            kernelState = state;
          }
        },
      });
      if (executed.outcome.kind === "unknown") return { state: "paused", intentId, reason: "outcome_unknown", kernelState };
      if (executed.outcome.kind === "refused") return { state: "refused", intentId, reason: executed.outcome.reason, kernelState };
      return { state: "completed", intentId, kernelState,
        ...(executed.outcome.kind === "bound" && { binding: executed.outcome.binding }) };
    } catch (error) {
      if (drain && leased && !started && !await this.gate.pending(this.fence).catch(() => true)) {
        // Nothing ran. Return the lease so that it does not lapse into an uncertain outcome. A missing marker alone would
        // not prove that: the gate removes the marker of a finished effect and can still fail after that.
        await attachment.request("driver.intent_report", { intent_id: leased.intent_id, lease_epoch: leased.lease_epoch,
          outcome: { kind: "refused", retryable: true, reason: "not_attempted" } }).catch(() => {});
      }
      return { state: "paused", ...(intentId && { intentId }), reason: refusal(error) };
    }
  }

  /** Recover only a completion that the kernel committed or can never accept. No native effect or completion is replayed here. */
  async recover(connection: KernelV03Connection) {
    if (connection.signal.aborted || connection.session.version !== "0.3" || connection.session.principal.kind !== "driver" ||
        connection.session.nodeId !== this.fence.scope.nodeId || connection.kernelHome !== this.fence.scope.kernelHome) return false;
    try {
      return await this.gate.recoverCompletion(this.fence, async (marker, recorded) => {
        if (marker.kind !== "intent") return false;
        const data = await readCompletionReceipt(this.#receiptPath(marker.operationId)).catch(error => {
          if (missing(error)) return undefined;
          throw error;
        });
        if (!data || data.principalId !== connection.session.principal.id || data.journalOperation !== marker.operationId ||
            data.intent.swarm_id !== marker.swarmId || data.intent.intent_id !== marker.claimId ||
            data.intent.lease_epoch !== marker.leaseEpoch || data.intent.replay_key !== marker.requestKey) return false;
        const { completion } = data;
        if (completion.method === "session.bind") {
          if (!bindingIntent(data.intent) || recorded.outcome !== "accepted" || completion.params.operation_id !== marker.operationId ||
              completion.params.swarm_id !== marker.swarmId || completion.params.intent_id !== marker.claimId ||
              completion.params.member_id !== data.intent.member_id) return false;
          const found = await connection.request("operation.lookup", { method: "session.bind", operation_id: marker.operationId });
          if (found.status === "absent") {
            const live = await findIntent(data.intent, params => connection.request("intent.list", params));
            return !connection.signal.aborted && supersededLease(marker, live?.intent);
          }
          return !connection.signal.aborted && found.status === "committed" &&
            found.params_digest === contentDigest(canonical(completion)) &&
            wireV03["session.bind"].result.safeParse(found.result).success;
        }
        if (completion.params.intent_id !== marker.claimId || completion.params.lease_epoch !== marker.leaseEpoch ||
            (completion.params.outcome.kind !== "done" && completion.params.outcome.kind !== "refused")) return false;
        const live = await findIntent(data.intent, params => connection.request("intent.list", params));
        const state = completion.params.outcome.kind === "done" && recorded.outcome === "accepted" ? "done"
          : completion.params.outcome.kind === "refused" && recorded.outcome === "refused"
            ? (completion.params.outcome.retryable ? "pending" : "failed") : undefined;
        // A refused create or reset left no session, so only the closed lease has to be proved.
        if (recorded.outcome === "refused" && supersededLease(marker, live?.intent)) return !connection.signal.aborted;
        // A lapsed or newer lease cannot be treated as our receipt.
        if (!state || live?.intent.lease_epoch !== marker.leaseEpoch || live.intent.state !== state ||
            (state === "failed" && live.intent.reason !== undefined) || (state === "pending" && live.intent.outcome_unknown)) return false;
        if (data.intent.kind === "workspace" && completion.params.outcome.kind === "done") {
          const expected = completion.params.outcome.placement;
          const { record } = await connection.request("swarm.mode.get", { swarm_id: marker.swarmId });
          if (!expected || record.placement?.project_ref !== expected.project_ref ||
              record.placement.workspace_ref !== expected.workspace_ref) return false;
        }
        return !connection.signal.aborted;
      });
    } catch { return false; }
  }

  /**
   * Let go of an intent that `recover` cannot finish, so that it does not stop the Swarm for good. A report needs the
   * attachment that leased the intent, so after a reconnect only `driver.reconcile` can still deliver a saved outcome.
   * Only an `archive` or a `cleanup` may go with an open question, because running it again is harmless. A session that a
   * `create`, `reset` or `rebind` may have started has no other record than this marker, so it waits for the bind.
   */
  async settleEnded(attachment: DriverAttachment): Promise<boolean> {
    const pending = await this.gate.pending(this.fence);
    if (!pending) return true;
    if (pending.kind !== "intent") return false;
    if (!await this.gate.hasPendingResolution(this.fence, pending)) {
      const decided = await this.gate.decidePending(this.fence, pending.journalId, marker => this.#decide(marker, attachment));
      if (!decided) return false;
    }
    return this.gate.resumeResolution(this.fence, pending.journalId, async (marker, decision) => {
      if (!await callIsOver(marker, attachment)) return false;
      const live = await this.#live(marker, attachment);
      const evidence = live && archives(live) && (decision.source === "native" ? "done" : await this.#evidence(marker));
      if (!evidence) return released(marker, live);
      // The reply does not name intents, and the kernel ignores evidence that comes too late, so the list decides.
      await attachment.request("driver.reconcile", { sessions: [], deliveries: [],
        intents: [{ intent_id: marker.claimId, lease_epoch: marker.leaseEpoch, evidence }] });
      return released(marker, await this.#live(marker, attachment));
    });
  }

  async #decide(marker: Readonly<EffectMarker>, attachment: DriverAttachment): Promise<EffectResolution | undefined> {
    const live = await this.#live(marker, attachment);
    if (!released(marker, live) || !await callIsOver(marker, attachment)) return;
    const held: EffectResolution = { source: "kernel", disposition: "uncertain", evidence: `kernel_${live!.state}` };
    if (!archives(live!)) {
      // Only the bind of exactly this lease can have completed it.
      return bindingIntent(live!) && live!.state === "done" && live!.lease_epoch === marker.leaseEpoch
        ? { source: "native", disposition: "accepted", evidence: "kernel_done" } : undefined;
    }
    const saved = await this.gate.savedOutcome(this.fence, marker);
    if (saved && saved !== "unknown") return held;
    if (!this.adapter.ended) return;
    const evidence = await this.adapter.ended(live!);
    return evidence ? { source: "native", disposition: "accepted", evidence } : held;
  }

  /** What the saved outcome lets the kernel close. A refusal that can pass leaves the decision to the human. */
  async #evidence(marker: Readonly<EffectMarker>) {
    const saved = await this.gate.savedOutcome(this.fence, marker);
    if (saved === "accepted") return "done" as const;
    if (saved !== "refused") return;
    const { completion: { method, params } } = await readCompletionReceipt(this.#receiptPath(marker.operationId));
    return method === "driver.intent_report" && params.outcome.kind === "refused" && !params.outcome.retryable ? "refused" as const : undefined;
  }

  async #live(marker: Readonly<EffectMarker>, attachment: DriverAttachment) {
    for await (const { intents } of intentPages({ swarm_id: marker.swarmId }, params => attachment.request("intent.list", params))) {
      const found = intents.find(row => row.intent_id === marker.claimId);
      if (found) return found.replay_key === marker.requestKey ? found : undefined;
    }
  }

  #receiptPath(operationId: string) {
    return join(this.fence.directory, receiptName(operationId));
  }

  async #invoke(command: NativeIntentCommand): Promise<NativeIntentOutcome> {
    try {
      return nativeOutcome.parse(await this.adapter.execute(structuredClone(command)));
    } catch {
      // An adapter failure can occur after the native request was issued.
      return { kind: "unknown" };
    }
  }

  async #decline(intent: Intent, reason: string): Promise<NativeIntentOutcome> {
    if (intent.outcome_unknown && (await this.adapter.lookup(intent.replay_key)).state !== "not_attempted") {
      return { kind: "unknown" };
    }
    return { kind: "refused", reason, retryable: false, evidence: "local_preflight" };
  }

  async #content(intent: Intent): Promise<Pick<NativeIntentCommand, "launch" | "files">> {
    if (intent.kind === "create" || intent.kind === "reset") {
      if (!intent.launch_digest || !intent.prompt_digest) throw new Error("An intent is missing its approved bundle.");
      const [launch, prompt] = await Promise.all([
        this.bundles.read("launch", intent.launch_digest), this.bundles.read("prompt", intent.prompt_digest),
      ]);
      return { launch: { launch, prompt } };
    }
    if (intent.kind === "publish") {
      if (!intent.publication_digest) throw new Error("An intent is missing its approved publication.");
      return { files: await this.bundles.readPublication(intent.publication_digest) };
    }
    return {};
  }

  #completion(intent: Intent, operationId: string, outcome: NativeIntentOutcome): Completion | undefined {
    if (outcome.kind === "bound") {
      if (!bindingIntent(intent) || !outcome.ready || !intent.member_id) return;
      const params: BindParams = {
        swarm_id: intent.swarm_id, member_id: intent.member_id, binding: outcome.binding,
        operation_id: operationId, intent_id: intent.intent_id,
      };
      return { method: "session.bind", params };
    }
    let report: ReportParams["outcome"];
    if (outcome.kind === "done") {
      if (bindingIntent(intent) || (intent.kind === "workspace") !== (outcome.placement !== undefined) ||
          (outcome.placement && outcome.placement.project_ref !== intent.project_ref)) return;
      report = { kind: "done", ...(outcome.placement && { placement: outcome.placement }) };
    } else if (outcome.kind === "refused") {
      report = { kind: "refused", retryable: outcome.retryable, reason: outcome.reason };
    } else report = { kind: "uncertain" };
    return { method: "driver.intent_report", params: { intent_id: intent.intent_id, lease_epoch: intent.lease_epoch, outcome: report } };
  }
}
