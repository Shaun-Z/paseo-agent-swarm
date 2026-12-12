import { randomUUID } from "node:crypto";
import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import type { RpcInput } from "@getpaseo/plugin";
import { shadowReport, shadowScope, shadowStagesRpc, shadowWindowPage, shadowWindowReceipt, type ShadowAction, type shadowConsumeRpc, type shadowDiagnosticsRpc, type shadowPrepareRpc, type shadowStateRpc } from "../../shared/shadow-rpc";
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
import type { ControlIndex, Enrolment, NativeScope } from "./control-store";
import { checkKernelBinary, startKernel } from "./kernel";
import { NativeFenced, protectedEnrolment } from "./native-guard";
import { validateHomes } from "./paths";
import { digest, livePolicyProjection, policyProjection } from "./policy";
import { shadowRuntime, type ShadowRuntime } from "./runtime";

type Api = PluginHandlerContext["paseo"];
type Saved = Awaited<ReturnType<typeof resolveSaved>>;
type Bound = { request: ShadowAction; enrolment?: Enrolment; saved?: Saved; key?: string };
type OperatorOutcome = { outcome: "complete" | "starting" | "pending"; viewExpiresAt?: number };
type OperatorAction = OperatorOutcome & { followThrough?: () => Promise<void> };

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
    const next = this.#exclusive.then(work, work);
    this.#exclusive = next;
    return next;
  }

  consume(input: RpcInput<typeof shadowConsumeRpc>, context: PluginHandlerContext) {
    return new Promise<OperatorOutcome>((resolve, reject) => {
      void this.#serialize(async () => {
        const { followThrough, ...result } = await this.#consume(input, context);
        // Return native Apply to its caller. Retain the Operator lane until its authorized kernel work settles.
        resolve(result);
        await followThrough?.();
      }).catch(reject);
    });
  }

  async #consume({ operationId, continuation }: RpcInput<typeof shadowConsumeRpc>, context: PluginHandlerContext):
    Promise<OperatorAction> {
    const { paseo } = context;
    const store = this.runtime.control, kernel = this.runtime.kernel;
    const snapshot = await store.refresh(paseo);
    if (snapshot.state !== "ready") throw new Error("The kernel control state is unavailable.");
    const index = snapshot.index;
    const { payload, expiresAt } = await this.#approvals.consume(operationId, continuation, index.installation, index.revision);
    const { request, saved, enrolment } = payload;
    if (saved) {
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
    const write = (action: string, edit: (next: ControlIndex) => void) => store.update(paseo, index.revision,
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
      const result = await kernel.operator(credentials, client => client.request("swarm.register", { locator, team_id: key, operation_id: operationId }));
      if (!identifier(result.project_id, "proj") || !identifier(result.swarm_id, "swarm")) throw new Error("The kernel returned an invalid Swarm registration.");
      await write("enrol", next => { next.enrolments.push({ key, projectId: saved.projectId, workspaceId: saved.workspaceId, teamId: saved.teamId,
        definition: saved.file, placementRevision: 0, mode: "off", modeRevision: 0, nodeId: credentials.nodeId,
        kernelProjectId: result.project_id as string, swarmId: result.swarm_id as string, baselineRevision: 0, baselineTrusted: false }); });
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
        await this.#publishWindow(paseo, client, updated, item.key).catch(() => {});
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
          .catch(() => { this.runtime.observer.gap(item, "baseline_commit_unconfirmed"); }) };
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

  async #publishWindow(paseo: Api, client: KernelClient, index: ControlIndex, key: string) {
    const item = index.enrolments.find(row => row.key === key)!, pending = item.pendingWindow;
    if (!pending) return;
    let window: Enrolment["window"];
    if (pending.open) {
      const credentials = requireCredentials(index);
      const scope = pending.scope && shadowScope.parse(pending.scope);
      const { window_id, opened_at } = shadowWindowReceipt.parse(await client.request("shadow.window.open", { swarm_id: item.swarmId, observer: credentials.observer,
        operation_id: pending.operationId, policy_revision: item.baselineRevision, control_revision: pending.controlRevision, mode_revision: item.modeRevision,
        trust: { host: item.trust?.host ?? "unknown", members_sandboxed: item.trust?.membersSandboxed ?? false, operator_approved_baseline: item.baselineTrusted },
        ...(pending.observedFrom !== undefined && { observed_from: pending.observedFrom }),
        ...(scope && { scope }),
      }));
      window = { id: window_id, openedAt: opened_at, controlRevision: pending.controlRevision };
    } else if (item.window) {
      await client.request("shadow.window.close", { window_id: item.window.id, operation_id: pending.operationId, reason: "shadow_disabled" });
    }
    await this.#settleWindow(paseo, index, key, window);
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
      const page = shadowWindowPage.parse(await client.request("shadow.windows", { swarm_id: item.swarmId, limit: 50,
        ...(cursor && { cursor }) }));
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

  async #commit(paseo: Api, index: ControlIndex, item: Enrolment, credentials: NonNullable<ControlIndex["credentials"]>, saved: Saved,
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
    const pending = await this.runtime.control.update(paseo, index.revision, { id: operationId, action: "apply_pending", actor: credentials.operator }, next => {
      const row = next.enrolments.find(row => row.key === item.key)!;
      row.pendingBaseline = { operationId, policyDigest: saved.policyDigest, sourceDigest: saved.sourceDigest, observedFrom, appliedSourceDigest };
      row.baselineTrusted = false;
      row.baselineIssue = undefined;
    });
    await this.runtime.kernel.operator(credentials, async client => {
      await this.#scope(client, item);
      if (Date.now() >= expiresAt) { await recordExpiry(pending.revision); return; }
      const params = { swarm_id: item.swarmId, expected_revision: item.baselineRevision,
        digest: saved.sourceDigest, policy: saved.policy, operation_id: operationId };
      const commit = () => client.request("policy.commit", params);
      const result = await commit().catch(error => {
        if (Date.now() >= expiresAt || !(error instanceof KernelClientError) ||
            !["kernel_unavailable", "request_timeout"].includes(error.code)) throw error;
        return commit();
      });
      if (result.revision !== item.baselineRevision + 1 || result.policy_digest !== saved.policyDigest) {
        throw new Error("The kernel Policy receipt does not match the approved baseline.");
      }
      const updated = await this.runtime.control.update(paseo, pending.revision, { id: operationId, action: "apply_baseline", actor: credentials.operator }, next => {
        const row = next.enrolments.find(row => row.key === item.key)!;
        row.baselineRevision++;
        row.baselineDigest = saved.policyDigest;
        row.appliedSourceDigest = appliedSourceDigest;
        row.baselineTrusted = true;
        row.pendingBaseline = undefined;
        row.pendingWindow = { operationId, open: true, observedFrom, controlRevision: pending.revision + 1,
          scope: { project_ref: row.projectId, workspace_ref: row.workspaceId } };
      });
      await this.#publishWindow(paseo, client, updated, item.key);
      const observe = this.runtime.observer.attempt(item, "apply");
      if (observe) {
        observe("submit", "allow", { candidate_digest: saved.policyDigest, validation: "passed", candidate: saved.policy }, observedFrom);
        observe("outcome", "allow", { candidate_digest: saved.policyDigest, validation: "passed", committed_revision: item.baselineRevision + 1 }, appliedAt);
        this.runtime.observer.fact(item, "snapshot", { provenance: "window_open", placements });
      }
    });
  }

  diagnostics(input: RpcInput<typeof shadowDiagnosticsRpc>, paseo: Api) {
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
      const windows = shadowWindowPage.parse(await client.request("shadow.windows", { swarm_id: item.swarmId, limit: 10,
        ...(input.cursor && { cursor: input.cursor }) }));
      const windowId = input.windowId ?? current.enrolments.find(row => row.key === item.key)?.window?.id;
      const report = windowId ? shadowReport.parse(await client.request("shadow.report", { swarm_id: item.swarmId, window_id: windowId })) : undefined;
      return { windows, report, localDrops: this.runtime.observer.counters(item.key),
        instrumented: windowId ? this.runtime.observer.instrumented(item, windowId) : undefined };
    });
  }

  stages(input: RpcInput<typeof shadowStagesRpc>, paseo: Api) {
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

  recover(paseo: Api) {
    return this.#serialize(async () => {
      const snapshot = this.runtime.control.snapshot();
      if (snapshot.state !== "ready" || !snapshot.index.credentials) return;
      const index = snapshot.index;
      const item = index.enrolments.find(row => !row.retired && !row.primaryFence && (row.pendingBaseline || row.pendingWindow));
      if (!item) return;
      const credentials = requireCredentials(index);
      await this.runtime.kernel.operator(credentials, async client => {
        await this.#scope(client, item);
        if (item.pendingWindow) { await this.#recoverWindow(paseo, client, index, item); return; }
        const baseline = item.pendingBaseline;
        if (!baseline || item.mode !== "shadow") return;
        const committed = await client.request("policy.get", { swarm_id: item.swarmId });
        if (committed.revision !== item.baselineRevision + 1 || committed.digest !== baseline.sourceDigest ||
            committed.policy_digest !== baseline.policyDigest) return;
        const saved = await resolveSaved(paseo, item.workspaceId, true);
        if (saved.projectId !== item.projectId || saved.teamId !== item.teamId || saved.policyDigest !== baseline.policyDigest) return;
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

export async function recoverShadow(runtime: ShadowRuntime, paseo: Api) {
  const snapshot = runtime.control.snapshot();
  if (snapshot.state === "ready" && snapshot.index.enrolments.some(row => !row.retired && !row.primaryFence && (row.pendingBaseline || row.pendingWindow))) {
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
    credentials: !!index?.credentials, ...runtime?.observer.health() ?? { connection: "idle" } };
}

export const prepareShadow = (input: RpcInput<typeof shadowPrepareRpc>, { paseo }: PluginHandlerContext) => actions(paseo).prepare(input, paseo);
export const consumeShadow = (input: RpcInput<typeof shadowConsumeRpc>, context: PluginHandlerContext) => actions(context.paseo).consume(input, context);
export const shadowDiagnostics = (input: RpcInput<typeof shadowDiagnosticsRpc>, { paseo }: PluginHandlerContext) => actions(paseo).diagnostics(input, paseo);
export const shadowStages = (input: RpcInput<typeof shadowStagesRpc>, { paseo }: PluginHandlerContext) => actions(paseo).stages(input, paseo);
