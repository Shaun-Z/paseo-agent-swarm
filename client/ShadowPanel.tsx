import { useRpc, type PluginWorkspacePanelProps } from "@getpaseo/plugin/client";
import type { RpcOutput } from "@getpaseo/plugin";
import { useQuery } from "@tanstack/react-query";
import { type ReactNode, useContext, useEffect, useState } from "react";
import { View } from "react-native";
import { shadowCancelRpc, shadowConsumeRpc, shadowDiagnosticsRpc, shadowPrepareRpc, shadowStateRpc, type ShadowAction } from "../shared/shadow-rpc";
import { CommandBox } from "./CommandBox";
import { InfoTipHost } from "./InfoTipHost";
import { Act, Line, time, useTexts } from "./kernel/parts";
import { KernelPanelLink } from "./KernelNotice";
import { Badge, Button, MenuIconButton } from "./kit/controls";
import { Card, Notice, Page, Section, SwitchRow } from "./kit/layout";
import { CardText, FactRow, Field, MenuRow } from "./kit/rows";
import { StepCard, type StepState } from "./kit/steps";
import { KitProvider, space, useKit } from "./kit/theme";
import { Diagnostics, type View as Opened } from "./shadow/Diagnostics";
import { HostApproval, Inset, type Pending } from "./shadow/parts";

const digest = (bytes: Uint8Array) => Array.from(bytes, byte => byte.toString(16).padStart(2, "0")).join("");
const proofAvailable = () => typeof globalThis.crypto?.getRandomValues === "function" && typeof globalThis.crypto.subtle?.digest === "function";
async function approvalProof() {
  const crypto = globalThis.crypto;
  const continuation = digest(crypto.getRandomValues(new Uint8Array(32)));
  return { continuation, commitment: digest(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(continuation)))) };
}

type State = RpcOutput<typeof shadowStateRpc>;
const steps = ["program", "tokens", "enrol", "on", "baseline", "compare"] as const;
type Step = (typeof steps)[number];
/** Where something was asked for. Its approval, its result and its error appear there. `state` is the first card. */
type Place = Step | "state" | "passphrase";
const trusts = ["unknown", "isolated", "sandboxed", "mixed"] as const;
/** A kernel that gives no answer. Every other code is an answer that stops the connection. */
const silent: ReadonlySet<string> = new Set(["kernel_unavailable", "request_timeout", "client_closed"]);

export function ShadowPanel(props: PluginWorkspacePanelProps) {
  return <KitProvider colors={props.theme.colors} compact={props.layout.compact}><InfoTipHost><ShadowWorkspacePanel key={props.workspaceId} {...props} /></InfoTipHost></KitProvider>;
}

function ShadowWorkspacePanel({ workspaceId }: PluginWorkspacePanelProps) {
  const { t } = useTexts(), openKernel = useContext(KernelPanelLink), { compact } = useKit();
  const read = useRpc(shadowStateRpc), prepare = useRpc(shadowPrepareRpc), consume = useRpc(shadowConsumeRpc), diagnostics = useRpc(shadowDiagnosticsRpc), cancel = useRpc(shadowCancelRpc);
  const state = useQuery({ queryKey: ["shadow-state", workspaceId], queryFn: () => read({ workspaceId }), refetchInterval: 5_000, retry: false });
  const [binary, setBinary] = useState("");
  const [pin, setPin] = useState("");
  const [trust, setTrust] = useState<(typeof trusts)[number]>("unknown");
  const [sandboxed, setSandboxed] = useState(false);
  // It lives here and not in its step, so no folded step and no refresh can lose its continuation.
  const [pending, setPending] = useState<Pending & { place: Place }>();
  const [view, setView] = useState<Opened>();
  const [page, setPage] = useState<RpcOutput<typeof shadowDiagnosticsRpc>>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<Place>();
  const [notice, setNotice] = useState<"starting" | "pending">();
  /** A report was confirmed in this view, and nothing in it stayed open. */
  const [confirmed, setConfirmed] = useState(false);

  useEffect(() => {
    if (!view) return;
    const timer = setTimeout(() => { setView(undefined); setPage(undefined); }, Math.max(0, view.until - Date.now()));
    return () => clearTimeout(timer);
  }, [view]);

  const run = async (place: Place, work: () => Promise<void>) => {
    setBusy(true);
    setError(undefined);
    try { await work(); }
    catch { setError(place); }
    finally { setBusy(false); }
  };
  const begin = (place: Place, request: ShadowAction) => void run(place, async () => {
    setPending(undefined);
    setNotice(undefined);
    const proof = await approvalProof();
    const action = await prepare({ action: request, commitment: proof.commitment });
    setPending({ ...action, continuation: proof.continuation, place });
  });
  const finish = () => {
    if (!pending) return;
    void run(pending.place, async () => {
      const result = await consume({ operationId: pending.operationId, continuation: pending.continuation });
      setPending(undefined);
      if (result.outcome === "starting" || result.outcome === "pending") setNotice(result.outcome);
      // Another baseline or another window needs another confirmation.
      if (pending.place === "baseline" || pending.place === "on" || pending.place === "state") setConfirmed(false);
      if (result.viewExpiresAt !== undefined) {
        setView({ until: result.viewExpiresAt, continuation: pending.continuation });
        setPage(await diagnostics({ workspaceId, continuation: pending.continuation }));
      }
      void state.refetch();
    });
  };
  const inspect = (windowId?: string, cursor?: string) => void run("compare", async () => {
    if (view) setPage(await diagnostics({ workspaceId, continuation: view.continuation, windowId, cursor }));
  });

  const link = openKernel && (compact ? <MenuIconButton label={t("kernelPanel.menu")} entries={[{ id: "kernel", label: t("kernelPanel.button.open"), icon: "Server", onPress: openKernel }]} />
    : <Button icon="Server" label={t("kernelPanel.button.open")} onPress={openKernel} />);
  const current = state.data;
  if (!current || !current.supported) return <Page title={t("shadow.title")} action={link}>
    {current ? <Notice standing tone="warning" text={t("shadow.unsupported")} /> : state.isError ? <Notice tone="danger" text={t("kernelPanel.readError")} /> : <Line tone="muted">{t("shadow.loading")}</Line>}
  </Page>;

  const approval = current.approval, proofReady = proofAvailable(), on = current.mode === "shadow";
  const held = approval?.state === "waiting" || approval?.state === "elsewhere", usable = current.credentials && current.enrolled;
  const done: Record<Step, boolean> = { program: current.configured, tokens: current.credentials, enrol: current.enrolled, on, baseline: current.baseline, compare: confirmed && on && current.baseline };
  const now = current.mode === "unavailable" ? undefined : steps.find(step => !done[step]), nowNumber = now ? steps.indexOf(now) + 1 : 0;
  const title = (step: Step) => t(`shadow.step.${step}.title`);
  const first = (step: Step) => t("steps.first", { step: steps.indexOf(step) + 1, title: title(step) });
  // At most one main action on the page: an open approval, or else that of the current step.
  const kindOf = (step: Step) => step === now && !pending ? "primary" as const : "secondary" as const;
  const why = held ? t(approval.state === "waiting" ? "shadow.whyWaiting" : "shadow.passphraseElsewhere") : !proofReady ? t("shadow.proofUnavailable") : undefined;
  /** A button that begins an action on the host. While it is off, the text says why. */
  const action = (place: Place, label: string, request: ShadowAction, { hint, off, kind }: { hint?: string; off?: string | false; kind?: "primary" | "secondary" } = {}) =>
    <Act key={label} label={label} kind={kind} disabled={busy || !!why || !!off} hint={why ?? (off || hint)} onPress={() => begin(place, request)} />;
  const result = (place: Place) => error === place && <Notice inCard tone="danger" text={t("shadow.error")} />;
  const asked = (place: Place) => pending?.place === place && <HostApproval pending={pending} busy={busy} onDone={finish} onCancel={() => setPending(undefined)} />;
  const card = (step: Step, line: string, children: ReactNode, actions: ReactNode) => {
    const number = steps.indexOf(step) + 1;
    const mark: StepState = current.mode === "unavailable" ? "unknown" : done[step] ? "done" : step === now ? "current" : "later", waits = pending?.place === step;
    return <StepCard key={step} number={number} total={steps.length} title={title(step)} state={mark} wants={waits || (step === "compare" && !!view)}
      line={waits ? t("shadow.step.waits") : mark === "unknown" ? t("shadow.charge.unsure") : mark === "later" && !(step === "compare" && view) ? t("kernelPanel.way.after", { step: nowNumber }) : line}>
      {children}
      {asked(step) || actions}
      {result(step)}
    </StepCard>;
  };
  const { connection } = current, words = connection === "connected" || connection === "idle" ? connection : silent.has(connection) ? "silent" : "other";
  /** Shadow is on, but the last try to reach the kernel failed. What the Swarm does meanwhile can be missing in the report. */
  const lost = on && (words === "silent" || words === "other") ? words : undefined;
  const badPin = !!pin && !/^[a-f0-9]{64}$/.test(pin);

  return <Page title={t("shadow.title")} action={link}>
    {state.isError && <Notice tone="danger" text={t("kernelPanel.readError")} />}
    <Card flush>
      <CardText>
        <Badge label={t(`shadow.charge.${on ? "on" : current.mode === "off" ? "off" : "unsure"}`)} tone={on ? lost ? "warning" : "good" : current.mode === "off" ? "neutral" : "warning"} />
        <Line>{t(on ? "shadow.enabled" : current.mode === "off" ? "shadow.off" : "shadow.unavailable")}</Line>
        {lost && <Notice inCard standing tone="warning" text={t(`shadow.lost.${lost}`)} />}
        {now === "compare" && current.window && !lost && <Line>{t("shadow.next")}</Line>}
        {on && !current.window && <Line>{t("shadow.awaitingWindow")}</Line>}
      </CardText>
      <FactRow label={t("shadow.health")} value={t(`shadow.connection.${words}`)} detail={words === "connected" || words === "idle" ? undefined : t("kernelPanel.code", { code: connection })} />
      {current.lastReceipt !== undefined && <FactRow label={t("shadow.lastReceipt")} value={time(current.lastReceipt)} />}
      {(on || pending?.place === "state" || error === "state") && <CardText>
        {asked("state") || (on && action("state", t("shadow.disable"), { action: "mode", workspaceId, mode: "off", host: trust, membersSandboxed: sandboxed }, { hint: t("shadow.disableHint"), off: !usable && first(current.credentials ? "enrol" : "tokens") }))}
        {result("state")}
      </CardText>}
    </Card>
    {approval?.state === "waiting" && <Card>
      <Notice inCard tone="warning" title={t("shadow.passphrase")} text={t("shadow.passphraseHelp", { method: approval.method, time: time(approval.expiresAt) })} />
      <CommandBox command={approval.command} />
      <Act label={t("shadow.cancel")} disabled={busy} onPress={() => void run("passphrase", async () => {
        await cancel({ workspaceId, id: approval.id });
        await state.refetch();
      })} />
      {result("passphrase")}
    </Card>}
    {approval?.state === "elsewhere" && <Notice standing tone="warning" text={t("shadow.passphraseElsewhere")} />}
    {approval && approval.state !== "waiting" && approval.state !== "elsewhere" && <Notice tone="warning" text={t(`shadow.passphraseEnded.${approval.state}`)}
      detail={on && current.baseline && !current.window ? t("shadow.passphraseWindow") : undefined} />}
    {current.baselineExpired && <Notice tone="warning" text={t("shadow.baselineExpired")} />}
    {current.baselineUnconfirmed && <Notice tone="warning" text={t("shadow.baselineUnconfirmed")} />}
    {!proofReady && <Notice standing tone="warning" text={t("shadow.proofUnavailable")} />}
    <Section title={t("shadow.steps")}><View style={{ gap: space.md }}>
      {card("program", t(`shadow.step.program.${done.program ? "done" : "now"}`), <>
        <Line tone="muted">{t(current.configured ? "shadow.step.program.change" : "shadow.step.program.text")}</Line>
        <View style={{ gap: space.xs }}><Line>{t("shadow.binary")}</Line><Line small tone="muted">{t("shadow.binaryHint")}</Line><Field plain label={t("shadow.binary")} value={binary} onChange={setBinary} /></View>
        <View style={{ gap: space.xs }}><Line>{t("shadow.pin")}</Line><Line small tone="muted">{t("shadow.pinHint")}</Line><Field plain label={t("shadow.pin")} value={pin} onChange={setPin} /></View>
      </>, action("program", t("shadow.configure"), { action: "configure", path: binary, sha256: pin || undefined }, { kind: kindOf("program"), off: !binary ? t("shadow.whyPath") : badPin && t("kernelPanel.problem.sha_format") }))}
      {card("tokens", t(`shadow.step.tokens.${done.tokens ? "done" : "now"}`), <>
        <Line tone="muted">{t("shadow.credentialHelp")}</Line>
        <Line tone="muted">{t("shadow.credentialRotate")}</Line>
        {notice === "starting" && <Notice inCard tone="info" text={t("shadow.starting")} />}
      </>, <>
        {action("tokens", t("shadow.start"), { action: "start" }, { hint: t("shadow.startHint"), off: !current.configured && first("program") })}
        {action("tokens", t("shadow.credentials"), { action: "credentials" }, { kind: kindOf("tokens"), hint: t("shadow.credentialsHint"), off: !current.configured && first("program") })}
      </>)}
      {card("enrol", t(`shadow.step.enrol.${done.enrol ? "done" : "now"}`), <Line tone="muted">{t("shadow.step.enrol.text")}</Line>,
        !current.enrolled && action("enrol", t("shadow.enrol"), { action: "enrol", workspaceId }, { kind: kindOf("enrol"), off: !current.credentials && first("tokens") }))}
      {card("on", t(`shadow.step.on.${done.on ? "done" : "now"}`), <>
        <Line tone="muted">{t(on ? "shadow.trustOn" : "shadow.trustHelp")}</Line>
        <Inset>
          <MenuRow label={t("shadow.trust")} value={t(`shadow.trustLabel.${trust}`)} detail={t(`shadow.trustHint.${trust}`)} disabled={busy}
            entries={trusts.map(value => ({ id: value, label: t(`shadow.trustLabel.${value}`), detail: t(`shadow.trustHint.${value}`), checked: trust === value, onPress: () => setTrust(value) }))} />
          <SwitchRow label={t("shadow.sandboxedMembers")} value={sandboxed} onValueChange={setSandboxed} disabled={busy} />
        </Inset>
      </>, !on && action("on", t("shadow.enable"), { action: "mode", workspaceId, mode: "shadow", host: trust, membersSandboxed: sandboxed }, { kind: kindOf("on"), off: !usable && first(current.credentials ? "enrol" : "tokens") }))}
      {card("baseline", t(`shadow.step.baseline.${done.baseline ? "done" : "now"}`), <>
        <Line tone="muted">{t("shadow.step.baseline.text")}</Line>
        {notice === "pending" && <Notice inCard tone="info" text={t("shadow.awaitingWindow")} />}
      </>, action("baseline", t("shadow.apply"), { action: "apply", workspaceId }, { kind: kindOf("baseline"), hint: current.baseline ? t("shadow.applyAgain") : undefined, off: (!usable || !on) && first(!current.credentials ? "tokens" : !current.enrolled ? "enrol" : "on") }))}
      {card("compare", t(`shadow.step.compare.${done.compare ? "done" : view ? "open" : "now"}`), !view && <Line tone="muted">{t("shadow.step.compare.text")}</Line>, <>
        {!view && action("compare", t("shadow.diagnostics"), { action: "diagnostics", workspaceId }, { kind: kindOf("compare"), hint: t("shadow.diagnosticsHint"), off: !usable && first(current.credentials ? "enrol" : "tokens") })}
        {view && <Diagnostics workspaceId={workspaceId} view={view} page={page} busy={busy} quiet={now !== "compare" || !!pending} inspect={inspect} onConfirmed={setConfirmed} onClose={() => { setView(undefined); setPage(undefined); }} />}
      </>)}
    </View></Section>
  </Page>;
}
