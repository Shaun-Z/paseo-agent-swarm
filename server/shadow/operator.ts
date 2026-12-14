import { randomUUID } from "node:crypto";
import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import type { RpcInput, RpcOutput } from "@getpaseo/plugin";
import type { kernelConfirmRpc } from "../../shared/kernel-rpc";
import { judgeReport } from "../../shared/shadow-evidence";
import { shadowReport, shadowScope, shadowStagesRpc, shadowWindowPage, shadowWindowReceipt, type ShadowAction, type shadowCancelRpc, type shadowConsumeRpc, type shadowDiagnosticsRpc, type shadowPrepareRpc, type shadowStateRpc } from "../../shared/shadow-rpc";
import { UnsupportedShadowPlatform } from "../guarded-files";
import { applyResearch, researchContext, type AppliedPlacement } from "../research-team";
import { teamFileErrors } from "../team-directory";
import { projectImportText } from "../project-files";
import { parseTeamConfig } from "../team-config";
import { canonical, PackageResearchTeamSchema, ResearchTeamSchema } from "../../shared/research-team";
import { swarmPackageDirectory } from "../../shared/swarm-paths";
import { identifier } from "../kernel-client/handshake";
import { KernelClientError, type KernelClient } from "../kernel-client";
import { ApprovalStore } from "./approvals";
import { ApprovalEnded, approvalGiven, approvalWaitMs, interruptedApproval, requestApproval, type KernelApproval } from "./kernel-approval";
import type { ControlIndex, Enrolment, NativeScope } from "./control-store";
import { saveConfirmation } from "./confirmation";
import { checkKernelBinary, startKernel } from "./kernel";
import { NativeFenced, protectedEnrolment } from "./native-guard";
import { validateHomes } from "./paths";
import { digest, livePolicyProjection, policyProjection } from "./policy";
import { shadowRuntime, type ShadowRuntime } from "./runtime";

type Api = PluginHandlerContext["paseo"];
type Saved = Awaited<ReturnType<typeof resolveSaved>>;
type Bound = { request: ShadowAction; enrolment?: Enrolment; saved?: Saved; key?: string };
type OperatorOutcome = { outcome: "complete" | "starting" | "pending" | "approval"; viewExpiresAt?: number };
type OperatorAction = OperatorOutcome & { followThrough?: () => Promise<void> };
type Credentials = NonNullable<ControlIndex["credentials"]>;
type Ended = Exclude<ApprovalEnded["reason"], "stopped">;
/** What a request needs to wait for the passphrase. Without it, the kernel's refusal is final. */
type Approval = {
  index: ControlIndex; credentials: Credentials; workspaceId: string;
  /** The wait can be long, so this checks again what the request is about. */
  check(): Promise<void>;
  waiting?(): void;
  approved?(): void;
};

/** Protocol 0.2 gives no reason. For the Operator's own requests, only a missing grant is refused this way. */
const needsApproval = (error: unknown) => error instanceof KernelClientError && error.code === "forbidden";
/** The kernel did not open or close a window, and the same request would fail again. */
const windowRefusals = ["forbidden", "conflict", "invalid_params", "not_found"];
/** The kernel accepts a window that starts at most this long before it opens (SPEC §13). */
const observedFromMs = 600_000;

const usesLivePolicy = (request: ShadowAction) => request.action === "apply" || (request.action === "mode" && request.mode === "shadow");

async function resolveSaved(paseo: Api, workspaceId: string, includeGenerated: boolean) {
  const { workspace, project, own, listing } = await researchContext({ workspaceId }, paseo);
  if (!workspace || !own || teamFileErrors(listing, own.file).length) throw new Error("The Workspace has no valid saved Swarm.");
  const source = await projectImportText(project.root, own.file);
  if (source === null) throw new Error("The saved Swarm disappeared.");
  const team = (swarmPackageDirectory(own.file) ? PackageResearchTeamSchema : ResearchTeamSchema).parse(parseTeamConfig(own.file, source));
  if (canonical(team) !== canonical(own.team)) throw new Error("The saved Swarm changed while preparing the action.");
  return { projectId: project.id, workspaceId: workspace.id, teamId: team.id, file: own.file, team,
    sourceDigest: digest(source), ...(includeGenerated ? await livePolicyProjection(team, project, workspace.id, paseo) : policyProjection(team)) };
}

function checkedEnrolment(runtime: ShadowRuntime, scope: NativeScope, file: string) {
  const enrolment = runtime.control.enrolled(scope);
  if (enrolment && enrolment.definition !== file) throw new Error("The saved Swarm no longer matches its kernel enrolment.");
  return enrolment;
}

/** The kernel owns a protected Swarm. Refuse its mode, baseline and any second enrolment, including a stale approval. */
function assertNotProtected(index: ControlIndex, request: ShadowAction, saved?: Saved) {
  if (!saved || (request.action !== "enrol" && request.action !== "mode" && request.action !== "apply")) return;
  if (protectedEnrolment(index.enrolments, { projectId: saved.projectId, workspaceId: saved.workspaceId, teamId: saved.teamId, definition: saved.file })) {
    throw new NativeFenced("primary_fence");
  }
}

function requireCredentials(index: ControlIndex) {
  if (!index.credentials) throw new Error("Activate the Operator and Observer credentials first.");
  return index.credentials;
}

function requireEnrolment(enrolment?: Enrolment) {
  if (!enrolment) throw new Error("Enrol this Swarm first.");
  return enrolment;
}

class OperatorActions {
  readonly #approvals: ApprovalStore<Bound>;
  #exclusive: Promise<unknown> = Promise.resolve();
  /** Work in the Operator lane, running or queued. */
  #busy = 0;
  /** Baselines that a recovery could not settle, by enrolment key. */
  readonly #unconfirmed = new Map<string, string>();
  /** Why the last recovery of a Swarm failed, by enrolment key. Each reason is logged once, until a recovery works again. */
  readonly #unrecovered = new Map<string, string>();
  /** The Operator lane waits for this one. */
  #waiting?: { id: string; workspaceId: string; method: string; command: string; expiresAt: number; cancel: AbortController };
  /** How the last approval of a Workspace ended, until its next action. */
  readonly #ended = new Map<string, Ended>();
  readonly #reads = new Map<string, KernelApproval>();

  constructor(readonly runtime: ShadowRuntime) { this.#approvals = new ApprovalStore(runtime.control.paths); }

  async prepare({ action: request, commitment }: RpcInput<typeof shadowPrepareRpc>, paseo: Api) {
    // Control initialization protects private paths. Preparation never connects to the kernel.
    const index = await this.runtime.control.initialize(paseo);
    const saved = "workspaceId" in request ? await resolveSaved(paseo, request.workspaceId, usesLivePolicy(request)) : undefined;
    assertNotProtected(index, request, saved);
    const enrolment = saved && checkedEnrolment(this.runtime, saved, saved.file);
    if (request.action === "enrol" && enrolment) throw new Error("The Swarm is already enrolled.");
    if (request.action === "mode" || request.action === "apply" || request.action === "diagnostics") requireEnrolment(enrolment);
    if (request.action === "apply" && enrolment?.mode !== "shadow") throw new Error("Enable shadow mode before applying a baseline.");
    const bound = { request, saved, enrolment, key: request.action === "enrol" ? randomUUID() : undefined };
    const receipt = this.#approvals.prepare(bound, commitment, index.installation, index.revision);
    return { ...receipt, detail: saved ? `${saved.teamId} · ${saved.workspaceId}\n${saved.sourceDigest}` : undefined };
  }

  #serialize<T>(work: () => Promise<T>) {
    this.#busy++;
    const next = this.#exclusive.then(work, work).finally(() => { this.#busy--; });
    this.#exclusive = next;
    return next;
  }

  /** Whether the kernel's answer left this baseline open. */
  unconfirmed({ key, pendingBaseline }: Readonly<Enrolment>) {
    return !!pendingBaseline && this.#unconfirmed.get(key) === pendingBaseline.operationId;
  }

  /** The lane can stay taken for minutes, so a new request does not queue behind a waiting approval. */
  #assertIdle() {
    if (this.#waiting) throw new Error("Another kernel approval is waiting.");
  }

  approval(workspaceId: string) {
    if (this.#waiting) {
      const { workspaceId: owner, cancel: _, ...shown } = this.#waiting;
      return owner === workspaceId ? { state: "waiting" as const, ...shown } : { state: "elsewhere" as const };
    }
    const state = this.#ended.get(workspaceId);
    return state && { state };
  }

  cancel({ workspaceId, id }: RpcInput<typeof shadowCancelRpc>) {
    const waiting = this.#waiting;
    if (waiting?.id !== id || waiting.workspaceId !== workspaceId) return { cancelled: false };
    waiting.cancel.abort();
    return { cancelled: true };
  }

  /**
   * Send a request. If the kernel asks for the passphrase, wait for the approval on the host and send the same request again.
   * `ApprovalEnded` means that the kernel carried out nothing.
   */
  async #approved(client: KernelClient, method: "swarm.register" | "policy.commit" | "shadow.window.open" | "shadow.window.close",
    params: Record<string, unknown>, approval?: Approval) {
    try {
      const result = await client.request(method, params);
      // A repeated request can succeed after an approval whose answer was lost.
      if (approval) this.#ended.delete(approval.workspaceId);
      return result;
    } catch (error) { if (!approval || !needsApproval(error)) throw error; }
    const { index, credentials, workspaceId } = approval;
    const { paths } = this.runtime.control;
    try {
      const request = await requestApproval({ directory: paths.approvals, kernelHome: paths.kernel, binary: index.binary?.path },
        { operator: credentials.operator, kind: "operation", method, params });
      const cancel = new AbortController();
      this.#waiting = { id: randomUUID(), workspaceId, method, command: request.command, expiresAt: request.expiresAt, cancel };
      approval.waiting?.();
      try { await approvalGiven(request, cancel.signal, this.runtime.stopping); }
      catch (error) {
        // After a stop, the file tells the next start that the kernel has nothing.
        if (!(error instanceof ApprovalEnded) || error.reason !== "stopped") await request.discard();
        throw error;
      } finally { this.#waiting = undefined; }
      await request.discard();
      await approval.check();
      approval.approved?.();
    } catch (error) { throw this.#end(workspaceId, error); }
    try {
      const result = await client.request(method, params);
      this.#ended.delete(workspaceId);
      return result;
    } catch (error) {
      const ended = this.#end(workspaceId, error);
      throw needsApproval(error) ? ended : error;
    }
  }

  #end(workspaceId: string, error: unknown) {
    const ended = error instanceof ApprovalEnded ? error : new ApprovalEnded("failed", { cause: error });
    if (ended.reason !== "stopped") this.#ended.set(workspaceId, ended.reason);
    return ended;
  }

  /** The newest index after a wait, if the Operator and the Swarm are still the same. */
  async #latest(paseo: Api, before: ControlIndex, key?: string) {
    const snapshot = await this.runtime.control.refresh(paseo);
    if (snapshot.state !== "ready" || snapshot.index.installation !== before.installation ||
        snapshot.index.credentials?.generation !== before.credentials?.generation) {
      throw new Error("The kernel control state changed during the approval.");
    }
    const row = key === undefined ? undefined : snapshot.index.enrolments.find(row => row.key === key && !row.retired && !row.primaryFence);
    if (key !== undefined && !row) throw new Error("The Swarm enrolment changed during the approval.");
    return { index: snapshot.index, row };
  }

  consume(input: RpcInput<typeof shadowConsumeRpc>, context: PluginHandlerContext) {
    this.#assertIdle();
    return new Promise<OperatorOutcome>((resolve, reject) => {
      let waited: string | undefined;
      void this.#serialize(async () => {
        const { followThrough, ...result } = await this.#consume(input, context, workspaceId => {
          waited = workspaceId;
          resolve({ outcome: "approval" });
        });
        // Return native Apply to its caller. Retain the Operator lane until its authorized kernel work settles.
        resolve(result);
        await followThrough?.();
      }).catch(error => {
        // The caller already has its answer, so the panel reads this from the state.
        if (waited !== undefined) this.#end(waited, error);
        reject(error);
      });
    });
  }

  async #consume({ operationId, continuation }: RpcInput<typeof shadowConsumeRpc>, context: PluginHandlerContext,
    onWaiting: (workspaceId: string) => void): Promise<OperatorAction> {
    const { paseo } = context;
    const store = this.runtime.control, kernel = this.runtime.kernel;
    const snapshot = await store.refresh(paseo);
    if (snapshot.state !== "ready") throw new Error("The kernel control state is unavailable.");
    const index = snapshot.index;
    const { payload, expiresAt } = await this.#approvals.consume(operationId, continuation, index.installation, index.revision);
    const { request, saved, enrolment } = payload;
    if (saved) {
      this.#ended.delete(saved.workspaceId);
      const current = await resolveSaved(paseo, saved.workspaceId, usesLivePolicy(request));
      if (current.projectId !== saved.projectId || current.teamId !== saved.teamId || current.file !== saved.file || current.sourceDigest !== saved.sourceDigest) {
        throw new Error("The saved Swarm changed after preparing the approval.");
      }
      if (current.policyDigest !== saved.policyDigest) throw new Error("The effective Policy changed after preparing the approval.");
    }
    const current = await store.refresh(paseo);
    if (current.state !== "ready" || current.index.installation !== index.installation || current.index.revision !== index.revision) {
      throw new Error("The kernel control revision changed after the host approved this action.");
    }
    assertNotProtected(current.index, request, saved);
    const write = (action: string, edit: (next: ControlIndex) => void, revision = index.revision) => store.update(paseo, revision,
      { id: operationId, action, actor: index.credentials?.operator }, edit);
    if (request.action === "configure") {
      const binary = { path: request.path, sha256: request.sha256 };
      await checkKernelBinary(store.paths, paseo, binary);
      await write("configure", next => { next.binary = binary; });
    } else if (request.action === "start") {
      if (!index.binary) throw new Error("Configure the kernel executable first.");
      await startKernel(store.paths, paseo, index.binary);
      return { outcome: "starting" };
    } else if (request.action === "credentials") {
      await validateHomes(store.paths, paseo);
      const staged = await kernel.stage(index.credentials);
      try { await write("activate_credentials", next => { next.credentials = staged.credentials; }); }
      catch (error) {
        const current = await store.refresh(paseo);
        if (current.state === "ready" && current.index.credentials?.generation !== staged.credentials.generation) {
          await kernel.removeGeneration(staged.credentials.generation);
        }
        throw error;
      }
      await kernel.finalize(staged.staged, index.credentials);
    } else if (request.action === "enrol" && saved && payload.key) {
      const key = payload.key, credentials = requireCredentials(index);
      const locator = digest(`${index.installation}\n${saved.projectId}`);
      let revision = index.revision;
      const approval: Approval = { index, credentials, workspaceId: saved.workspaceId, waiting: () => onWaiting(saved.workspaceId), check: async () => {
        const latest = await this.#latest(paseo, index);
        const now = await resolveSaved(paseo, saved.workspaceId, false);
        if (now.projectId !== saved.projectId || now.teamId !== saved.teamId || now.file !== saved.file || checkedEnrolment(this.runtime, now, now.file)) {
          throw new Error("The saved Swarm changed during the approval.");
        }
        assertNotProtected(latest.index, request, saved);
        revision = latest.index.revision;
      } };
      const result = await kernel.operator(credentials, client =>
        this.#approved(client, "swarm.register", { locator, team_id: key, operation_id: operationId }, approval));
      if (!identifier(result.project_id, "proj") || !identifier(result.swarm_id, "swarm")) throw new Error("The kernel returned an invalid Swarm registration.");
      await write("enrol", next => { next.enrolments.push({ key, projectId: saved.projectId, workspaceId: saved.workspaceId, teamId: saved.teamId,
        definition: saved.file, placementRevision: 0, mode: "off", modeRevision: 0, nodeId: credentials.nodeId,
        kernelProjectId: result.project_id as string, swarmId: result.swarm_id as string, baselineRevision: 0, baselineTrusted: false }); }, revision);
    } else if (request.action === "mode") {
      const item = requireEnrolment(enrolment), credentials = requireCredentials(index);
      await kernel.operator(credentials, async client => {
        await this.#scope(client, item);
        const updated = await write("mode", next => {
          const row = next.enrolments.find(row => row.key === item.key)!;
          row.mode = request.mode;
          row.modeRevision++;
          row.trust = { host: request.host, membersSandboxed: request.membersSandboxed };
          if (request.mode === "shadow" && saved && row.baselineDigest !== saved.policyDigest) row.baselineTrusted = false;
          row.pendingWindow = request.mode === "shadow" ?
            (row.baselineTrusted ? { operationId, open: true, controlRevision: index.revision + 1,
              scope: { project_ref: row.projectId, workspace_ref: row.workspaceId } } : undefined) :
            (row.window ? { operationId, open: false, controlRevision: index.revision + 1 } : undefined);
        });
        await this.#publishWindow(paseo, client, updated, item.key, { credentials, waiting: () => onWaiting(item.workspaceId) }).catch(() => {});
      });
    } else if (request.action === "apply" && saved) {
      const item = requireEnrolment(enrolment), credentials = requireCredentials(index);
      const observedFrom = Date.now();
      let placements: AppliedPlacement[] = [];
      let source: string | undefined;
      await applyResearch({ workspaceId: saved.workspaceId, team: saved.team, bindings: {} }, context,
        { file: saved.file, projectId: saved.projectId, policyDigest: saved.policyDigest, sourceDigest: saved.sourceDigest,
          observePlacement: members => { placements = members; }, observeDefinition: digest => { source = digest; } });
      const appliedAt = Date.now();
      return { outcome: "pending", followThrough: () =>
        this.#commit(paseo, index, item, credentials, saved, operationId, observedFrom, appliedAt, placements, source, expiresAt)
          .catch(error => {
            this.runtime.observer.gap(item, error instanceof ApprovalEnded ? "operator_approval_ended" : "baseline_commit_unconfirmed");
          }) };
    } else if (request.action === "diagnostics") {
      const item = requireEnrolment(enrolment), credentials = requireCredentials(index);
      await kernel.operator(credentials, client => this.#scope(client, item));
      return { outcome: "complete", viewExpiresAt: this.#approvals.grantView(continuation, item.key, credentials.generation) };
    }
    return { outcome: "complete" };
  }

  async #scope(client: KernelClient, item: Enrolment) {
    const session = await client.connect();
    if (session.nodeId !== item.nodeId || !session.scopes.includes(item.swarmId)) throw new Error("The Operator does not control this Swarm.");
  }

  /** With `approval`, this may wait for the passphrase. If that ends without one, the kernel has no such window. */
  async #publishWindow(paseo: Api, client: KernelClient, index: ControlIndex, key: string, approval?: Pick<Approval, "credentials" | "waiting">) {
    const item = index.enrolments.find(row => row.key === key)!, pending = item.pendingWindow;
    if (!pending) return;
    let current = index;
    const gate: Approval | undefined = approval && { ...approval, index, workspaceId: item.workspaceId, check: async () => {
      const latest = await this.#latest(paseo, index, key);
      if (latest.row!.pendingWindow?.operationId !== pending.operationId || latest.row!.workspaceId !== item.workspaceId ||
          (pending.open && latest.row!.baselineTrusted !== item.baselineTrusted)) {
        throw new Error("The Swarm changed during the approval.");
      }
      current = latest.index;
    } };
    let window: Enrolment["window"];
    try {
      if (pending.open) {
        const credentials = requireCredentials(index);
        const scope = pending.scope && shadowScope.parse(pending.scope);
        const { window_id, opened_at } = shadowWindowReceipt.parse(await this.#approved(client, "shadow.window.open", { swarm_id: item.swarmId, observer: credentials.observer,
          operation_id: pending.operationId, policy_revision: item.baselineRevision, control_revision: pending.controlRevision, mode_revision: item.modeRevision,
          trust: { host: item.trust?.host ?? "unknown", members_sandboxed: item.trust?.membersSandboxed ?? false, operator_approved_baseline: item.baselineTrusted },
          ...(pending.observedFrom !== undefined && { observed_from: pending.observedFrom }),
          ...(scope && { scope }),
        }, gate));
        window = { id: window_id, openedAt: opened_at, controlRevision: pending.controlRevision };
      } else if (item.window) {
        await this.#approved(client, "shadow.window.close", { window_id: item.window.id, operation_id: pending.operationId, reason: "shadow_disabled" }, gate);
      }
    } catch (error) {
      if (error instanceof ApprovalEnded && error.reason !== "stopped") {
        const { index: latest, row } = await this.#latest(paseo, index, key);
        if (row!.pendingWindow?.operationId === pending.operationId) await this.#settleWindow(paseo, latest, key, pending.open ? undefined : row!.window);
      }
      throw error;
    }
    return this.#settleWindow(paseo, current, key, window);
  }

  async #settleWindow(paseo: Api, index: ControlIndex, key: string, window: Enrolment["window"]) {
    return this.runtime.control.update(paseo, index.revision, { id: randomUUID(), action: "window_receipt", actor: index.credentials?.operator }, next => {
      const row = next.enrolments.find(row => row.key === key)!;
      row.pendingWindow = undefined;
      row.window = window;
    });
  }

  async #recoverWindow(paseo: Api, client: KernelClient, index: ControlIndex, item: Enrolment) {
    const pending = item.pendingWindow!;
    const receipt = pending.open ? "open_operation_id" : "close_operation_id";
    const cursors = new Set<string>();
    let cursor: string | undefined;
    do {
      let listed: Record<string, unknown>;
      try { listed = await client.request("shadow.windows", { swarm_id: item.swarmId, limit: 50, ...(cursor && { cursor }) }); }
      catch (error) {
        if (!needsApproval(error)) throw error;
        return this.#repeatWindow(paseo, client, index, item);
      }
      const page = shadowWindowPage.parse(listed);
      const found = page.windows.find(row => row[receipt] === pending.operationId);
      if (found) {
        const window = pending.open && found.state === "open"
          ? { id: found.window_id, openedAt: found.opened_at, controlRevision: found.control_revision } : undefined;
        return this.#settleWindow(paseo, index, item.key, window);
      }
      cursor = page.next_cursor;
      if (cursor) {
        if (cursors.has(cursor) || cursors.size >= 64) throw new Error("The kernel window receipt search is incomplete.");
        cursors.add(cursor);
      }
    } while (cursor);
    return this.#settleWindow(paseo, index, item.key, pending.open ? undefined : item.window);
  }

  /** An Operator with a passphrase needs an approval to list the windows, but not to repeat a request that the kernel carried out. */
  async #repeatWindow(paseo: Api, client: KernelClient, index: ControlIndex, item: Enrolment) {
    try {
      const settled = await this.#publishWindow(paseo, client, index, item.key);
      this.#ended.delete(item.workspaceId);
      return settled ?? index;
    } catch (error) {
      if (!(error instanceof KernelClientError) || !windowRefusals.includes(error.code)) throw error;
      return this.#settleWindow(paseo, index, item.key, item.pendingWindow!.open ? undefined : item.window);
    }
  }

  async #commit(paseo: Api, index: ControlIndex, item: Enrolment, credentials: Credentials, saved: Saved,
    operationId: string, observedFrom: number, appliedAt: number, placements: AppliedPlacement[], appliedSourceDigest: string | undefined, expiresAt: number) {
    const recordExpiry = async (revision: number) => {
      this.runtime.observer.gap(item, "baseline_expired");
      this.runtime.observer.distrust(item);
      await this.runtime.control.update(paseo, revision, { id: operationId, action: "baseline_expired", actor: credentials.operator }, next => {
        const row = next.enrolments.find(row => row.key === item.key)!;
        row.baselineTrusted = false;
        row.baselineIssue = "baseline_expired";
      });
    };
    if (Date.now() >= expiresAt) { await recordExpiry(index.revision); return; }
    // Apply can rewrite the file in its own format. The switch compares the kernel's digest with the file, so the kernel gets that of the new text.
    const sourceDigest = appliedSourceDigest ?? saved.sourceDigest;
    const pending = await this.runtime.control.update(paseo, index.revision, { id: operationId, action: "apply_pending", actor: credentials.operator }, next => {
      const row = next.enrolments.find(row => row.key === item.key)!;
      row.pendingBaseline = { operationId, policyDigest: saved.policyDigest, sourceDigest, observedFrom, appliedSourceDigest };
      row.baselineTrusted = false;
      row.baselineIssue = undefined;
    });
    await this.runtime.kernel.operator(credentials, async client => {
      await this.#scope(client, item);
      if (Date.now() >= expiresAt) { await recordExpiry(pending.revision); return; }
      const params = { swarm_id: item.swarmId, expected_revision: item.baselineRevision,
        digest: sourceDigest, policy: saved.policy, operation_id: operationId };
      let revision = pending.revision, approved = false;
      const commit = () => this.#approved(client, "policy.commit", params, { index: pending, credentials, workspaceId: item.workspaceId,
        check: async () => {
          const { index: latest, row } = await this.#latest(paseo, pending, item.key);
          const now = await resolveSaved(paseo, item.workspaceId, true);
          if (row!.mode !== "shadow" || row!.pendingBaseline?.operationId !== operationId || row!.workspaceId !== item.workspaceId ||
              now.projectId !== saved.projectId || now.teamId !== saved.teamId || now.policyDigest !== saved.policyDigest) {
            throw new Error("The effective Policy changed during the approval.");
          }
          revision = latest.revision;
        },
        approved: () => { approved = true; } });
      const result = await commit().catch(error => {
        // The passphrase approved exactly this request, so the first approval's time no longer matters.
        if ((!approved && Date.now() >= expiresAt) || !(error instanceof KernelClientError) ||
            !["kernel_unavailable", "request_timeout"].includes(error.code)) throw error;
        return commit();
      }).catch(async error => {
        if (!(error instanceof ApprovalEnded) || error.reason === "stopped") throw error;
        // The kernel has no such baseline, so there is nothing to recover.
        const { index: latest } = await this.#latest(paseo, pending, item.key);
        await this.runtime.control.update(paseo, latest.revision, { id: operationId, action: "baseline_unapproved", actor: credentials.operator }, next => {
          const row = next.enrolments.find(row => row.key === item.key)!;
          if (row.pendingBaseline?.operationId === operationId) row.pendingBaseline = undefined;
        });
        throw error;
      });
      // The window needs an approval too, and the kernel refuses it if it then starts too far in the past.
      const fromApply = !approved || Date.now() - observedFrom < observedFromMs - approvalWaitMs - 30_000;
      if (result.revision !== item.baselineRevision + 1 || result.policy_digest !== saved.policyDigest) {
        throw new Error("The kernel Policy receipt does not match the approved baseline.");
      }
      const updated = await this.runtime.control.update(paseo, revision, { id: operationId, action: "apply_baseline", actor: credentials.operator }, next => {
        const row = next.enrolments.find(row => row.key === item.key)!;
        row.baselineRevision++;
        row.baselineDigest = saved.policyDigest;
        row.appliedSourceDigest = appliedSourceDigest;
        row.baselineTrusted = true;
        row.pendingBaseline = undefined;
        row.pendingWindow = { operationId, open: true, ...(fromApply && { observedFrom }), controlRevision: revision + 1,
          scope: { project_ref: row.projectId, workspace_ref: row.workspaceId } };
      });
      await this.#publishWindow(paseo, client, updated, item.key, { credentials });
      const observe = this.runtime.observer.attempt(item, "apply");
      if (!fromApply) {
        this.runtime.observer.gap(item, "apply_before_window");
        this.runtime.observer.fact(item, "snapshot", { provenance: "window_open", placements });
      } else if (observe) {
        observe("submit", "allow", { candidate_digest: saved.policyDigest, validation: "passed", candidate: saved.policy }, observedFrom);
        observe("outcome", "allow", { candidate_digest: saved.policyDigest, validation: "passed", committed_revision: item.baselineRevision + 1 }, appliedAt);
        this.runtime.observer.fact(item, "snapshot", { provenance: "window_open", placements });
      }
    });
  }

  diagnostics(input: RpcInput<typeof shadowDiagnosticsRpc>, paseo: Api) {
    this.#assertIdle();
    return this.#serialize(() => this.#diagnostics(input, paseo));
  }

  async #diagnosticsContext(input: { workspaceId: string; continuation: string }, paseo: Api) {
    const snapshot = await this.runtime.control.refresh(paseo);
    if (snapshot.state !== "ready") throw new Error("The kernel control state is unavailable.");
    const credentials = requireCredentials(snapshot.index);
    const item = snapshot.index.enrolments.find(row => row.workspaceId === input.workspaceId && !row.retired);
    if (!item) throw new Error("A current host approval is required for this view.");
    this.#approvals.requireView(input.continuation, item.key, credentials.generation);
    return { snapshot, credentials, item };
  }

  async #diagnostics(input: RpcInput<typeof shadowDiagnosticsRpc>, paseo: Api) {
    const { snapshot, credentials, item } = await this.#diagnosticsContext(input, paseo);
    return this.runtime.kernel.operator(credentials, async client => {
      await this.#scope(client, item);
      const current = item.pendingWindow && !item.primaryFence ? await this.#recoverWindow(paseo, client, snapshot.index, item) : snapshot.index;
      let listed: Record<string, unknown>;
      try { listed = await client.request("shadow.windows", { swarm_id: item.swarmId, limit: 10, ...(input.cursor && { cursor: input.cursor }) }); }
      catch (error) {
        if (!needsApproval(error)) throw error;
        return { localDrops: this.runtime.observer.counters(item.key), approval: await this.#readApproval(current, credentials, item) };
      }
      await this.#forgetRead(item.key);
      const windows = shadowWindowPage.parse(listed);
      const windowId = input.windowId ?? current.enrolments.find(row => row.key === item.key)?.window?.id;
      const report = windowId ? shadowReport.parse(await client.request("shadow.report", { swarm_id: item.swarmId, window_id: windowId })) : undefined;
      return { windows, report, localDrops: this.runtime.observer.counters(item.key),
        instrumented: windowId ? this.runtime.observer.instrumented(item, windowId) : undefined };
    });
  }

  confirm(input: RpcInput<typeof kernelConfirmRpc>, paseo: Api) {
    this.#assertIdle();
    return this.#serialize(() => this.#confirm(input, paseo));
  }

  /** Read the report of the current window here, and save only what it says. The client chooses nothing but the waivers. */
  async #confirm(input: RpcInput<typeof kernelConfirmRpc>, paseo: Api): Promise<RpcOutput<typeof kernelConfirmRpc>> {
    const { snapshot, credentials, item } = await this.#diagnosticsContext(input, paseo);
    const { window, baselineDigest } = item;
    if (item.primaryFence || item.mode !== "shadow" || !item.baselineTrusted || !baselineDigest || !window) return { state: "unusable" };
    return this.runtime.kernel.operator(credentials, async client => {
      await this.#scope(client, item);
      let found: Record<string, unknown>;
      try { found = await client.request("shadow.report", { swarm_id: item.swarmId, window_id: window.id }); }
      catch (error) {
        if (!needsApproval(error)) throw error;
        return { state: "approval", ...await this.#readApproval(snapshot.index, credentials, item) };
      }
      await this.#forgetRead(item.key);
      const report = shadowReport.parse(found);
      if (report.window.window_id !== window.id) throw new Error("The kernel returned the report of another window.");
      const { usable, differences, unpaired } = judgeReport(report);
      if (!usable) return { state: "unusable" };
      const accepted = unpaired.filter(operation => input.accept.includes(operation));
      await saveConfirmation(this.runtime.control.paths, item.key, { format: 1, windowId: window.id, baselineDigest, confirmedAt: Date.now(),
        operator: credentials.operator, differences, unpaired, accepted });
      return { state: "saved", differences, missing: unpaired.filter(operation => !accepted.includes(operation)) };
    });
  }

  async #forgetRead(key: string) {
    const read = this.#reads.get(key);
    this.#reads.delete(key);
    await read?.discard();
  }

  /** One approval covers every Shadow read of the Swarm for its lifetime, so nothing waits for it. The panel asks again. */
  async #readApproval(index: ControlIndex, credentials: Credentials, item: Enrolment) {
    let read = this.#reads.get(item.key);
    // After a restart, the kernel no longer knows an approval that has a receipt.
    if (!read || read.expiresAt <= Date.now() || await read.granted().catch(() => true)) {
      await this.#forgetRead(item.key);
      const { paths } = this.runtime.control;
      read = await requestApproval({ directory: paths.approvals, kernelHome: paths.kernel, binary: index.binary?.path },
        { operator: credentials.operator, kind: "read", method: "shadow.windows", params: { swarm_id: item.swarmId } });
      this.#reads.set(item.key, read);
    }
    return { command: read.command, expiresAt: read.expiresAt };
  }

  stages(input: RpcInput<typeof shadowStagesRpc>, paseo: Api) {
    this.#assertIdle();
    return this.#serialize(async () => {
      const { credentials, item } = await this.#diagnosticsContext(input, paseo);
      const { workspaceId, continuation, windowId, ...filters } = input;
      return this.runtime.kernel.operator(credentials, async client => {
        await this.#scope(client, item);
        return shadowStagesRpc.output.parse(await client.request("shadow.stages", {
          ...filters, swarm_id: item.swarmId, window_id: windowId, limit: 25,
        }));
      });
    });
  }

  async recover(paseo: Api) {
    const snapshot = this.runtime.control.snapshot();
    if (snapshot.state !== "ready") return;
    const errors: unknown[] = [];
    for (const { key } of snapshot.index.enrolments.filter(needsRecovery)) {
      // The host refresh waits for this, and any action in the lane can wait minutes for an approval. The next refresh goes on.
      if (this.#busy) break;
      try {
        await this.#recoverSwarm(paseo, key);
        this.#unrecovered.delete(key);
      } catch (error) {
        errors.push(error);
        this.#logUnrecovered(key, error);
        // Without the kernel, every Swarm would only wait for the same timeout.
        if (error instanceof KernelClientError && ["kernel_unavailable", "request_timeout"].includes(error.code)) break;
      }
    }
    if (errors.length) throw errors[0];
  }

  /** Only a code, because the text of an error can hold what a request contained. */
  #logUnrecovered(key: string, error: unknown) {
    const reason = error instanceof KernelClientError ? error.reason ?? error.code : "local_error";
    if (this.#unrecovered.get(key) === reason) return;
    this.#unrecovered.set(key, reason);
    const swarmId = this.runtime.control.enrolment(key)?.swarmId;
    console.info(`Shadow: an interrupted kernel request of ${swarmId ?? "a Swarm"} could not be settled (${reason}). It is tried again.`);
  }

  #recoverSwarm(paseo: Api, key: string) {
    return this.#serialize(async () => {
      const snapshot = this.runtime.control.snapshot();
      if (snapshot.state !== "ready" || !snapshot.index.credentials) return;
      const index = snapshot.index;
      const item = index.enrolments.find(row => row.key === key && needsRecovery(row));
      if (!item) return;
      const credentials = requireCredentials(index);
      const interrupted = await interruptedApproval(this.runtime.control.paths.approvals, (item.pendingWindow ?? item.pendingBaseline)!.operationId);
      await this.runtime.kernel.operator(credentials, async client => {
        await this.#scope(client, item);
        if (item.pendingWindow) {
          await this.#recoverWindow(paseo, client, index, item);
          await interrupted?.discard();
          return;
        }
        const baseline = item.pendingBaseline;
        // Nothing sends this baseline again. Only a new Apply can replace it, so the panel asks for one.
        if (baseline) this.#unconfirmed.set(item.key, baseline.operationId);
        if (!baseline || (item.mode !== "shadow" && !interrupted)) return;
        const committed = await client.request("policy.get", { swarm_id: item.swarmId }).catch((error): Record<string, unknown> => {
          // Before its first baseline, the kernel has no policy to return.
          if (interrupted && !item.baselineRevision && error instanceof KernelClientError && error.code === "not_found") return { revision: 0 };
          throw error;
        });
        if (interrupted && committed.revision === item.baselineRevision) {
          await this.runtime.control.update(paseo, index.revision, { id: baseline.operationId, action: "baseline_unapproved", actor: credentials.operator }, next => {
            next.enrolments.find(row => row.key === item.key)!.pendingBaseline = undefined;
          });
          await interrupted.discard();
          this.runtime.observer.gap(item, "operator_approval_ended");
          return;
        }
        if (item.mode !== "shadow") return;
        if (committed.revision !== item.baselineRevision + 1 || committed.digest !== baseline.sourceDigest ||
            committed.policy_digest !== baseline.policyDigest) return;
        const saved = await resolveSaved(paseo, item.workspaceId, true);
        if (saved.projectId !== item.projectId || saved.teamId !== item.teamId) return;
        if (saved.policyDigest !== baseline.policyDigest) {
          // The kernel has this baseline, but the Swarm has changed since. Without its revision, no later Apply could succeed.
          await this.runtime.control.update(paseo, index.revision, { id: baseline.operationId, action: "baseline_outdated", actor: credentials.operator }, next => {
            const row = next.enrolments.find(row => row.key === item.key)!;
            row.baselineRevision++;
            row.baselineDigest = baseline.policyDigest;
            row.pendingBaseline = undefined;
          });
          await interrupted?.discard();
          return;
        }
        const updated = await this.runtime.control.update(paseo, index.revision, { id: baseline.operationId, action: "baseline_recovered", actor: credentials.operator }, next => {
          const row = next.enrolments.find(row => row.key === item.key)!;
          row.baselineRevision++;
          row.baselineDigest = baseline.policyDigest;
          row.appliedSourceDigest = baseline.appliedSourceDigest;
          row.baselineTrusted = true;
          row.baselineIssue = undefined;
          row.pendingBaseline = undefined;
          row.pendingWindow = { operationId: baseline.operationId, open: true, controlRevision: index.revision + 1,
            observedFrom: Date.now() - baseline.observedFrom < 600_000 ? baseline.observedFrom : undefined,
            scope: { project_ref: row.projectId, workspace_ref: row.workspaceId } };
        });
        // The window has the same operation ID, and its own request file must not look like an interrupted one.
        await interrupted?.discard();
        await this.#publishWindow(paseo, client, updated, item.key);
        this.runtime.observer.gap(item, "restart_unknown_tail");
      });
    });
  }
}

const operators = new WeakMap<ShadowRuntime, OperatorActions>();
function operatorFor(runtime: ShadowRuntime) {
  let operator = operators.get(runtime);
  if (!operator) {
    operator = new OperatorActions(runtime);
    operators.set(runtime, operator);
  }
  return operator;
}

function actions(paseo: Api) {
  const runtime = shadowRuntime(paseo);
  if (!runtime) throw new Error("The daemon kernel home is unavailable.");
  if (!runtime.protection.supported) throw new UnsupportedShadowPlatform();
  return operatorFor(runtime);
}

const needsRecovery = (row: Enrolment) => !row.retired && !row.primaryFence && !!(row.pendingBaseline || row.pendingWindow);

export async function recoverShadow(runtime: ShadowRuntime, paseo: Api) {
  const snapshot = runtime.control.snapshot();
  if (snapshot.state === "ready" && snapshot.index.enrolments.some(needsRecovery)) {
    await operatorFor(runtime).recover(paseo);
  }
}

export async function shadowState({ workspaceId }: RpcInput<typeof shadowStateRpc>, { paseo }: PluginHandlerContext) {
  const runtime = shadowRuntime(paseo);
  const supported = runtime?.protection.supported ?? false;
  const snapshot = supported ? await runtime?.control.refresh(paseo) : undefined;
  const index = snapshot?.state === "ready" ? snapshot.index : undefined;
  const item = index?.enrolments.find(row => row.workspaceId === workspaceId && !row.retired);
  return { supported, mode: snapshot?.state === "unavailable" ? "unavailable" as const : item?.mode ?? "off" as const,
    enrolled: !!item, baseline: !!item?.baselineTrusted, window: !!item?.window, configured: !!index?.binary,
    baselineExpired: item?.baselineIssue === "baseline_expired" || (!!item && !!runtime?.observer.counters(item.key).baseline_expired && !item.baselineTrusted),
    credentials: !!index?.credentials, ...runtime?.observer.health() ?? { connection: "idle" },
    ...(item && runtime && operators.get(runtime)?.unconfirmed(item) && { baselineUnconfirmed: true }),
    approval: runtime && operators.get(runtime)?.approval(workspaceId) };
}

export const prepareShadow = (input: RpcInput<typeof shadowPrepareRpc>, { paseo }: PluginHandlerContext) => actions(paseo).prepare(input, paseo);
export const consumeShadow = (input: RpcInput<typeof shadowConsumeRpc>, context: PluginHandlerContext) => actions(context.paseo).consume(input, context);
export const shadowDiagnostics = (input: RpcInput<typeof shadowDiagnosticsRpc>, { paseo }: PluginHandlerContext) => actions(paseo).diagnostics(input, paseo);
export const shadowStages = (input: RpcInput<typeof shadowStagesRpc>, { paseo }: PluginHandlerContext) => actions(paseo).stages(input, paseo);
export const cancelShadowApproval = (input: RpcInput<typeof shadowCancelRpc>, { paseo }: PluginHandlerContext) => actions(paseo).cancel(input);
export const confirmComparison = (input: RpcInput<typeof kernelConfirmRpc>, { paseo }: PluginHandlerContext) => actions(paseo).confirm(input, paseo);
