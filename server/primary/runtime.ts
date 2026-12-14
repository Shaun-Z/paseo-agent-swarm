import type { RpcInput, RpcOutput } from "@getpaseo/plugin";
import type { PluginHandlerContext, PluginSettings } from "@getpaseo/plugin/server";
import { lstat, readdir, realpath } from "node:fs/promises";
import { dirname } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { z } from "zod";
import { KernelClient, KernelClientError, KernelNodeMismatch, type KernelV03Connection, type KernelV03Result } from "../kernel-client";
import { ControlStore, type ControlIndex, type ControlSnapshot, type Enrolment } from "../shadow/control-store";
import { checkKernelBinary } from "../shadow/kernel";
import { nativeFence, protectedEnrolment, type NativeTarget } from "../shadow/native-guard";
import { checkOutages, memberTurns, noticeOutages } from "../member-outage";
import type { QueueScope } from "../provider-queue";
import { noteKernelExpiry } from "../team-messenger";
import { ExpiryWatch } from "./expiry-watch";
import { researchContext } from "../research-team";
import { projectOf } from "../team-directory";
import { readResearchRuntime } from "../team-runtime";
import { shadowPaths, validateHomes, type ShadowPaths } from "../shadow/paths";
import { missing, privateDirectory } from "../shadow/private-files";
import { CredentialRejected, EffectsBlocked, openAs } from "./attachment";
import { DecisionMaker, listDecisions, type DecisionPlace } from "./decisions";
import { DefinitionRefused } from "./definition-mirror";
import { downgradeCommands, type DowngradeChoice } from "./downgrade-commands";
import { EffectGate } from "./effect-gate";
import type { DrainHost, DrainResult } from "./drain";
import { assertNativeReady, enrolmentDigest, planRowWrite, type EnrolmentPorts } from "./enrolment";
import { FenceInstallationMismatch, FenceStore, recordedHome, switchOutcome, type FenceRecord, type FenceScope } from "./fence-store";
import { generatedSessions } from "./generated-sessions";
import { provisionWorkerGenerations, WorkerGeneration } from "./generation";
import { saveKernelMessages, unsavedMessages } from "./kernel-period";
import { ManagedPrimary, type ResetHost } from "./managed";
import { paseoCutoverHost } from "./native-outbox";
import { PaseoAdapter, readSwarmView } from "./paseo-adapter";
import { kernelCommand, OfflineKernel, OfflineRefused } from "./offline-kernel";
import { checkDigest, codeOf, describeLastRun, kernelFigures, readLastRun, saveLastRun, shownReload } from "./panel";
import { mayReloadNow, reloadNextSession, SessionReloads, type ReloadCause, type ReloadChoice } from "./session-reload";
import { absolutePath, checkSettings, readPrimaryToken, supportedStorage, type HomeInUse } from "./settings-check";
import { unboundSessions, type StopRequest } from "./stop";
import { ledgerSize } from "./ledger-size";
import { StopClicks, type StopClick } from "./stop-click";
import { checkKernelSide, checkNativeSide, SwitchReasons, type SwitchDetails } from "./switch-check";
import { workspaceLabel } from "../../shared/apply-plan";
import { behaviourDifferences, decisionRefusals, primarySettingNames, primarySettings, type DecisionInput, type DecisionRefusal, type DecisionResult, type Decisions, type WithdrawResult,
  type kernelConfirmRpc, type kernelHeldRpc, type kernelReloadRpc, type kernelRunRpc, type kernelSettingsRpc, type kernelStartRpc, type KernelState, type kernelStateRpc, type LastRun,
  type PrimarySettings, type SwitchCheck } from "../../shared/kernel-rpc";
import { savedRecipients, settleKernelMessage, uncertainKernelMessages } from "../kernel-feed";
import { ApprovalStore } from "../shadow/approvals";
import { swarmBindings, type SwarmBindings } from "./swarm-host";
import { stopAfterRecordedHandback, stopDuringSwitch, waitingFor, type SwitchStop } from "./switch-stop";
import { SwitchedSwarm, type NativeStopResult, type SwitchedSwarms, type SwitchStopAnswer } from "./switched";
import { approveHandback, finishOffline, handBack, settleAuthority, type HandbackResult } from "./handback-run";
import { switchToKernel, type RunInput, type CutoverHost, type SwitchResult, type SwitchRunInput, type SwitchStep } from "./switch-run";
import type { PrimaryTransition } from "./transition";
import { KernelHomeChanged, PrimaryUnavailable } from "./unavailable";

type Api = PluginHandlerContext["paseo"];
type Purpose = "reset" | "serve" | "cutover" | "handback" | "stop" | "feed" | "decide";
type Target = { workspaceId: string } | { key: string };
type Trusted = { connection: KernelV03Connection; connect: () => Promise<KernelV03Connection>; fence: FenceStore; worker: WorkerGeneration;
  values: PrimarySettings; paths: ShadowPaths };
/** Deliver the open manifest of a hand-back that has begun. It opens and closes its own Driver connection. */
type Drain = (revision: number, host: DrainHost, signal?: AbortSignal) => Promise<DrainResult>;
type TransitionWork<T> = (planner: PrimaryTransition, connection: KernelV03Connection, drain: Drain, trusted: Trusted) => Promise<T>;
const hasRecord = async (fence: FenceStore) => (await readdir(fence.directory)).some(name => name.endsWith(".checkpoint") || name === "current.json");

/** What the panel showed last of the kernel's side. */
type PanelRead = { reading?: Promise<void>; decisions: Decisions; kernel?: NonNullable<KernelState["kernel"]> };
/** A switch that this process is carrying out. */
type ActiveSwitch = { cancel: AbortController; step?: SwitchStep; since: number; ended: Promise<unknown>; to?: "kernel" | "native" };
/** Carry out a saved Stop All in Paseo. It refuses while the Swarm is protected. */
type NativeStop = (paseo: Api, workspaceId: string, clicks: StopClicks, click: StopClick) => Promise<NativeStopResult>;
type ResolveResetHost = (paseo: Api, workspaceId: string, memberId: string) => Promise<ResetHost | undefined>;

// Activation requires a later change. There is no setting or environment override.
const primaryActivationEnabled: boolean = false;

/** Between two looks for Swarms whose loop does not run. Every turn and every opened session asks for one. */
const startIntervalMs = 5_000;
/** How often a switched Swarm without a loop is tried again while nothing else asks for it. */
const retryIntervalMs = 30_000;
/** Between two attempts to copy the kernel's messages into the Project. */
const copyIntervalMs = 60_000;
/** How long the plugin's cleanup, a hand-back or a Reset waits for a native call that still runs. */
const stopLimitMs = 5_000;
const heldLimitMs = 10_000;
/** How long the panel waits for the kernel before it shows what was known last. */
const panelWaitMs = 2_000;
/** How long a Stop All waits for the kernel's answer while a switch is open. */
const memberStopLimitMs = 10_000;

type Settings = PluginSettings<typeof primarySettings.schema>;

export { PrimaryUnavailable, primarySettings };

/** Whether an open run gives the Swarm back to Paseo. The last step of every other run also leaves it there. */
const handsBack = (record: FenceRecord) => "plan" in record ? record.plan.target !== "kernel_primary"
  : record.mode !== "kernel_primary" && !!record.release && record.revisions.mode > 0;

/** The kernel may have committed this switch or hand-back. Or it has, and only this host's row is still closed. */
const mayBeDecided = (record: FenceRecord) => record.phase === "awaiting_receipt" || record.phase === "reconciling" ||
  (record.phase === "stable" && record.mode !== "kernel_primary" && !!record.release);

/** With one of these, the loop has tried to settle an earlier action and could not. */
const settlesNothing = new Set(["pending_effect", "release_pending", "release_owner_unknown"]);

/** The kernel did not answer. Every other error is an answer, or a fault of this plugin. */
const silent = (error: unknown) => error instanceof KernelClientError && ["kernel_unavailable", "request_timeout", "client_closed"].includes(error.code);

/** The kernel answers the same for a Swarm of another Operator and for one that it does not have. */
function modeOf(connection: KernelV03Connection, swarmId: string) {
  return connection.request("swarm.mode.get", { swarm_id: swarmId }).catch(error => {
    throw error instanceof KernelClientError && error.code === "not_found" ? new PrimaryUnavailable("foreign_operator") : error;
  });
}

/** Why a run ended, for the panel, with the settings that the user has to look at. */
const failureOf = (error: unknown): Pick<KernelState, "failed" | "failedFields"> => ({ failed: codeOf(error),
  ...(error instanceof DefinitionRefused && error.fields.length && { failedFields: [...error.fields] }) });

/** Resolve Reset authority before the native handler can acquire the Project lock. */
export class PrimaryRuntime implements SwitchedSwarms {
  readonly #control?: ControlStore;
  readonly #protectedWorkspaces = new Map<string, Pick<Enrolment, "key" | "modeRevision">>();
  readonly #fences = new Map<string, FenceStore>();
  #snapshot: ControlSnapshot = { state: "off" };
  #worker?: Promise<WorkerGeneration | undefined>;
  #gate?: EffectGate;
  #paseo?: Api;
  readonly #managed = new Map<FenceStore, ManagedPrimary>();
  /** Swarms whose loop must stay off, because a transition or a Reset runs. */
  readonly #held = new Set<string>();
  #starting?: Promise<void>;
  #nextStart = 0;
  #nextMissing = 0;
  /** The rows of the last time that the host's records could be read. Undefined: nobody knows yet which Swarms are switched. */
  #known?: readonly Enrolment[];
  #retry?: ReturnType<typeof setTimeout>;
  /** Enrolment keys with a switch or a hand-back that the kernel cannot have committed. Only the user, or an event of the Swarm, goes on with these. */
  readonly #open = new Set<string>();
  #stopped = false;
  readonly #switched = new Map<FenceStore, SwitchedSwarm>();
  /** Agent IDs with a reload that has not ended. It outlives the loop that started the reload. */
  readonly #reloading = new Set<string>();
  /** One Operator connection for each Swarm, for reads, Remove and Stop All. The daily effects have their own. */
  readonly #readers = new Map<FenceStore, Promise<KernelClient>>();
  /** Why a loop did not start, by enrolment key. Each reason is logged once. */
  readonly #refused = new Map<string, string>();
  /** One Stop All at a time for each Swarm, so that a saved click never runs twice. */
  readonly #stops = new Map<FenceStore, Promise<unknown>>();
  /** Enrolment keys whose saved click is being continued after a wake. */
  readonly #resuming = new Set<string>();
  /** Switches to the kernel that run in this process, by enrolment key. */
  readonly #runs = new Map<string, ActiveSwitch>();
  /** Enrolment keys whose open switch the user started or continued in this process. Only these go on by themselves. */
  readonly #started = new Set<string>();
  readonly #stopping = new AbortController();
  /** When the kernel's messages may be copied again, by enrolment key. */
  readonly #nextCopy = new Map<string, number>();
  #decisions?: DecisionMaker;
  /** Enrolment keys of runs that the user has just started and that have no entry in `#runs` yet. */
  readonly #launching = new Set<string>();
  /** Why the last attempt of a run did not finish, and how the last run ended, by enrolment key. */
  readonly #failed = new Map<string, Pick<KernelState, "failed" | "failedFields">>();
  readonly #last = new Map<string, LastRun>();
  /** What the kernel said last, for the panel, by enrolment key. */
  readonly #seen = new Map<string, PanelRead>();
  /** The last line about each Swarm's decisions. The panel asks every few seconds, and the log names a cause once. */
  readonly #logged = new Map<string, string>();
  /** Why sessions still wait for their reload, by enrolment key and agent ID. */
  private readonly causes = new Map<string, Map<string, ReloadCause>>();

  constructor(private readonly settings: Pick<Settings, "read">, private readonly paths = shadowPaths(process.env.PASEO_HOME),
    private readonly checkStorage = supportedStorage, private readonly resolveResetHost?: ResolveResetHost,
    private readonly enrolmentPorts?: EnrolmentPorts | ((paseo: Api) => EnrolmentPorts), private readonly bindings: (paseo: Api) => SwarmBindings = swarmBindings,
    private readonly log: (line: string) => void = line => console.info(line), private readonly nativeStop?: NativeStop,
    private readonly cutoverHost: (paseo: Api) => CutoverHost = paseoCutoverHost, private readonly offlineCommand: typeof kernelCommand = kernelCommand) {
    if (paths) this.#control = new ControlStore(paths);
  }

  /** With a factory, every access builds new ports, so no port may keep state of its own. */
  private get enrolment() {
    if (typeof this.enrolmentPorts !== "function") return this.enrolmentPorts;
    return this.#paseo && this.enrolmentPorts(this.#paseo);
  }

  /** Every reason why this Swarm cannot switch now, and what the user decides about. Changes nothing and needs no approval. */
  async check(workspaceId: string, paseo: Api): Promise<SwitchCheck> {
    if (!primaryActivationEnabled) return { available: false };
    const found = await this.runCheck(workspaceId, paseo);
    return { ...found, digest: checkDigest(found) };
  }

  /** Save the user's confirmation of the Shadow report. Only the switch needs it. */
  async confirmComparison(confirm: () => Promise<RpcOutput<typeof kernelConfirmRpc>>): Promise<RpcOutput<typeof kernelConfirmRpc>> {
    return primaryActivationEnabled ? confirm() : { state: "unavailable" };
  }

  private async runCheck(workspaceId: string, paseo: Api): Promise<Omit<SwitchCheck & { available: true }, "digest">> {
    this.#paseo = paseo;
    const reasons = new SwitchReasons();
    const answer = (shown: SwitchDetails = { waiting: [], sessions: [] }) =>
      ({ available: true as const, reasons: reasons.found, ...shown });
    const snapshot = await this.#witness();
    const ports = this.enrolment;
    if (snapshot.state !== "ready" || !this.paths || !ports) {
      reasons.add(snapshot.state === "unavailable" ? "fence_untrusted" : "enrolment_missing");
      return answer();
    }
    const rows = snapshot.index.enrolments.filter(row => !row.retired && row.workspaceId === workspaceId);
    const row = rows.find(item => item.primaryFence) ?? rows[0];
    if (!row) {
      reasons.add("enrolment_missing");
      return answer();
    }
    if (row.primaryFence) reasons.add("transition_in_progress");
    const { paths } = this;
    const [shown] = await Promise.all([checkNativeSide(reasons, paseo, snapshot.index, row, ports, this.paths),
      reasons.run(() => this.#checkKernel(reasons, paths, snapshot.index.installation, row, ports, paseo), "kernel_unavailable")]);
    return answer(shown);
  }

  async #checkKernel(reasons: SwitchReasons, paths: ShadowPaths, installation: string, row: Enrolment, ports: EnrolmentPorts, paseo: Api) {
    const settings = await this.settings.read();
    if (settings.status !== "ready") throw new PrimaryUnavailable("kernel_configuration_invalid");
    const { values } = settings;
    if (!values.kernelHome) throw new PrimaryUnavailable("kernel_home_not_configured");
    if (!absolutePath(values.kernelHome)) throw new PrimaryUnavailable("kernel_configuration_invalid");
    await this.#checkPlatform([paths.control]);
    const fence = this.#fenceFor(installation, row, values.kernelHome, paths);
    const present = await lstat(fence.directory).then(() => true, error => {
      if (missing(error)) return false;
      throw new PrimaryUnavailable("fence_untrusted");
    });
    if (present) {
      const intact = await reasons.run(() => this.#checkRecord(fence), "fence_untrusted");
      // Every answer of another kernel would only hide the cause.
      if (!intact && reasons.found.some(item => item.reason === "kernel_home_changed")) return;
      await reasons.run(async () => { if (await this.#clicks(fence).read({ readOnly: true })) throw new PrimaryUnavailable("stop_unfinished"); }, "fence_untrusted");
      await reasons.run(async () => { if (await new EffectGate().pending(fence)) throw new EffectsBlocked("pending_effect"); }, "fence_untrusted");
    }
    // Both tokens, so that a person repairs both at once.
    for (const role of ["operator", "driver"] as const) {
      await reasons.run(async () => {
        const client = await this.#client(role, { fence, values, paths }, paseo);
        try {
          const connection = await openAs(role, client);
          if (role === "operator") {
            const authority = await modeOf(connection, row.swarmId);
            await checkKernelSide(reasons, connection, row, authority, ports);
          }
        } catch (error) {
          if (error instanceof KernelNodeMismatch) throw new PrimaryUnavailable("node_mismatch");
          if (error instanceof KernelClientError && error.code === "unsupported_version") throw new PrimaryUnavailable("unsupported_version");
          throw error;
        } finally { client.close(); }
      }, "kernel_unavailable");
    }
  }

  /** Everything that the panel shows. Changes nothing and needs no approval. */
  async state(workspaceId: string, paseo: Api): Promise<RpcOutput<typeof kernelStateRpc>> {
    return primaryActivationEnabled ? { available: true, ...await this.readState(workspaceId, paseo) } : { available: false };
  }

  private async readState(workspaceId: string, paseo: Api): Promise<KernelState> {
    this.#paseo = paseo;
    const settings = await this.settings.read().catch(() => undefined);
    const values: PrimarySettings = settings?.status === "ready" ? settings.values : {};
    const snapshot = await this.#witness();
    const rows = snapshot.state === "ready" ? snapshot.index.enrolments.filter(row => !row.retired) : [];
    const own = rows.filter(row => row.workspaceId === workspaceId), row = own.find(item => item.primaryFence) ?? own[0];
    const ledgerBytes = absolutePath(values.kernelHome) ? await ledgerSize(values.kernelHome) : undefined;
    const common = { ...(ledgerBytes !== undefined && { ledgerBytes }), enrolled: !!row, missing: primarySettingNames.filter(name => !values[name]), supported: process.platform === "linux",
      stranded: await this.#stranded(rows, workspaceId, paseo) };
    const nothing = { reloads: [], decisions: { items: [] } };
    if (!row) return { charge: "paseo", ...common, ...nothing, ...(snapshot.state === "unavailable" && { blocked: "fence_untrusted" }) };
    const { key } = row;
    const failure = this.#failed.get(key) ?? {};
    let fence: FenceStore, record: FenceRecord | undefined;
    try {
      const located = await this.#located(paseo, all => all.find(item => item.key === key));
      if (!located) throw new PrimaryUnavailable("enrolment_missing");
      ({ fence } = located);
      record = row.primaryFence ? await fence.inspect().catch(async () => { throw await this.#untrusted(fence); }) : undefined;
    } catch (error) {
      return { charge: row.primaryFence ? "closed" : "paseo", ...common, ...nothing, ...failure, blocked: codeOf(error) };
    }
    const charge = !record ? "paseo" : record.phase === "stable" && record.mode === "kernel_primary" && !record.release ? "kernel" : "closed";
    const seen = await this.#panelRead(key, workspaceId, paseo, charge === "kernel");
    const status = this.#managed.get(fence)?.loopStatus;
    const last = this.#last.get(key) ?? await readLastRun(fence);
    return { charge, ...common, ...failure, ...this.#openRun(key, charge, record),
      decisions: seen.decisions,
      ...(charge === "kernel" && { kernel: { ...seen.kernel ?? { answers: false, returned: false },
        ...(status && { delivery: { state: status.state, since: status.since, ...(status.reason && { reason: status.reason }) } }) } }),
      reloads: charge === "kernel" ? (await this.waitingReloads(key, paseo)).map(shownReload) : [],
      ...(last && { last: await describeLastRun(fence, last, row, paseo) }) };
  }

  /** The run of this process, or the one that its fence says is open. */
  #openRun(key: string, charge: KernelState["charge"], record: FenceRecord | undefined): Pick<KernelState, "run"> {
    const run = this.#runs.get(key), running = !!run || this.#launching.has(key);
    if (!running && charge !== "closed") return {};
    const to = run?.to ?? (charge === "kernel" || (charge === "closed" && record && handsBack(record)) ? "native" : "kernel");
    const step = run?.step;
    return { run: { to, running, ...(run && { since: run.since }), ...(step && { step: step.step }),
      ...(step?.step === "approving" && { until: step.expiresAt, command: step.command }), ...(step?.step === "draining" && { until: step.until }),
      ...(step?.step === "reading" && { command: step.command }),
      committed: !!record && (record.phase === "awaiting_receipt" || record.phase === "reconciling" || (charge === "closed" && record.phase === "stable" && !!record.release)) } };
  }

  /** The kernel's side. After a short wait, the answer is what was known last, and the read goes on for the next call. */
  async #panelRead(key: string, workspaceId: string, paseo: Api, inCharge: boolean): Promise<PanelRead> {
    let seen = this.#seen.get(key);
    if (!seen) this.#seen.set(key, seen = { decisions: { items: [] } });
    const current = seen;
    current.reading ??= (async () => {
      let kernel: PanelRead["kernel"];
      const decisions = await this.listDecisions(workspaceId, paseo, inCharge ? async ({ connection, fence }) => { kernel = await kernelFigures(connection, fence.scope.swarmId); } : undefined);
      current.decisions = decisions;
      current.kernel = kernel ?? (current.kernel && { ...current.kernel, answers: false });
    })().catch(error => { this.#logOnce(key, `kernel state not read (${String(error).replace(/\s+/g, " ").slice(0, 300)})`); })
      .finally(() => { current.reading = undefined; });
    const inTime = await Promise.race([current.reading.then(() => true), sleep(panelWaitMs, false, { ref: false })]);
    return inTime ? current : { decisions: { ...current.decisions, refusal: "kernel_unavailable" }, ...(current.kernel && { kernel: { ...current.kernel, answers: false } }) };
  }

  /** A Swarm without its Workspace has no panel of its own, so the panels of its Project offer it. */
  async #stranded(rows: readonly Enrolment[], workspaceId: string, paseo: Api): Promise<KernelState["stranded"]> {
    const others = rows.filter(row => row.primaryFence && row.workspaceId !== workspaceId);
    if (!others.length) return [];
    const present = async (id: string) => paseo.workspaces.ref(id).refresh();
    const projectId = (await present(workspaceId).catch(() => undefined))?.projectId;
    const found = await Promise.all(others.filter(row => row.projectId === projectId).map(async row =>
      // One that cannot be read is not gone.
      await present(row.workspaceId).then(workspace => workspace && !workspace.archivingAt ? []
        : [{ workspaceId: row.workspaceId, teamId: row.teamId, workspace: workspace ? workspaceLabel(workspace) : row.workspaceId }], () => [])));
    return found.flat();
  }

  #logOnce(key: string, line: string) {
    if (this.#logged.get(key) === line) return;
    this.#logged.set(key, line);
    this.log(`Swarm ${this.#snapshot.state === "ready" ? this.#snapshot.index.enrolments.find(row => row.key === key)?.swarmId ?? key : key}: ${line}`);
  }

  /** What the form for the settings needs, and every problem of the values that the user wants to save. Saves nothing. */
  async checkSettings({ values }: RpcInput<typeof kernelSettingsRpc>, paseo: Api): Promise<RpcOutput<typeof kernelSettingsRpc>> {
    return primaryActivationEnabled ? { available: true, ...await this.readSettings(values, paseo) } : { available: false };
  }

  private async readSettings(values: PrimarySettings | undefined, paseo: Api) {
    this.#paseo = paseo;
    const snapshot = await this.#witness();
    if (!this.paths || snapshot.state === "unavailable") return { suggested: {}, left: [], problems: [{ problem: "host_unchecked" as const }] };
    const index = snapshot.state === "ready" ? snapshot.index : undefined;
    const inUse = index && await this.#homeInUse(index);
    const { binary } = index ?? {};
    return {
      // The Shadow setup of this host. The user decides whether the switch uses the same.
      suggested: { ...(index && { kernelHome: this.paths.kernel }), ...(binary && { binaryPath: binary.path, ...(binary.sha256 && { binarySha256: binary.sha256 }) }) },
      ...(inUse && { home: inUse }),
      left: index && values?.kernelHome ? await this.#leftBehind(index, values.kernelHome) : [],
      problems: values ? await checkSettings(values, this.paths, paseo, this.checkStorage, inUse) : [],
    };
  }

  /** The home that protected Swarms were switched with. With another one, none of them finds its kernel or its records. */
  async #homeInUse({ enrolments }: ControlIndex): Promise<HomeInUse | undefined> {
    const rows = enrolments.filter(row => !row.retired && (row.primaryFence || this.#runs.has(row.key) || this.#launching.has(row.key)));
    const root = this.paths?.control;
    if (!rows.length || !root) return;
    const settings = await this.settings.read().catch(() => undefined);
    const saved = settings?.status === "ready" ? settings.values.kernelHome : undefined;
    const recorded = await Promise.all(rows.map(row => recordedHome(root, row.swarmId)));
    const path = recorded.find(home => home !== undefined) ?? saved;
    return path === undefined ? undefined : { path, teams: rows.map(row => row.teamId) };
  }

  /** Swarms that cannot switch with a new home, because their records name another one. Saving the same home again leaves nobody behind. */
  async #leftBehind({ enrolments }: ControlIndex, home: string) {
    const settings = await this.settings.read().catch(() => undefined);
    if (settings?.status === "ready" && settings.values.kernelHome === home) return [];
    const found = await Promise.all(enrolments.filter(row => !row.retired && !row.primaryFence).map(async row => {
      const recorded = await recordedHome(this.paths!.control, row.swarmId);
      return recorded === undefined || recorded === home ? [] : [row.teamId];
    }));
    return found.flat();
  }

  async heldMessages(workspaceId: string, paseo: Api): Promise<RpcOutput<typeof kernelHeldRpc>> {
    return primaryActivationEnabled ? this.readHeld(workspaceId, paseo) : { state: "unavailable" };
  }

  private async readHeld(workspaceId: string, paseo: Api): Promise<RpcOutput<typeof kernelHeldRpc>> {
    const messages = await this.#panelRow(workspaceId, paseo).then(located => this.#readHeld(located, paseo)).catch(() => undefined);
    return messages ? { state: "read", messages } : { state: "unknown" };
  }

  /** Undefined without an answer in time: a kernel that cannot answer is a reason to hand back, so nothing waits for it. */
  async #readHeld({ fence, row }: { fence: FenceStore; row: Readonly<Enrolment> }, paseo: Api) {
    if (!row.primaryFence) return;
    return Promise.race([this.#swarmOf(fence, row, paseo).held().catch(() => undefined), sleep(heldLimitMs, undefined, { ref: false })]);
  }

  /** Start a switch or a hand-back. The run goes on after the answer, and `state` shows it. */
  async start(input: RpcInput<typeof kernelStartRpc>, paseo: Api): Promise<RpcOutput<typeof kernelStartRpc>> {
    return primaryActivationEnabled ? this.startRun(input, paseo) : { state: "unavailable" };
  }

  private async startRun(input: RpcInput<typeof kernelStartRpc>, paseo: Api): Promise<RpcOutput<typeof kernelStartRpc>> {
    const { workspaceId } = input;
    try {
      const located = await this.#panelRow(workspaceId, paseo);
      if (input.to === "native") {
        if (!located.row.primaryFence) throw new PrimaryUnavailable("fence_missing");
        if (input.seen) {
          const seen = new Set(input.seen), held = await this.#readHeld(located, paseo);
          if (held?.some(({ seq }) => !seen.has(seq))) return { state: "changed" };
        }
        return this.#launch(located.row.key, paseo, () => this.runHandback(located.row.key, paseo, {}));
      }
      if (behaviourDifferences.some(item => !input.confirmed.includes(item))) return { state: "changed" };
      // Nobody confirms a list that has changed since.
      const found = await this.runCheck(workspaceId, paseo);
      if (checkDigest(found) !== input.digest) return { state: "changed" };
      if (found.reasons[0]) return { state: "refused", reason: found.reasons[0].reason };
      const out = found.waiting.flatMap(message => message.out ? [message.seq] : []);
      if (out.length && !input.giveUp) return { state: "changed" };
      return this.#launch(located.row.key, paseo, () => this.runSwitch({ workspaceId }, paseo,
        { confirmedDifferences: [...behaviourDifferences], endBackgroundWork: input.endBackgroundWork, givenUp: new Set(out) }));
    } catch (error) { return { state: "refused", reason: codeOf(error) }; }
  }

  /** Continue or cancel what is open, or name the commands for the terminal. */
  async run(input: RpcInput<typeof kernelRunRpc>, paseo: Api): Promise<RpcOutput<typeof kernelRunRpc>> {
    return primaryActivationEnabled ? this.runAction(input, paseo) : { state: "unavailable" };
  }

  private async runAction({ workspaceId, action }: RpcInput<typeof kernelRunRpc>, paseo: Api): Promise<RpcOutput<typeof kernelRunRpc>> {
    try {
      const { row: { key } } = await this.#panelRow(workspaceId, paseo);
      if (action === "commands" || action === "prepare_again") {
        const { status, prepare, downgrade } = await this.offlineCommands(key, paseo, { prepareAgain: action === "prepare_again" });
        return { state: "commands", status, prepare, downgrade };
      }
      if (action === "cancel" && this.cancelSwitch(key)) return { state: "started" };
      return this.#launch(key, paseo, () => this.resumeRun(key, paseo, action));
    } catch (error) { return { state: "refused", reason: codeOf(error) }; }
  }

  async reload({ workspaceId, agentId, ...choice }: RpcInput<typeof kernelReloadRpc>, paseo: Api): Promise<RpcOutput<typeof kernelReloadRpc>> {
    return primaryActivationEnabled ? this.reloadSession(workspaceId, agentId, choice, paseo) : { state: "unavailable" };
  }

  private async reloadSession(workspaceId: string, agentId: string, choice: ReloadChoice, paseo: Api): Promise<RpcOutput<typeof kernelReloadRpc>> {
    try {
      const { row: { key } } = await this.#panelRow(workspaceId, paseo);
      const answer = await this.requestReload(key, agentId, choice, paseo);
      return answer.state === "refused" ? { state: "refused", reason: answer.cause.cause } : answer;
    } catch (error) { return { state: "refused", reason: codeOf(error) }; }
  }

  async #panelRow(workspaceId: string, paseo: Api) {
    const located = await this.#located(paseo, rows => {
      const own = rows.filter(row => !row.retired && row.workspaceId === workspaceId);
      return own.find(row => row.primaryFence) ?? own[0];
    });
    if (!located) throw new PrimaryUnavailable("enrolment_missing");
    return located;
  }

  #launch(key: string, paseo: Api, work: () => Promise<SwitchResult | HandbackResult | undefined>): { state: "started" } | { state: "refused"; reason: string } {
    if (this.#runs.has(key) || this.#launching.has(key)) return { state: "refused", reason: "transition_in_progress" };
    this.#launching.add(key);
    this.#failed.delete(key);
    void work().catch(error => {
      const code = codeOf(error);
      this.#failed.set(key, failureOf(error));
      this.#logOnce(key, `the run did not finish (${code === "failed" ? String(error).replace(/\s+/g, " ").slice(0, 300)
        // The code alone does not say which settings the user has to look at.
        : error instanceof DefinitionRefused && error.fields.length ? `${code}: ${error.fields.join(", ").slice(0, 300)}` : code})`);
    }).finally(() => { this.#launching.delete(key); this.#retryLater(); });
    return { state: "started" };
  }

  /** Keep how a run ended, for the panel. */
  async #keepResult(key: string, to: "kernel" | "native", result: SwitchResult | HandbackResult) {
    const last: LastRun = { to, at: Date.now(), state: result.state, messages: result.state === "switched" ? result.messages : [],
      ...(result.state === "cancelled" && { reason: result.reason }) };
    this.#last.set(key, last);
    const row = this.#snapshot.state === "ready" ? this.#snapshot.index.enrolments.find(item => item.key === key) : undefined;
    const fence = row && [...this.#fences.values()].find(item => item.scope.swarmId === row.swarmId);
    if (fence) await saveLastRun(fence, last).catch(error => this.#logOnce(key, `the result of the last run was not saved (${String(error).slice(0, 200)})`));
  }

  /** Carry out one choice for one item, or name the command that approves it. */
  async decide(input: DecisionInput, paseo: Api): Promise<DecisionResult> {
    return primaryActivationEnabled ? this.runDecision(input, paseo) : { state: "unavailable" };
  }

  /** Give up the approval that a card asked for. The kernel is not needed for this. */
  async withdraw(input: DecisionInput, paseo: Api): Promise<WithdrawResult> {
    return primaryActivationEnabled ? this.runWithdrawal(input, paseo) : { state: "unavailable" };
  }

  private async runWithdrawal(input: DecisionInput, paseo: Api): Promise<WithdrawResult> {
    try {
      const located = await this.#decisionRow(input.workspaceId, paseo);
      if (!located || !this.paths) return { state: "kept" };
      const maker = this.#decisions ??= new DecisionMaker(new ApprovalStore(this.paths));
      return { state: await maker.withdraw(located.fence, input) ? "withdrawn" : "kept" };
    } catch (error) {
      this.#logOnce(input.workspaceId, `the approval was not withdrawn (${String(error).replace(/\s+/g, " ").slice(0, 300)})`);
      return { state: "kept" };
    }
  }

  /** Why a decision was refused. A reason that the panel has no text for is logged, and reads as a failure, never as a missing kernel. */
  #refusalOf(key: string, error: unknown): DecisionRefusal {
    if (silent(error)) return "kernel_unavailable";
    const code = codeOf(error);
    // The codes of the ledger's commands are named like some of the running kernel's, which mean something else.
    const known = error instanceof KernelClientError && !error.reason ? undefined : decisionRefusals.find(item => item === code);
    if (!known) this.#logOnce(key, `decision refused (${code === "failed" ? String(error).replace(/\s+/g, " ").slice(0, 300) : code})`);
    return known ?? "failed";
  }

  private async listDecisions(workspaceId: string, paseo: Api, look?: (trusted: Trusted) => Promise<void>): Promise<Decisions> {
    let refusal: DecisionRefusal | undefined;
    try {
      const located = await this.#decisionRow(workspaceId, paseo);
      if (!located) return { items: [] };
      const list = async (trusted?: Trusted) => {
        const place = { ...await this.#decisionPlace(located, paseo, trusted), offline: refusal === "kernel_unavailable" };
        const unsaved = place.charge === "paseo" ? await unsavedMessages(located.fence) : undefined;
        return { items: await listDecisions(place), ...(unsaved && { unsaved }) };
      };
      const found = await this.#withFence({ key: located.row.key }, paseo, "decide", async trusted => {
        await look?.(trusted);
        return list(trusted);
      }).catch(error => {
        refusal = this.#refusalOf(located.row.key, error);
        return undefined;
      });
      // What this host knows is worth showing also without the kernel.
      return found ?? { ...await list(), ...(refusal && { refusal }) };
    } catch (error) { return { items: [], refusal: refusal ?? this.#refusalOf(workspaceId, error) }; }
  }

  private async runDecision(input: DecisionInput, paseo: Api): Promise<DecisionResult> {
    let located: { row: Enrolment; fence: FenceStore } | undefined;
    try {
      located = await this.#decisionRow(input.workspaceId, paseo);
      if (!located || !this.paths) return { state: "changed" };
      const maker = this.#decisions ??= new DecisionMaker(new ApprovalStore(this.paths)), found = located;
      const result = await this.#withFence({ key: found.row.key }, paseo, "decide", async trusted =>
        maker.decide(await this.#decisionPlace(found, paseo, trusted), input));
      if (result?.state === "decided") this.wakeDelivery(found.fence);
      return result ?? { state: "changed" };
    } catch (error) {
      const reason = this.#refusalOf(located?.row.key ?? input.workspaceId, error);
      if (reason !== "kernel_unavailable" || !located || !this.#decisions) return { state: "refused", reason };
      return this.#decideOffline(this.#decisions, located, input, paseo).catch(failed => ({ state: "refused" as const, reason: this.#refusalOf(input.workspaceId, failed),
        ...(failed instanceof OfflineRefused && failed.command && { command: failed.command }) }));
    }
  }

  /** The marker of a dead kernel blocks the hand-back, and nobody can check a passphrase. The ledger says whether that is so. */
  async #decideOffline(maker: DecisionMaker, located: { row: Enrolment; fence: FenceStore }, input: DecisionInput, paseo: Api): Promise<DecisionResult> {
    const { row: { key }, fence } = located;
    const place = { ...await this.#decisionPlace(located, paseo), offline: true };
    const marker = await maker.offlineMarker(place, input);
    if (!marker) return { state: "refused", reason: "kernel_unavailable" };
    const trusted = await this.#trustedFence({ key }, paseo, "handback");
    if (!trusted) return { state: "changed" };
    // As a run, because only one command at a time can use the ledger. It starts nothing that a restart would go on with.
    return this.#oneRun(key, paseo, false, async run => {
      const authority = await (await this.#offlineKernel(trusted, run, paseo)).mode(), { record } = authority;
      // Only the human at the terminal can have done that, with the passphrase. An earlier hand-back does not count.
      const outcome = switchOutcome(authority, await this.#readFence(fence));
      if (outcome?.kind === "unchanged") throw new EffectsBlocked("downgrade_required");
      if (outcome?.kind !== "downgraded" || record.mode_revision <= marker.modeRevision) throw new PrimaryUnavailable("revision_mismatch");
      const worker = await this.#workerFor(trusted.paths.control, { state: "ready", index: this.#ready() }, record.worker_generation);
      return maker.recordOffline({ ...place, gate: this.#gateFor(worker) }, marker);
    }, false);
  }

  private wakeDelivery(fence: FenceStore) { this.#managed.get(fence)?.wake(); }

  /** Undefined for a Swarm that has never been switched. */
  async #decisionRow(workspaceId: string, paseo: Api) {
    const located = await this.#located(paseo, rows => {
      const found = rows.filter(row => !row.retired && row.workspaceId === workspaceId);
      return found.find(row => row.primaryFence) ?? found[0];
    });
    return located && await lstat(located.fence.directory).then(() => located, error => { if (missing(error)) return undefined; throw error; });
  }

  /** Before the user decides, they look into the conversation that had the message. That can be an earlier session of the member. */
  async #uncertain(fence: FenceStore, row: Enrolment, paseo: Api, root: string) {
    const [messages, recipient] = [await this.#swarmOf(fence, row, paseo).uncertain(), await savedRecipients(root, row.teamId)];
    return messages.map(({ message, agentId }) => ({ message, agentId: recipient(message.delivery.delivery_id, agentId) }));
  }

  async #decisionPlace({ row, fence }: { row: Enrolment; fence: FenceStore }, paseo: Api, trusted?: Trusted): Promise<DecisionPlace> {
    const record = await this.#readFence(fence);
    // After a downgrade in the terminal, the hand-back on this host comes first.
    const returned = trusted && record.mode === "kernel_primary" && (await modeOf(trusted.connection, fence.scope.swarmId)).record.authority !== "kernel";
    const charge = this.#runs.has(row.key) || record.phase !== "stable" || (row.primaryFence && record.release) || returned ? undefined
      : record.mode === "kernel_primary" ? "kernel" : "paseo";
    const loop = this.#managed.get(fence);
    const status = loop?.serving ? loop.loopStatus : undefined;
    const root = async () => realpath((await projectOf(paseo, row)).root);
    return { fence, gate: trusted ? this.#gateFor(trusted.worker) : this.#gate ?? new EffectGate(), ...(charge && { charge }),
      ...(trusted && { kernel: { connection: trusted.connection, workerNumber: trusted.worker.number } }),
      // A loop gives up a record only after it has tried to settle it itself.
      ...(this.#runs.has(row.key) ? { busy: "switch_running" as const }
        : status && !(status.state === "blocked" && status.reason && settlesNothing.has(status.reason)) ? { busy: "recovering" as const } : {}),
      messages: async () => charge !== "kernel" ? uncertainKernelMessages(await root(), row.teamId)
        : trusted ? this.#uncertain(fence, row, paseo, await root()) : [],
      live: agentId => paseo.agents.ref(agentId).refresh().then(found => !!found && !found.agent.archivedAt, () => true),
      settled: async deliveryId => settleKernelMessage(await root(), row.teamId, deliveryId),
      approvals: { directory: this.paths!.approvals, kernelHome: fence.scope.kernelHome, ...(trusted?.values.binaryPath && { binary: trusted.values.binaryPath }) } };
  }

  async beforeReset(workspaceId: string, paseo: Api, memberId?: string): Promise<{ agentId: string } | undefined> {
    return this.#withFence({ workspaceId }, paseo, "reset", async trusted => {
      const { connection, fence, worker } = trusted;
      if (!primaryActivationEnabled || !memberId || !this.resolveResetHost) throw new PrimaryUnavailable("reset_not_wired");
      const host = await this.resolveResetHost(paseo, workspaceId, memberId);
      if (!host || host.target.workspaceRef !== workspaceId) throw new PrimaryUnavailable("reset_not_wired");
      return this.#withoutLoop(trusted, async operations => {
        const driver = await this.#driver(trusted, paseo);
        try { return await operations.reset(connection, await openAs("driver", driver), worker, memberId, host); }
        finally { driver.close(); }
      });
    });
  }

  /**
   * A turn ended, a session opened or the app read a Swarm: wake the running loops, and start those that should run. Delivery
   * also starts again this way after a plugin or daemon restart. This never fails and never waits.
   */
  wake(paseo: Api) {
    if (!primaryActivationEnabled) return;
    void this.serveSwitched(paseo);
  }

  /**
   * Any RPC, hook or tool of this plugin was called. The first call after a plugin start looks for switched Swarms. After that,
   * this only compares what is in memory, and starts the loops that are missing.
   */
  called(paseo: Api) {
    if (primaryActivationEnabled) this.startMissing(paseo);
  }

  private startMissing(paseo: Api) {
    if (!this.#known) this.#start(paseo, "first");
    else if (this.#missing().length) this.#start(paseo, "missing");
  }

  /** Switched Swarms that should have a loop and have none. They stay known while the host's records cannot be read. */
  #missing() {
    return (this.#known ?? []).filter(({ key, swarmId, primaryFence, retired }) => primaryFence && !retired && !this.#open.has(key)
      && !this.#runs.has(key) && !this.#launching.has(key) && !this.#held.has(swarmId) && !this.#serving(swarmId).length);
  }

  /** Paseo may not call the plugin again for a long time, so a Swarm without a loop needs a timer. It never outlives its reason. */
  #retryLater() {
    if (this.#stopped || !this.#missing().length) {
      clearTimeout(this.#retry);
      this.#retry = undefined;
    } else this.#retry ??= setTimeout(() => {
      this.#retry = undefined;
      if (!this.#paseo || !this.#start(this.#paseo, "missing")) this.#retryLater();
    }, retryIntervalMs);
  }

  /** For the plugin's cleanup. A native call that still runs at the limit keeps its record for the next worker. */
  async stop() {
    this.#stopped = true;
    this.#retryLater();
    // A switch leaves its saved record, and the next start continues there.
    this.#stopping.abort();
    await Promise.race([Promise.all([...this.#runs.values()].map(run => run.ended)), sleep(stopLimitMs, undefined, { ref: false })]);
    await Promise.all([...this.#managed.values()].map(operations => operations.stopServing(stopLimitMs)));
    for (const reader of this.#readers.values()) void reader.then(client => client.close(), () => {});
    this.#readers.clear();
  }

  async switched(paseo: Api, target: NativeTarget) {
    if (!primaryActivationEnabled || !await nativeFence(paseo, target)) return;
    return this.findSwitched(paseo, target);
  }

  /** The row and its fence, from the host's records and settings alone. */
  async #located(paseo: Api, find: (rows: readonly Enrolment[]) => Enrolment | undefined) {
    this.#paseo = paseo;
    const snapshot = await this.#witness();
    if (snapshot.state === "unavailable" || !this.paths) throw new PrimaryUnavailable("fence_untrusted");
    const row = snapshot.state === "ready" ? find(snapshot.index.enrolments) : undefined;
    if (!row) return;
    if (row.retired) throw new PrimaryUnavailable("fence_untrusted");
    const settings = await this.settings.read();
    const kernelHome = settings.status === "ready" ? settings.values.kernelHome : undefined;
    if (!absolutePath(kernelHome)) throw new PrimaryUnavailable(kernelHome ? "kernel_configuration_invalid" : "kernel_home_not_configured");
    return { row, fence: this.#fenceFor(this.#ready().installation, row, kernelHome, this.paths) };
  }

  async opened(paseo: Api, target: NativeTarget, agentId: string) {
    if (!primaryActivationEnabled) return;
    return this.recordOpened(paseo, target, agentId);
  }

  private async recordOpened(paseo: Api, target: NativeTarget, agentId: string) {
    const located = await this.#located(paseo, rows => protectedEnrolment(rows, target));
    if (!located) return;
    const record = await located.fence.inspect();
    if (record.phase !== "stable" || record.mode !== "kernel_primary") return;
    await new SessionReloads(located.fence).update(record.revisions.mode, agentId, () => undefined);
  }

  #reloadCauses(key: string) {
    let seen = this.causes.get(key);
    if (!seen) this.causes.set(key, seen = new Map());
    return seen;
  }

  async #openReloads(key: string, paseo: Api) {
    const located = await this.#located(paseo, rows => rows.find(row => row.key === key && row.primaryFence && !row.retired));
    const record = located && await located.fence.inspect();
    if (!located || record?.phase !== "stable" || record.mode !== "kernel_primary") return;
    const reloads = new SessionReloads(located.fence), modeRevision = record.revisions.mode;
    return { located, reloads, modeRevision, sessions: (await reloads.open(modeRevision)).map(({ memberId, agentId }) =>
      ({ memberId, agentId, cause: this.#reloadCauses(key).get(agentId) ?? { cause: "not_checked" as const } })) };
  }

  /** The sessions that may still use Paseo messages, each with the cause that the Driver loop saw last. */
  async waitingReloads(key: string, paseo: Api) { return (await this.#openReloads(key, paseo))?.sessions ?? []; }

  /** Reload one session at the next look. The loop applies the same rule to what it finds then. */
  async reloadNow(key: string, agentId: string, choice: ReloadChoice, paseo: Api) {
    if (!primaryActivationEnabled) throw new PrimaryUnavailable("transition_not_wired");
    return this.requestReload(key, agentId, choice, paseo);
  }

  private async requestReload(key: string, agentId: string, choice: ReloadChoice, paseo: Api) {
    const open = await this.#openReloads(key, paseo);
    const session = open?.sessions.find(item => item.agentId === agentId);
    if (!open || !session) return { state: "not_waiting" as const };
    if (!mayReloadNow(session.cause, choice)) return { state: "refused" as const, cause: session.cause };
    await open.reloads.request(open.modeRevision, agentId, choice);
    this.#managed.get(open.located.fence)?.wake();
    return { state: "requested" as const };
  }

  async stopWhileSwitching(paseo: Api, target: NativeTarget, request: StopRequest) {
    if (!primaryActivationEnabled) return;
    return this.stopOpenSwitch(paseo, target, request);
  }

  private async stopOpenSwitch(paseo: Api, target: NativeTarget, request: StopRequest): Promise<SwitchStopAnswer | undefined> {
    const located = await this.#located(paseo, rows => protectedEnrolment(rows, target));
    if (!located) return;
    const { row: { key }, fence } = located;
    return this.#oneStop(fence, async () => {
      const stopped = await this.#switchStop(fence, key, paseo, request);
      if (stopped.state === "outdated") throw new EffectsBlocked("transition_changed");
      if (stopped.state !== "native") return stopped;
      // The switch is over. Its run may still wait for the passphrase.
      this.cancelSwitch(key);
      // The click is saved. Whatever fails now, the next wake continues with it.
      const ended = await this.#runClick(key, paseo).catch(error => {
        this.#logStop(fence, error);
        return undefined;
      });
      return ended ? { state: "switch_cancelled", ...ended } : { state: "after_switch" };
    });
  }

  async stopPending(paseo: Api, target: NativeTarget) {
    if (!primaryActivationEnabled) return false;
    return this.savedStop(paseo, target);
  }

  /** As `#located`, also for a Swarm that Paseo serves. Undefined without readable records or settings. */
  #enrolled(paseo: Api, target: NativeTarget) {
    return this.#located(paseo, rows => {
      const found = protectedEnrolment(rows.filter(row => !row.retired).map(row => ({ ...row, primaryFence: true as const })), target);
      return rows.find(row => row.key === found?.key);
    }).catch(error => {
      if (error instanceof PrimaryUnavailable) return undefined;
      throw error;
    });
  }

  async unsavedMessages(paseo: Api, target: NativeTarget) {
    if (!primaryActivationEnabled) return;
    return this.stillInKernel(paseo, target);
  }

  private async stillInKernel(paseo: Api, target: NativeTarget) {
    const located = await this.#enrolled(paseo, target);
    const found = located && await unsavedMessages(located.fence);
    if (found) void this.#keepMessages(located.row.key, paseo);
    return found;
  }

  /** After a hand-back, copy the kernel's messages into the Project. Nothing waits for this, and the next read of the Feed tries again. */
  async #keepMessages(key: string, paseo: Api) {
    if (this.#stopped || Date.now() < (this.#nextCopy.get(key) ?? 0)) return;
    this.#nextCopy.set(key, Date.now() + copyIntervalMs);
    // `#withFence` logs the cause of a failed connection.
    await this.#withFence({ key }, paseo, "feed", async ({ fence, connection }) => {
      if (!await unsavedMessages(fence)) return;
      const { projectId, workspaceId, teamId, swarmId } = this.#ready().enrolments.find(row => row.key === key)!;
      const root = await realpath((await projectOf(paseo, { projectId })).root);
      const [runtime, generated] = await Promise.all([readResearchRuntime(root, teamId), generatedSessions(fence).catch(() => undefined)]);
      const agents = new Map([...generated ?? [], ...(runtime?.members ?? []).map(({ id, agentId }) => ({ memberId: id, agentId }))]
        .flatMap(({ memberId, agentId }) => agentId ? [[memberId, agentId] as const] : []));
      await saveKernelMessages(fence, connection, swarmId, root, teamId, agents, messages => noteKernelExpiry({ root, projectId, workspaceId, teamId },
        messages.flatMap(({ seq, deliveryId, deliveryStatus, fromMemberId, toMemberId }) => {
          const openAgentId = agents.get(fromMemberId);
          return deliveryStatus === "expired" ? [{ seq, deliveryId, senderMemberId: fromMemberId, recipient: toMemberId, returned: true as const, ...(openAgentId && { openAgentId }) }] : [];
        })));
    }).catch(() => {});
  }

  private async savedStop(paseo: Api, target: NativeTarget) {
    // Without a saved click to find, the native guard decides.
    const located = await this.#enrolled(paseo, target);
    if (!located) return false;
    const click = await this.#clicks(located.fence).read();
    return !!click && !click.targets;
  }

  /** Names the sessions that a saved click still has to end. One that cannot be read counts as running. */
  async #stillRunning(paseo: Api, { targets }: StopClick) {
    if (!targets) return " It has not chosen its sessions yet.";
    const running = await Promise.all(targets.flatMap(({ memberId, agentIds }) => agentIds.map(async agentId => {
      const found = await paseo.agents.ref(agentId).refresh().then(value => ({ value }), () => undefined);
      return !found || (found.value && !found.value.agent.archivedAt) ? [`${memberId} (${agentId})`] : [];
    })));
    return running.flat().length ? ` Still running: ${running.flat().join(", ")}.` : "";
  }

  #clicks(fence: FenceStore) {
    return new StopClicks(fence, line => this.log(`Swarm ${fence.scope.swarmId}: ${line}`));
  }

  #logStop(fence: FenceStore, error: unknown) {
    this.log(`Swarm ${fence.scope.swarmId}: the saved Stop All has not finished (${
      error instanceof PrimaryUnavailable || error instanceof EffectsBlocked ? error.reason : String(error).replace(/\s+/g, " ").slice(0, 300)})`);
  }

  #oneStop<T>(fence: FenceStore, work: () => Promise<T>): Promise<T> {
    const run = (this.#stops.get(fence) ?? Promise.resolve()).then(work, work);
    this.#stops.set(fence, run.catch(() => {}));
    return run;
  }

  /** This ends no loop and does not wait for a running transition: the Swarm's gate orders their steps. */
  async #switchStop(fence: FenceStore, key: string, paseo: Api, request: StopRequest, resumed?: StopClick): Promise<SwitchStop> {
    const clicks = this.#clicks(fence);
    const local = await fence.inspect().catch(() => undefined);
    const recorded = !resumed && local && await stopAfterRecordedHandback(local, clicks, request);
    if (recorded) return recorded;
    const answer = await this.#withFence({ key }, paseo, "stop", ({ worker, connect }) => stopDuringSwitch({ fence, clicks, connect,
      planner: this.#operations(fence, worker).transition, log: this.log, limitMs: memberStopLimitMs }, request, resumed)).catch(async error => {
      // An earlier click still waits, so the answer is not that nothing will happen.
      const earlier = error instanceof PrimaryUnavailable && request.scope === "stop_all" && await clicks.read().catch(() => undefined);
      if (earlier) return waitingFor(earlier);
      throw error;
    });
    if (!answer) throw new PrimaryUnavailable("kernel_unavailable");
    return answer;
  }

  /** Continue with the saved click of this Swarm, if there is one. Undefined: there is none, or it still waits. */
  async #runClick(key: string, paseo: Api): Promise<NativeStopResult | undefined> {
    const find = () => this.#located(paseo, rows => rows.find(row => row.key === key && !row.retired));
    let located = await find();
    if (!located) return;
    const { fence } = located;
    const clicks = this.#clicks(fence);
    const click = await clicks.read();
    if (!click) return;
    if (located.row.primaryFence) {
      if ((await this.#switchStop(fence, key, paseo, { scope: "stop_all" }, click)).state !== "native") return;
      located = await find();
      if (!located) return;
    }
    const local = await fence.inspect();
    if (local.phase !== "stable" || local.mode === "kernel_primary" || local.revisions.mode !== click.waitsFor.modeRevision) {
      this.log(`Swarm ${fence.scope.swarmId}: a saved Stop All belongs to an earlier switch and was dropped.`);
      await clicks.remove(click);
      return;
    }
    if (!this.nativeStop) throw new PrimaryUnavailable("transition_not_wired");
    const ended = await this.nativeStop(paseo, located.row.workspaceId, clicks, click);
    if (!ended.failed.length) await clicks.remove(click);
    return ended;
  }

  /** After a transition, and on every wake. Each failure is logged once, and the next wake tries again. */
  async #resumeClick(key: string, paseo: Api) {
    if (this.#stopped) return;
    const located = await this.#located(paseo, rows => rows.find(row => row.key === key && !row.retired)).catch(() => undefined);
    if (!located) return;
    const { fence } = located;
    const name = `stop:${key}`;
    try {
      const ended = await this.#oneStop(fence, () => this.#runClick(key, paseo));
      if (ended?.failed.length) throw new EffectsBlocked("sessions_not_archived");
      this.#refused.delete(name);
    } catch (error) {
      const reason = error instanceof PrimaryUnavailable || error instanceof EffectsBlocked ? error.reason : String(error);
      // The records were not readable just now. Without a saved click there is no Stop All to speak of.
      const saved = await this.#clicks(fence).read().then(click => !!click, () => undefined);
      if (saved === false) return void this.#refused.delete(name);
      if (this.#refused.get(name) !== reason) {
        if (saved) this.#logStop(fence, error);
        else this.log(`Swarm ${fence.scope.swarmId}: whether a Stop All is saved cannot be read (${reason.replace(/\s+/g, " ").slice(0, 300)})`);
      }
      this.#refused.set(name, reason);
    }
  }

  private async findSwitched(paseo: Api, target: NativeTarget) {
    const located = await this.#located(paseo, rows => protectedEnrolment(rows, target));
    if (!located) return;
    const { row, fence } = located;
    const record = await this.#readFence(fence);
    if (record.phase !== "stable" || record.mode !== "kernel_primary" || record.release) {
      this.#forget(row.swarmId);
      return;
    }
    return this.#swarmOf(fence, row, paseo);
  }

  #swarmOf(fence: FenceStore, row: Readonly<Enrolment>, paseo: Api) {
    let swarm = this.#switched.get(fence);
    if (!swarm) {
      const { key, swarmId, nodeId } = row;
      const bindings = this.bindings(paseo);
      const served = async () => {
        await this.serveSwitched(paseo);
        const operations = this.#managed.get(fence);
        if (!operations) throw new EffectsBlocked("kernel_unavailable");
        return operations;
      };
      swarm = new SwitchedSwarm(swarmId, nodeId, {
        reader: () => this.#reader(fence, key, paseo),
        bindings: members => {
          const current = this.#ready().enrolments.find(item => item.key === key);
          if (!current) throw new EffectsBlocked("enrolment_changed");
          return bindings(fence, current, members);
        },
        send: async (params, limitMs) => (await served()).send(params, limitMs),
        terminate: async (params, limitMs) => (await served()).terminate(params, limitMs),
        fence,
      });
      this.#switched.set(fence, swarm);
    }
    return swarm;
  }

  /** Close the connection for reads. If the kernel stays in charge, the next read opens another one. */
  #forget(swarmId: string) {
    for (const [fence, opening] of this.#readers) {
      if (fence.scope.swarmId !== swarmId) continue;
      this.#readers.delete(fence);
      void opening.then(client => client.close(), () => {});
    }
    for (const fence of this.#switched.keys()) if (fence.scope.swarmId === swarmId) this.#switched.delete(fence);
  }

  async #reader(fence: FenceStore, key: string, paseo: Api) {
    let opening = this.#readers.get(fence);
    if (!opening) {
      if (this.#stopped) throw new EffectsBlocked("kernel_unavailable");
      opening = this.#withFence({ key }, paseo, "serve", trusted => this.#client("operator", trusted, paseo)).then(client => {
        if (!client) throw new EffectsBlocked("fence_changed");
        return client;
      });
      this.#readers.set(fence, opening);
    }
    try { return await (await opening).openV03(); }
    catch (error) {
      // The next read checks the host and the settings again.
      if (this.#readers.get(fence) === opening) this.#readers.delete(fence);
      void opening.then(client => client.close(), () => {});
      throw error;
    }
  }

  private async serveSwitched(paseo: Api) {
    for (const operations of this.#managed.values()) operations.wake();
    return this.#start(paseo, "wake");
  }

  /**
   * One attempt at a time. Undefined: it is too early. A wake does everything. The first call after a plugin start also goes on
   * with open runs, but reads nothing about a Swarm that Paseo runs. `missing` only starts loops and finishes what the kernel has committed.
   */
  #start(paseo: Api, by: "wake" | "first" | "missing") {
    const now = Date.now();
    if (this.#stopped || this.#starting || now < this.#nextStart || (by !== "wake" && now < this.#nextMissing)) return this.#starting;
    // A wake does more than the others, so it never waits for their limit.
    if (by === "wake") this.#nextStart = now + startIntervalMs; else this.#nextMissing = now + startIntervalMs;
    this.#starting = this.#startLoops(paseo, by).catch(() => {}).finally(() => {
      this.#starting = undefined;
      this.#retryLater();
    });
    return this.#starting;
  }

  async #startLoops(paseo: Api, by: "wake" | "first" | "missing") {
    this.#paseo = paseo;
    const snapshot = await this.#witness();
    if (snapshot.state !== "ready") return;
    for (const { key, swarmId, primaryFence, retired } of by === "missing" ? this.#missing() : snapshot.index.enrolments) {
      if (retired || this.#held.has(swarmId)) continue;
      // A delivery loop does not wait for this.
      if ((by === "wake" || (by === "first" && primaryFence)) && !this.#resuming.has(key)) {
        this.#resuming.add(key);
        void this.#resumeClick(key, paseo).finally(() => this.#resuming.delete(key));
      }
      if (!primaryFence) continue;
      if (this.#serving(swarmId).length) continue;
      try {
        if (await this.#resumeSwitch(key, paseo, by === "missing").catch(() => false)) continue;
        await this.#withFence({ key }, paseo, "serve", async trusted => this.#serve(trusted, key, paseo));
        this.#refused.delete(key);
      } catch (error) {
        // The next wake tries again.
        const reason = error instanceof PrimaryUnavailable ? error.reason : "kernel_unavailable";
        if (this.#refused.get(key) !== reason) this.log(`Swarm ${swarmId}: kernel delivery not started (${reason})`);
        this.#refused.set(key, reason);
      }
    }
  }

  async #serve(trusted: Trusted, key: string, paseo: Api) {
    const { fence, worker } = trusted;
    const { swarmId } = fence.scope;
    if (this.#stopped || this.#held.has(swarmId)) return;
    const row = () => this.#protectedRow(key);
    let operator: KernelClient | undefined;
    const bindings = this.bindings(paseo);
    const adapter = this.#adapter(fence, row, paseo, async () => {
      if (!operator) throw new EffectsBlocked("kernel_unavailable");
      return operator.openV03();
    });
    const updatePending = async (agentId: string) => {
      const { projectId, teamId } = row();
      const runtime = await readResearchRuntime(await realpath((await projectOf(paseo, { projectId })).root), teamId);
      const found = runtime?.members.find(member => member.agentId === agentId);
      return !found || !!(found.pendingFingerprint || found.pendingSettings || found.reloadPending);
    };
    const scope = this.#scopeOf(row, paseo);
    const expired = new ExpiryWatch(() => this.#swarmOf(fence, row(), paseo).expired(), async messages => noteKernelExpiry(await scope(), messages));
    this.#operations(fence, worker).serve({ worker, host: adapter, log: this.log,
      notice: async ({ members, queued }) => {
        const outages = new Map(members.flatMap(({ member_id, availability }) => availability ? [[member_id, availability] as const] : []));
        const results = await Promise.allSettled([outages.size ? scope().then(place => noticeOutages(place, paseo, outages)) : undefined, expired.look(queued, Date.now())]);
        for (const result of results) if (result.status === "rejected") throw result.reason;
      },
      maintain: attachment => reloadNextSession({ teamId: row().teamId, fence, gate: this.#gateFor(worker), paseo, log: this.log, updatePending,
        reloading: this.#reloading, seen: this.#reloadCauses(key), unclear: () => this.#swarmOf(fence, row(), paseo).unclear(),
        bindings: members => bindings(fence, row(), members) }, attachment), connect: async wake => {
      // Every connection reads the settings again, so a new token needs no restart.
      const settings = await this.settings.read();
      if (settings.status !== "ready") throw new PrimaryUnavailable("kernel_configuration_invalid");
      const current = { ...trusted, values: settings.values };
      operator = await this.#client("operator", current, paseo);
      return { operator, driver: await this.#client("driver", current, paseo, wake) };
    } });
  }

  /** An idle loop asks for this on every pass, and a Project keeps its folder. */
  #scopeOf(row: () => Enrolment, paseo: Api) {
    let root: string | undefined;
    return async (): Promise<QueueScope> => {
      const { projectId, workspaceId, teamId } = row();
      return { root: root ??= await realpath((await projectOf(paseo, { projectId })).root), projectId, workspaceId, teamId };
    };
  }

  #adapter(fence: FenceStore, row: () => Enrolment, paseo: Api, operator: () => Promise<KernelV03Connection>) {
    const bindings = this.bindings(paseo);
    return new PaseoAdapter(paseo, row().teamId, {
      view: () => readSwarmView(fence.scope.swarmId, async params => (await operator()).request("swarm.status", params),
        members => bindings(fence, row(), members)),
      created: () => unboundSessions(fence), reloading: this.#reloading, log: this.log,
      turns: memberTurns(this.#scopeOf(row, paseo), async () => (await researchContext({ workspaceId: row().workspaceId }, paseo)).own?.team.orchestratorMemberId),
    });
  }

  /** By Swarm and not by fence, because the settings can name another kernel home while a loop still runs on the old one. */
  #serving(swarmId: string) {
    return [...this.#managed].flatMap(([fence, operations]) => fence.scope.swarmId === swarmId && operations.serving ? [operations] : []);
  }

  /** End the loop before work that needs the Swarm for itself, and keep it off until that work has ended. */
  async #withoutLoop<T>({ connection, fence, worker }: Pick<Trusted, "fence" | "worker"> & Partial<Pick<Trusted, "connection">>, work: (operations: ManagedPrimary) => Promise<T>) {
    const { swarmId } = fence.scope;
    const operations = this.#operations(fence, worker);
    if (this.#held.has(swarmId)) throw new EffectsBlocked("transition_in_progress");
    this.#held.add(swarmId);
    try {
      const loops = this.#serving(swarmId);
      // `quiesce` ends the loop of this fence.
      const ended = await Promise.all(loops.filter(loop => loop !== operations).map(loop => loop.stopServing(stopLimitMs)));
      if (ended.includes(false)) throw new EffectsBlocked("driver_not_quiesced");
      if (loops.length) {
        if (connection) await operations.quiesce(connection, stopLimitMs);
        // Without a kernel, nothing is attached. Only the native calls of this process count.
        else if (!await operations.stopServing(stopLimitMs)) throw new EffectsBlocked("driver_not_quiesced");
      }
      return await work(operations);
    } finally {
      this.#held.delete(swarmId);
      this.#nextStart = 0;
      this.#retryLater();
    }
  }

  /** Protect the enrolment, then create or reuse its fence. Nothing calls this before activation. */
  async withCutover<T>(workspaceId: string, paseo: Api, work: TransitionWork<T>) {
    if (!primaryActivationEnabled) throw new PrimaryUnavailable("transition_not_wired");
    return this.runTransition("cutover", { workspaceId }, paseo, work);
  }

  /** Switch a Swarm to the kernel. The result also comes when the user has not approved it in time. */
  async startSwitch(workspaceId: string, paseo: Api, choices: Pick<SwitchRunInput, "confirmedDifferences" | "endBackgroundWork" | "givenUp">): Promise<SwitchResult> {
    if (!primaryActivationEnabled) throw new PrimaryUnavailable("transition_not_wired");
    return this.runSwitch({ workspaceId }, paseo, choices);
  }

  /** Give a Swarm back to Paseo. The kernel goes on working until the user has approved it. */
  async startHandback(key: string, paseo: Api, choices: { nativeMode?: "off" | "shadow" } = {}): Promise<HandbackResult> {
    if (!primaryActivationEnabled) throw new PrimaryUnavailable("transition_not_wired");
    return this.runHandback(key, paseo, choices);
  }

  /** The commands for the terminal if the kernel cannot run any more. This asks the kernel nothing. `continueSwitch` finishes afterwards. */
  async offlineHandback(key: string, paseo: Api, choice: DowngradeChoice = {}) {
    if (!primaryActivationEnabled) throw new PrimaryUnavailable("transition_not_wired");
    return this.offlineCommands(key, paseo, choice);
  }

  private async offlineCommands(key: string, paseo: Api, choice: DowngradeChoice) {
    const located = await this.#located(paseo, rows => rows.find(row => row.key === key && row.primaryFence && !row.retired));
    if (!located) throw new PrimaryUnavailable("fence_missing");
    const settings = await this.settings.read();
    if (settings.status !== "ready") throw new PrimaryUnavailable("kernel_configuration_invalid");
    return downgradeCommands(located.fence, { kernelHome: located.fence.scope.kernelHome, binary: settings.values.binaryPath }, choice);
  }

  /** Give up a switch or a hand-back that runs in this process. False: there is none. */
  cancelSwitch(key: string) {
    const run = this.#runs.get(key);
    run?.cancel.abort();
    return !!run;
  }

  /**
   * Go on with a switch or a hand-back that a restart left open, or end it. Nothing that may have begun does that by itself.
   * This also accepts what another Operator, or a downgrade in the terminal, has changed.
   */
  async continueSwitch(key: string, paseo: Api, action: "continue" | "cancel"): Promise<SwitchResult | HandbackResult | undefined> {
    if (!primaryActivationEnabled) throw new PrimaryUnavailable("transition_not_wired");
    return this.resumeRun(key, paseo, action);
  }

  /** Undefined: the run had ended by itself before the user's click arrived, so nothing was left to do. */
  private async resumeRun(key: string, paseo: Api, action: "continue" | "cancel"): Promise<SwitchResult | HandbackResult | undefined> {
    const located = await this.#located(paseo, rows => rows.find(row => row.key === key && !row.retired));
    if (!located) throw new PrimaryUnavailable("fence_missing");
    if (!located.row.primaryFence) return;
    const cancelled = action === "cancel";
    return this.#keptRun(key, paseo, cancelled, async run => {
      let connected = false;
      const before = await located.fence.inspect().catch(() => undefined);
      const open = await this.runTransition("handback", { key }, paseo, (planner, connection, _drain, { fence }) => {
        connected = true;
        return settleAuthority({ fence, planner, connection }, this.cutoverHost(paseo));
      }).catch(error => {
        // Nobody can give up a switch without a kernel. A refusal by a running one is an answer, and the ledger would not help.
        if (connected || cancelled || !(error instanceof PrimaryUnavailable) || error.reason !== "kernel_unavailable") throw error;
        return "offline" as const;
      });
      if (open === "offline") return this.#finishOffline(run, key, paseo);
      if (!open) throw new PrimaryUnavailable("fence_missing");
      const still = await this.#located(paseo, rows => rows.find(row => row.key === key && row.primaryFence && !row.retired));
      if (still && before?.phase === "stable" && before.revision === open.revision && before.mode === "kernel_primary" && !before.release) return;
      // The switch of another Operator never committed, so it has ended already.
      if (!still || (open.phase === "stable" && open.mode === "kernel_primary" && !open.release)) {
        run.to = still ? "native" : "kernel";
        return { state: "cancelled", reason: "not_committed" };
      }
      return handsBack(open) ? this.#handback(run, key, paseo, { resume: true })
        : this.#switch(run, key, still.row.workspaceId, paseo, { resume: true });
    });
  }

  /** The kernel does not answer. After a downgrade in the terminal, its ledger has everything that the last steps need. */
  async #finishOffline(run: ActiveSwitch, key: string, paseo: Api): Promise<HandbackResult> {
    run.to = "native";
    const trusted = await this.#trustedFence({ key }, paseo, "handback");
    if (!trusted) throw new PrimaryUnavailable("fence_missing");
    const { fence, paths } = trusted;
    const kernel = await this.#offlineKernel(trusted, run, paseo);
    try {
      const { record } = await kernel.mode();
      const worker = await this.#workerFor(paths.control, { state: "ready", index: this.#ready() }, record.worker_generation);
      const result = await this.#withoutLoop({ fence, worker }, operations => finishOffline({ fence, planner: operations.transition, kernel,
        progress: step => { run.step = step; run.since = Date.now(); } }));
      this.#nextCopy.delete(key);
      return result;
    } finally {
      this.#forget(fence.scope.swarmId);
      await this.#resumeClick(key, paseo);
    }
  }

  /** The ledger of a stopped kernel, through the configured binary. */
  async #offlineKernel({ fence, paths, values: { binaryPath, binarySha256 } }: Pick<Trusted, "fence" | "paths" | "values">, run: ActiveSwitch, paseo: Api) {
    const { kernelHome } = fence.scope;
    if (!absolutePath(binaryPath) || !binarySha256 || !/^[a-f0-9]{64}$/.test(binarySha256)) throw new PrimaryUnavailable("kernel_configuration_invalid");
    await this.#checkPlatform([kernelHome]);
    const { binding } = await this.#readFence(fence);
    if (!binding) throw new EffectsBlocked("binding_missing");
    return new OfflineKernel(fence.scope, binding.operatorId, { binary: binaryPath,
      run: this.offlineCommand({ ...paths, kernel: kernelHome }, paseo, { path: binaryPath, sha256: binarySha256 }),
      signal: AbortSignal.any([run.cancel.signal, this.#stopping.signal]),
      progress: command => { run.step = { step: "reading", command }; run.since = Date.now(); } });
  }

  switchStep(key: string) {
    const run = this.#runs.get(key);
    return run?.step && { ...run.step, since: run.since };
  }

  /** A run that the panel shows, with its result or why it did not finish. */
  #keptRun<T extends SwitchResult | HandbackResult | undefined>(key: string, paseo: Api, cancelled: boolean, work: (run: ActiveSwitch) => Promise<T>) {
    return this.#oneRun(key, paseo, cancelled, async run => {
      const result = await work(run);
      this.#failed.delete(key);
      if (result) await this.#keepResult(key, run.to ?? (result.state === "switched" ? "kernel" : "native"), result);
      return result;
    });
  }

  /** One run at a time for each Swarm. */
  async #oneRun<T>(key: string, paseo: Api, cancelled: boolean, work: (run: ActiveSwitch) => Promise<T>, continues = true) {
    // A wake can still be on its way here when the plugin stops.
    if (this.#stopped) throw new PrimaryUnavailable("kernel_unavailable");
    if (this.#runs.has(key)) throw new PrimaryUnavailable("transition_in_progress");
    let end = () => {};
    const ended = new Promise<void>(resolve => { end = resolve; });
    const run: ActiveSwitch = { cancel: new AbortController(), since: Date.now(), ended };
    if (cancelled) run.cancel.abort();
    this.#runs.set(key, run);
    if (continues) this.#started.add(key);
    try {
      const result = await work(run);
      this.#nextStart = 0;
      return result;
    } catch (error) {
      if (continues && !this.#stopped) this.#failed.set(key, failureOf(error));
      throw error;
    } finally {
      this.#runs.delete(key);
      end();
      // Delivery starts at once after a switch. One that is still open waits for its turn, like after any failure.
      if (!this.#stopped) void this.serveSwitched(paseo);
      this.#retryLater();
    }
  }

  #runInput(run: ActiveSwitch, planner: PrimaryTransition, connection: KernelV03Connection, trusted: Trusted): RunInput {
    return { planner, connection, fence: trusted.fence,
      approvals: { directory: trusted.paths.approvals, kernelHome: trusted.values.kernelHome!, binary: trusted.values.binaryPath },
      workerRef: `worker:${trusted.worker.number}`, cancel: run.cancel.signal, stop: this.#stopping.signal,
      progress: step => { run.step = step; run.since = Date.now(); } };
  }

  async #driverId(trusted: Trusted, paseo: Api) {
    const client = await this.#driver(trusted, paseo);
    try { return (await openAs("driver", client)).session.principal.id; } finally { client.close(); }
  }

  private async runSwitch(target: { workspaceId: string }, paseo: Api,
    choices: Partial<Pick<SwitchRunInput, "confirmedDifferences" | "endBackgroundWork" | "givenUp" | "resume">>): Promise<SwitchResult> {
    const located = await this.#located(paseo, rows => rows.find(row => !row.retired && row.workspaceId === target.workspaceId));
    if (!located) throw new PrimaryUnavailable("enrolment_missing");
    const { key } = located.row;
    return this.#keptRun(key, paseo, false, run => this.#switch(run, key, target.workspaceId, paseo, choices));
  }

  async #switch(run: ActiveSwitch, key: string, workspaceId: string, paseo: Api,
    { confirmedDifferences = [], endBackgroundWork, givenUp, resume = false }: Parameters<PrimaryRuntime["runSwitch"]>[2]) {
    run.to = "kernel";
    const result = await this.runTransition("cutover", { workspaceId }, paseo, (planner, connection, _drain, trusted) => switchToKernel({
      ...this.#runInput(run, planner, connection, trusted), host: this.cutoverHost(paseo), confirmedDifferences, endBackgroundWork, givenUp, resume,
      driver: () => this.#driverId(trusted, paseo),
      stillFenced: () => !this.#stopped && this.#snapshot.state === "ready" &&
        this.#snapshot.index.enrolments.some(row => row.key === key && row.primaryFence && !row.retired),
    }));
    if (!result) throw new PrimaryUnavailable("fence_missing");
    return result;
  }

  private runHandback(key: string, paseo: Api, choices: { nativeMode?: "off" | "shadow"; resume?: boolean }) {
    return this.#keptRun(key, paseo, false, run => this.#handback(run, key, paseo, choices));
  }

  async #handback(run: ActiveSwitch, key: string, paseo: Api, { nativeMode, resume }: { nativeMode?: "off" | "shadow"; resume?: boolean }): Promise<HandbackResult> {
    run.to = "native";
    // The Driver loop goes on until this is approved. It ends when the transition below starts.
    const approval = resume ? undefined : await this.#withFence({ key }, paseo, "handback", trusted => approveHandback({ nativeMode,
      ...this.#runInput(run, this.#operations(trusted.fence, trusted.worker).transition, trusted.connection, trusted),
      driver: () => this.#driverId(trusted, paseo) }));
    if (approval && "cancelled" in approval) return { state: "cancelled", reason: approval.cancelled };
    const signal = AbortSignal.any([run.cancel.signal, this.#stopping.signal]);
    const result = await this.runTransition("handback", { key }, paseo, (planner, connection, drain, trusted) => handBack({
      ...this.#runInput(run, planner, connection, trusted), run: approval,
      drain: revision => drain(revision, this.#adapter(trusted.fence, () => this.#protectedRow(key), paseo, async () => connection), signal) }));
    if (!result) throw new PrimaryUnavailable("fence_missing");
    if (result.state === "returned") {
      this.#nextCopy.delete(key);
      void this.#keepMessages(key, paseo);
      // Paseo's side holds the messages and gives the notices again.
      void this.#scopeOf(() => this.#ready().enrolments.find(row => row.key === key)!, paseo)().then(scope => checkOutages(scope, paseo)).catch(() => {});
    }
    return result;
  }

  #protectedRow(key: string) {
    const found = this.#ready().enrolments.find(item => item.key === key && item.primaryFence && !item.retired);
    if (!found) throw new EffectsBlocked("enrolment_changed");
    return found;
  }

  /**
   * Continue a switch or a hand-back that a lost connection left open. After a restart, this only continues one that certainly
   * never began, for the rest of its time limit, and one that the kernel has committed. Every other one waits for the user.
   * True: something is open. With `decided`, this continues only what the kernel has committed, and otherwise changes nothing.
   */
  async #resumeSwitch(key: string, paseo: Api, decided = false) {
    const located = await this.#located(paseo, rows => rows.find(row => row.key === key && row.primaryFence && !row.retired));
    if (!located || this.#runs.has(key)) return false;
    const { fence, row } = located;
    const record = await fence.inspect();
    const back = handsBack(record);
    this.#open.delete(key);
    if (record.phase === "stable" && record.mode === "kernel_primary") return false;
    const maybe = mayBeDecided(record);
    if (!maybe) this.#open.add(key);
    const committed = async () => maybe && await this.#committed(key, paseo);
    if (decided && (!await committed() || this.#runs.has(key) || this.#launching.has(key))) return true;
    const name = `switch:${key}`, what = back ? "hand-back to Paseo" : "switch to the kernel";
    if (!decided && !this.#started.has(key) && "plan" in record && record.phase !== "requested" &&
        (record.phase !== "blocking" || await fence.beginSent(record.plan.operationId)) && !await committed()) {
      if (this.#refused.get(name) !== "waiting") this.log(`Swarm ${fence.scope.swarmId}: a restart interrupted the ${what}. It waits for the user.`);
      this.#refused.set(name, "waiting");
      return true;
    }
    if (this.#stopped) return true;
    const run: Promise<SwitchResult | HandbackResult> = back ? this.runHandback(key, paseo, { resume: true }) : this.runSwitch({ workspaceId: row.workspaceId }, paseo, { resume: true });
    void run.then(result => {
      this.#refused.delete(name);
      this.log(`Swarm ${fence.scope.swarmId}: an interrupted ${what} was ${result.state === "cancelled" ? `cancelled (${result.reason})` : "finished"}`);
    }, error => {
      const reason = error instanceof PrimaryUnavailable || error instanceof EffectsBlocked || error instanceof KernelClientError
        ? error.reason ?? "kernel_unavailable" : String(error).replace(/\s+/g, " ").slice(0, 300);
      if (this.#refused.get(name) !== reason) this.log(`Swarm ${fence.scope.swarmId}: the ${what} is still open (${reason})`);
      this.#refused.set(name, reason);
    });
    return true;
  }

  /**
   * Whether the kernel says now that exactly the open operation has committed. Then nothing is left for the user to choose.
   * This only reads, here and in the kernel: without that proof, nothing may be written, not even a worker number.
   */
  async #committed(key: string, paseo: Api) {
    try {
      const trusted = await this.#trustedFence({ key }, paseo, "stop");
      if (!trusted) return false;
      const { fence } = trusted, client = await this.#client("operator", trusted, paseo);
      try {
        const connection = await openAs("operator", client);
        if (connection.session.version !== "0.3" || connection.session.nodeId !== fence.scope.nodeId) return false;
        const authority = await modeOf(connection, fence.scope.swarmId), record = await fence.inspect();
        // This host has settled a stable record already, so the kernel only has to agree with it.
        return switchOutcome(authority, record)?.kind === (record.phase === "stable" ? "unchanged" : "committed");
      } finally { client.close(); }
    } catch { return false; }
  }

  /** Address the enrolment by key because its Workspace may no longer exist. Nothing calls this before activation. */
  async withHandback<T>(key: string, paseo: Api, work: TransitionWork<T>) {
    if (!primaryActivationEnabled) throw new PrimaryUnavailable("transition_not_wired");
    return this.runTransition("handback", { key }, paseo, work);
  }

  private async runTransition<T>(purpose: "cutover" | "handback", target: Target, paseo: Api, work: TransitionWork<T>) {
    const located = await this.#located(paseo, rows => {
      const matches = rows.filter(row => !row.retired && ("key" in target ? row.key === target.key : row.workspaceId === target.workspaceId));
      return matches.find(row => row.primaryFence) ?? matches[0];
    }).catch(() => undefined);
    const key = located?.row.key;
    // A new switch would take over the members that this click has to end.
    if (located && key && purpose === "cutover" && !located.row.primaryFence && await this.#clicks(located.fence).read()) {
      await this.#resumeClick(key, paseo);
      const click = await this.#clicks(located.fence).read();
      if (click) throw new PrimaryUnavailable("stop_unfinished", await this.#stillRunning(paseo, click));
    }
    try { return await this.#transition(purpose, target, paseo, work); }
    // The Swarm may be back with Paseo now, also when the transition ended with an error.
    finally { if (key) await this.#resumeClick(key, paseo); }
  }

  async #transition<T>(purpose: "cutover" | "handback", target: Target, paseo: Api, work: TransitionWork<T>) {
    return this.#withFence(target, paseo, purpose, async trusted => {
      const { connection, worker } = trusted;
      try {
        return await this.#withoutLoop(trusted, operations => work(operations.transition, connection, async (revision, host, signal) =>
          operations.drain(connection, await this.#driver(trusted, paseo), worker, revision, host, signal), trusted));
      } finally {
        // After a hand-back nothing asks for the kernel's side of this Swarm again.
        this.#forget(trusted.fence.scope.swarmId);
      }
    });
  }

  #driver(trusted: Trusted, paseo: Api) { return this.#client("driver", trusted, paseo); }

  async #client(role: "operator" | "driver", { fence, values, paths }: Pick<Trusted, "fence" | "values" | "paths">, paseo: Api,
    onEvent?: () => void) {
    const { kernelHome, nodeId } = fence.scope;
    const token = await this.#credentials({ ...paths, kernel: kernelHome }, paseo, values.binaryPath, values.binarySha256,
      role === "driver" ? values.driverTokenPath : values.operatorTokenPath);
    return new KernelClient({ kernelHome, role, token, versions: ["0.3"], expectedNodeId: nodeId,
      capabilities: role === "driver" ? ["lifecycle", "availability"] : ["availability"], ...(onEvent && { onEvent }) });
  }

  #gateFor(worker: WorkerGeneration) {
    return this.#gate ??= new EffectGate(Date.now, worker);
  }

  #operations(fence: FenceStore, worker: WorkerGeneration) {
    let operations = this.#managed.get(fence);
    if (!operations) {
      operations = new ManagedPrimary(fence, this.#gateFor(worker), this.enrolment);
      this.#managed.set(fence, operations);
    }
    return operations;
  }

  async #witness() {
    if (!this.#control) this.#known = [];
    if (!this.#paseo || !this.#control) return this.#snapshot;
    this.#snapshot = await this.#control.refresh(this.#paseo, { readOnly: true });
    if (this.#snapshot.state !== "unavailable") this.#known = this.#snapshot.state === "ready" ? this.#snapshot.index.enrolments : [];
    return this.#snapshot;
  }

  /** Find the protected row, or the unprotected row that a cutover may protect. */
  #locate(rows: readonly Enrolment[], target: Target, purpose: Purpose) {
    if ("key" in target) {
      const row = rows.find(item => item.key === target.key && (item.primaryFence || purpose === "feed" || purpose === "decide"));
      if (!row) throw new PrimaryUnavailable("fence_missing");
      if (row.retired) throw new PrimaryUnavailable("fence_untrusted");
      return row;
    }
    const { workspaceId } = target;
    const matches = rows.filter(item => item.workspaceId === workspaceId && (!item.retired || item.primaryFence));
    const row = matches.find(item => item.primaryFence);
    if (row) {
      this.#protectedWorkspaces.set(workspaceId, { key: row.key, modeRevision: row.modeRevision });
      if (matches.length !== 1 || row.retired) throw new PrimaryUnavailable("fence_untrusted");
      return row;
    }
    const prior = this.#protectedWorkspaces.get(workspaceId);
    if (prior) {
      // Releasing the flag advances the same row. A missing row or one that did not advance is lost evidence.
      const released = rows.find(item => item.key === prior.key);
      if (!released || released.primaryFence || released.modeRevision <= prior.modeRevision) {
        throw new PrimaryUnavailable("fence_missing");
      }
      this.#protectedWorkspaces.delete(workspaceId);
    }
    if (purpose === "reset") return;
    if (!matches[0]) throw new PrimaryUnavailable("enrolment_missing");
    return matches[0];
  }

  #fenceFor(installation: string, { projectId, swarmId, nodeId }: Enrolment, kernelHome: string, paths: ShadowPaths) {
    return this.#fenceOf({ installation, projectRef: projectId, swarmId, nodeId, kernelHome }, paths.control);
  }

  #fenceOf(scope: FenceScope, root: string) {
    const key = JSON.stringify(scope);
    let fence = this.#fences.get(key);
    if (!fence) {
      fence = new FenceStore(root, scope, () => this.#snapshot, Date.now, () => this.#witness());
      this.#fences.set(key, fence);
    }
    return fence;
  }

  /** A record that cannot be read here can be intact and belong to another kernel home. The same strict check decides that. */
  async #untrusted(fence: FenceStore) {
    const home = await recordedHome(fence.root, fence.scope.swarmId);
    if (home !== undefined && home !== fence.scope.kernelHome &&
        await this.#fenceOf({ ...fence.scope, kernelHome: home }, fence.root).checkpoints().then(() => true, () => false)) return new KernelHomeChanged(home);
    return new PrimaryUnavailable("fence_untrusted");
  }

  /** Without a checkpoint, an earlier switch stopped before it recorded anything, and the next one starts afresh. */
  async #checkRecord(fence: FenceStore) {
    if (!await hasRecord(fence)) return;
    await fence.checkpoints().catch(async () => { throw await this.#untrusted(fence); });
  }

  async #readFence(fence: FenceStore) {
    return fence.read().catch(async error => {
      if (error instanceof FenceInstallationMismatch) throw new PrimaryUnavailable("installation_mismatch");
      if (error instanceof EffectsBlocked) {
        throw new PrimaryUnavailable(error.reason === "binding_missing" ? "transition_in_progress" : "revision_mismatch");
      }
      throw await this.#untrusted(fence);
    });
  }

  #ready() {
    if (this.#snapshot.state !== "ready") throw new PrimaryUnavailable("fence_untrusted");
    return this.#snapshot.index;
  }

  /** The row, its fence and the settings, checked on this host alone. Undefined only if the Swarm is not protected. */
  async #trustedFence(target: Target, paseo: Api, purpose: Purpose) {
    this.#paseo = paseo;
    const settings = await this.settings.read().catch(() => undefined);
    const values = settings?.status === "ready" ? settings.values : undefined;
    const provisioned = settings?.status === "invalid" || (values && Object.keys(values).length > 0);
    const snapshot = await this.#witness();
    if (snapshot.state !== "ready" || !this.paths) {
      const fencePresent = this.paths && await readdir(this.paths.control).then(
        names => names.some(name => name.startsWith("fence-")), error => !missing(error),
      );
      if (purpose === "reset" && !provisioned && !fencePresent && this.#protectedWorkspaces.size === 0) return;
      throw new PrimaryUnavailable(snapshot.state === "off" ? "fence_missing" : "fence_untrusted");
    }
    const row = this.#locate(snapshot.index.enrolments, target, purpose);
    if (!row) return;
    if (!values) throw new PrimaryUnavailable("kernel_configuration_invalid");
    const { kernelHome } = values;
    if (!kernelHome) throw new PrimaryUnavailable("kernel_home_not_configured");
    if (!absolutePath(kernelHome)) throw new PrimaryUnavailable("kernel_configuration_invalid");
    try {
      if (await realpath(this.paths.control) !== this.paths.control) throw new Error();
      for (const path of [this.paths.plugin, dirname(this.paths.plugin)]) {
        const parent = await lstat(path);
        if (!parent.isDirectory() || parent.uid !== process.geteuid?.() || (parent.mode & 0o022) !== 0) throw new Error();
      }
    } catch { throw new PrimaryUnavailable("fence_untrusted"); }
    await this.#checkPlatform([this.paths.control]);

    const fence = this.#fenceFor(snapshot.index.installation, row, kernelHome, this.paths);
    const present = await lstat(fence.directory).then(() => true, error => {
      if (missing(error) && purpose === "cutover") return false;
      throw new PrimaryUnavailable(missing(error) ? "fence_missing" : "fence_untrusted");
    });
    return { snapshot, row, values, kernelHome, paths: this.paths, fence, present };
  }

  async #withFence<T>(target: Target, paseo: Api, purpose: Purpose, work: (trusted: Trusted) => Promise<T>) {
    const trusted = await this.#trustedFence(target, paseo, purpose);
    if (!trusted) return;
    const { snapshot, row, values, kernelHome, paths, fence, present } = trusted;
    const { binaryPath, binarySha256, operatorTokenPath } = values;
    const { scope } = fence;
    // A transition may need to repair an interrupted publication or inspect a changed row after it connects.
    const switched = purpose === "reset" || purpose === "serve";
    const record = switched ? await this.#readFence(fence) : undefined;
    // A protected Swarm that Paseo serves, or one in a transition, has no loop. That is no fault.
    if (purpose === "serve" && record && (record.phase !== "stable" || record.mode !== "kernel_primary" || record.release)) return;
    if (record && record.phase !== "stable") throw new PrimaryUnavailable("transition_in_progress");
    if (record && (record.mode !== "kernel_primary" || record.release)) throw new PrimaryUnavailable("revision_mismatch");

    const token = await this.#credentials({ ...paths, kernel: kernelHome }, paseo, binaryPath, binarySha256, operatorTokenPath);
    const client = new KernelClient({ kernelHome, role: "operator", token, versions: ["0.3"], expectedNodeId: scope.nodeId });
    try {
      const connection = await openAs("operator", client);
      if (connection.session.version !== "0.3") throw new PrimaryUnavailable("unsupported_version");
      if (connection.session.nodeId !== scope.nodeId) throw new PrimaryUnavailable("node_mismatch");
      const authority = await modeOf(connection, scope.swarmId);
      const current = authority.record;
      if (record) {
        if (current.transition) throw new PrimaryUnavailable("transition_in_progress");
        if (current.worker_generation < record.revisions.worker) throw new PrimaryUnavailable("generation_mismatch");
        // The fence records kernel counters. The enrolment's counters are local and are covered by its digest.
        if (current.authority !== "kernel" || current.mode_revision !== record.revisions.mode ||
            current.placement_revision !== record.revisions.placement || current.driver_epoch < record.revisions.driver ||
            authority.policy_revision < record.revisions.policy || authority.lineage_revision < record.revisions.lineage) {
          throw new PrimaryUnavailable("revision_mismatch");
        }
      }
      // A stop must also work after the Swarm has moved.
      if (purpose !== "stop" && current.authority === "kernel" && (current.placement?.project_ref !== row.projectId ||
          current.placement.workspace_ref !== row.workspaceId)) throw new PrimaryUnavailable("revision_mismatch");
      if (connection.signal.aborted) throw new PrimaryUnavailable("kernel_unavailable");
      // Another Swarm may advance the index meanwhile. This row may not change.
      const before = enrolmentDigest(scope.installation, row);
      await this.#witness();
      const index = this.#ready();
      const latest = index.enrolments.find(item => item.key === row.key);
      if (index.installation !== scope.installation || index.revision < snapshot.index.revision || !latest ||
          enrolmentDigest(scope.installation, latest) !== before) throw new PrimaryUnavailable("revision_mismatch");

      if (purpose === "cutover" && !this.#worker && !index.enrolments.some(item => item.primaryFence) &&
          !(await readdir(paths.control)).some(name => name.startsWith("fence-"))) {
        // The first switch on this host. Later, missing records are lost evidence.
        await provisionWorkerGenerations(paths.control, scope.installation);
      }
      const worker = await this.#workerFor(paths.control, { state: "ready", index }, current.worker_generation);
      if (purpose === "cutover") {
        await this.#protect(fence, present, latest, connection, authority, worker);
        await this.#checkProtected(fence, latest.key, connection, worker);
      }
      return await work({ connection, connect: () => client.openV03(), fence, worker, values, paths });
    } catch (error) {
      if (error instanceof CredentialRejected) {
        const line = `kernel access failed: the kernel rejected the ${error.role} token`;
        if (purpose === "decide") this.#logOnce(row.key, line); else this.log(`Swarm ${scope.swarmId}: ${line}`);
        throw new PrimaryUnavailable("credential_rejected", ` Rejected: the ${error.role} token.`);
      }
      if (error instanceof PrimaryUnavailable || (!switched && error instanceof EffectsBlocked)) throw error;
      if (error instanceof KernelNodeMismatch) throw new PrimaryUnavailable("node_mismatch");
      // The caller only learns that the kernel is unavailable. Without the cause, a person would look for a fault in the kernel.
      if (purpose === "decide") {
        // The panel asks every few seconds, so the cause is logged once, by the caller. Only a silent kernel may lead to its ledger.
        if (error instanceof KernelClientError && error.code === "unsupported_version") throw new PrimaryUnavailable("unsupported_version");
        throw silent(error) ? new PrimaryUnavailable("kernel_unavailable") : error;
      }
      const cause = !(error instanceof KernelClientError) ? error instanceof EffectsBlocked ? error.reason : String(error)
        : error.code === "kernel_unavailable" ? undefined : error.code;
      if (cause) this.log(`Swarm ${scope.swarmId}: kernel access failed: ${cause.replace(/\s+/g, " ").slice(0, 300)}`);
      throw new PrimaryUnavailable(error instanceof KernelClientError && error.code === "unsupported_version"
        ? "unsupported_version" : "kernel_unavailable");
    } finally { client.close(); }
  }

  /** Witness the protection before any review, and bootstrap the fence from kernel counters only. */
  async #protect(fence: FenceStore, present: boolean, row: Enrolment, connection: KernelV03Connection,
    authority: KernelV03Result<"swarm.mode.get">, worker: WorkerGeneration) {
    if (!this.enrolment) throw new PrimaryUnavailable("transition_not_wired");
    const { writer, native: nativeSide } = this.enrolment;
    const { installation } = fence.scope;
    const native = authority.record.authority === "native" && !authority.record.transition;
    await this.#gateFor(worker).withSwarms([fence.scope.swarmId], async () => {
      let record: FenceRecord | undefined;
      if (present) {
        record = await this.#readOrRepair(fence, connection);
        if (record?.phase === "stable" && record.release) {
          const { binding, release, revision } = record;
          if (!fence.released(record)) await writer.publish(binding!.key, release, connection.session.principal.id);
          record = await fence.advance(revision, { phase: "released" });
          await this.#witness();
          row = this.#ready().enrolments.find(item => item.key === row.key) ?? row;
        }
      }
      const unprotected = !row.primaryFence;
      if (unprotected) {
        if (!native || (record && (record.phase !== "stable" || record.mode === "kernel_primary"))) {
          throw new PrimaryUnavailable("fence_untrusted");
        }
        // A switched Swarm without its fence lost local evidence. Never replace that with a fresh baseline.
        if (!record && authority.record.mode_revision > 0) throw new PrimaryUnavailable("fence_missing");
        const before = row, { write, next } = planRowWrite(installation, row, { primaryFence: true });
        // One exclusive section, so no update can become pending between the check and the flag.
        await nativeSide.exclusive(before, async () => {
          await assertNativeReady(nativeSide, before, "pending");
          await writer.publish(before.key, write, connection.session.principal.id);
        });
        row = next;
      }
      await this.#witness();
      const protectedRow = this.#ready().enrolments.find(item => item.key === row.key);
      if (!protectedRow || enrolmentDigest(installation, protectedRow) !== enrolmentDigest(installation, row)) {
        throw new PrimaryUnavailable("revision_mismatch");
      }
      this.#protectedWorkspaces.set(row.workspaceId, { key: row.key, modeRevision: row.modeRevision });
      this.#operations(fence, worker).transition.startQuietPeriod(unprotected);
      if (record) return;
      if (!native || authority.record.mode_revision > 0) throw new PrimaryUnavailable("fence_missing");
      await fence.initialize(row.mode, {
        control: fence.controlRevision(), mode: authority.record.mode_revision, driver: authority.record.driver_epoch,
        worker: authority.record.worker_generation, placement: authority.record.placement_revision,
        policy: authority.policy_revision, lineage: authority.lineage_revision,
      });
    });
  }

  /** Check again now that nothing new can start. A Swarm that is not ready goes back to the native side at once. */
  async #checkProtected(fence: FenceStore, key: string, connection: KernelV03Connection, worker: WorkerGeneration) {
    const record = await fence.inspect();
    if (record.phase !== "stable" || record.mode === "kernel_primary") return;
    const { native } = this.enrolment!;
    const row = this.#ready().enrolments.find(item => item.key === key)!;
    try { await native.exclusive(row, () => assertNativeReady(native, row, "pending and settings")); }
    catch (error) {
      // If this fails, the Swarm is still protected. That refusal matters more than the first one.
      await this.#operations(fence, worker).transition.cancel(connection, record.revision);
      throw error;
    }
  }

  /** Returns undefined only when an interrupted bootstrap published no checkpoint. */
  async #readOrRepair(fence: FenceStore, connection: KernelV03Connection) {
    if (!await hasRecord(fence)) return;
    return fence.inspect().catch(async error => {
      if (error instanceof FenceInstallationMismatch) throw new PrimaryUnavailable("installation_mismatch");
      const untrusted = await this.#untrusted(fence);
      if (untrusted instanceof KernelHomeChanged) throw untrusted;
      await fence.recover(connection);
      return fence.inspect().catch(() => { throw new PrimaryUnavailable("fence_untrusted"); });
    });
  }

  async #workerFor(root: string, snapshot: Extract<ControlSnapshot, { state: "ready" }>, minimum: number) {
    // This worker may reuse its own identity. A fresh worker must advance the
    // kernel's generation so attach cannot be mistaken for someone else's reconnect.
    const allocation = this.#worker ??= WorkerGeneration.start(root, snapshot, minimum + 1);
    const worker = await allocation.catch(() => {
      if (this.#worker === allocation) this.#worker = undefined;
      throw new PrimaryUnavailable("generation_mismatch");
    });
    if (!worker || worker.number < minimum) throw new PrimaryUnavailable("generation_mismatch");
    if (worker.installation !== snapshot.index.installation) throw new PrimaryUnavailable("installation_mismatch");
    return worker;
  }

  async #checkPlatform(paths: readonly string[]) {
    if (!await this.checkStorage(paths).catch(() => false)) throw new PrimaryUnavailable("unsupported_platform");
  }

  async #credentials(paths: ShadowPaths, paseo: Api, path?: string, sha256?: string, tokenPath?: string) {
    if (!absolutePath(path) || !sha256 || !/^[a-f0-9]{64}$/.test(sha256) || !absolutePath(tokenPath)) {
      throw new PrimaryUnavailable("kernel_configuration_invalid");
    }
    try {
      const checkouts = await validateHomes(paths, paseo);
      await privateDirectory(paths.kernel).catch(error => {
        if (missing(error)) throw new PrimaryUnavailable("kernel_unavailable");
        throw error;
      });
      if (await realpath(paths.kernel) !== paths.kernel) throw new PrimaryUnavailable("kernel_configuration_invalid");
      await this.#checkPlatform([paths.kernel]);
      await checkKernelBinary(paths, paseo, { path, sha256 });
      return await readPrimaryToken(tokenPath, checkouts, this.checkStorage);
    } catch (error) {
      if (error instanceof PrimaryUnavailable) throw error;
      throw new PrimaryUnavailable("kernel_configuration_invalid");
    }
  }
}
