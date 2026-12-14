import { useContext, useEffect, useState } from "react";
import { Switch, Text, View } from "react-native";
import { useRpc, useTranslation, type PluginWorkspacePanelProps } from "@getpaseo/plugin/client";
import { ScrollView, TextInput } from "@getpaseo/plugin/client/ui";
import type { RpcInput, RpcOutput } from "@getpaseo/plugin";
import { useQuery } from "@tanstack/react-query";
import { judgeReport } from "../shared/shadow-evidence";
import { shadowCancelRpc, shadowClassifications, type shadowOperations, shadowCode, shadowConsumeRpc, shadowDiagnosticsRpc, shadowKey, shadowPrepareRpc,
  shadowStagesRpc, shadowStateRpc, type ShadowAction } from "../shared/shadow-rpc";
import { kernelConfirmRpc, kernelStateRpc } from "../shared/kernel-rpc";
import { CommandBox } from "./CommandBox";
import { messages } from "./i18n";
import { KernelPanelLink } from "./KernelNotice";
import { Button, styles, type Styles } from "./ui";

const digest = (bytes: Uint8Array) => Array.from(bytes, byte => byte.toString(16).padStart(2, "0")).join("");
const proofAvailable = () => typeof globalThis.crypto?.getRandomValues === "function" && typeof globalThis.crypto.subtle?.digest === "function";
async function approvalProof() {
  const crypto = globalThis.crypto;
  const continuation = digest(crypto.getRandomValues(new Uint8Array(32)));
  return { continuation, commitment: digest(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(continuation)))) };
}

export function ShadowPanel(props: PluginWorkspacePanelProps) {
  return <ShadowWorkspacePanel key={props.workspaceId} {...props} />;
}

function ShadowWorkspacePanel({ workspaceId, theme }: PluginWorkspacePanelProps) {
  const { t } = useTranslation(messages);
  const s = styles(theme.colors, true);
  const read = useRpc(shadowStateRpc), prepare = useRpc(shadowPrepareRpc), consume = useRpc(shadowConsumeRpc), diagnostics = useRpc(shadowDiagnosticsRpc), cancel = useRpc(shadowCancelRpc);
  const state = useQuery({ queryKey: ["shadow-state", workspaceId], queryFn: () => read({ workspaceId }), refetchInterval: 5_000, retry: false });
  const [binary, setBinary] = useState("");
  const [pin, setPin] = useState("");
  const [trust, setTrust] = useState<"isolated" | "sandboxed" | "mixed" | "unknown">("unknown");
  const [sandboxed, setSandboxed] = useState(false);
  const [pending, setPending] = useState<(RpcOutput<typeof shadowPrepareRpc> & { continuation: string }) | undefined>();
  const [view, setView] = useState<{ continuation: string; until: number }>();
  const [page, setPage] = useState<RpcOutput<typeof shadowDiagnosticsRpc>>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(false);
  const [notice, setNotice] = useState<"starting" | "pending">();
  const [inspectRow, setInspectRow] = useState<StageRow>();

  useEffect(() => {
    if (!view) return;
    const timer = setTimeout(() => { setView(undefined); setPage(undefined); setInspectRow(undefined); }, Math.max(0, view.until - Date.now()));
    return () => clearTimeout(timer);
  }, [view]);

  const run = async (work: () => Promise<void>) => {
    setBusy(true);
    setError(false);
    try { await work(); }
    catch { setError(true); }
    finally { setBusy(false); }
  };
  const begin = (request: ShadowAction) => void run(async () => {
    setPending(undefined);
    setNotice(undefined);
    const proof = await approvalProof();
    const action = await prepare({ action: request, commitment: proof.commitment });
    setPending({ ...action, continuation: proof.continuation });
  });
  const finish = () => void run(async () => {
    if (!pending) return;
    const result = await consume({ operationId: pending.operationId, continuation: pending.continuation });
    setPending(undefined);
    if (result.outcome === "starting" || result.outcome === "pending") setNotice(result.outcome);
    if (result.viewExpiresAt !== undefined) {
      setInspectRow(undefined);
      setView({ until: result.viewExpiresAt, continuation: pending.continuation });
      setPage(await diagnostics({ workspaceId, continuation: pending.continuation }));
    }
    void state.refetch();
  });
  const inspect = (windowId?: string, cursor?: string) => void run(async () => {
    setInspectRow(undefined);
    if (view) setPage(await diagnostics({ workspaceId, continuation: view.continuation, windowId, cursor }));
  });

  const current = state.data;
  const approval = current?.approval;
  const held = approval?.state === "waiting" || approval?.state === "elsewhere";
  const windows = page?.windows;
  const report = page?.report;
  const proofReady = proofAvailable();
  const action = (label: string, request: ShadowAction, disabled = false) => <Button s={s} label={label}
    onPress={() => begin(request)} disabled={busy || held || disabled || !proofReady} secondary />;
  const judged = report && judgeReport(report);
  const eligible = !!judged?.usable && !judged.unpaired.length;

  if (current && !current.supported) return <View style={s.body}><Text style={s.text}>{t("shadow.unsupported")}</Text></View>;

  return <ScrollView style={s.screen} contentContainerStyle={s.body}>
    <View style={s.card}>
      <Text style={s.title}>{t("shadow.title")}</Text>
      <Text style={s.text}>{current ? t(current.mode === "off" ? "shadow.off" : current.mode === "shadow" ? "shadow.enabled" : "shadow.unavailable") : t("shadow.loading")}</Text>
      {current && <Text style={s.muted}>{t("shadow.health", { value: current.connection })}</Text>}
      {current?.lastReceipt !== undefined && <Text style={s.muted}>{t("shadow.lastReceipt", { time: new Date(current.lastReceipt).toLocaleString() })}</Text>}
      {current?.mode === "shadow" && !current.window && <Text style={s.muted}>{t("shadow.awaitingWindow")}</Text>}
      {current?.baselineExpired && <Text style={s.danger}>{t("shadow.baselineExpired")}</Text>}
      {current?.baselineUnconfirmed && <Text style={s.danger}>{t("shadow.baselineUnconfirmed")}</Text>}
      {notice && <Text style={s.muted}>{t(notice === "pending" ? "shadow.awaitingWindow" : "shadow.starting")}</Text>}
      {!proofReady && <Text style={s.muted}>{t("shadow.proofUnavailable")}</Text>}
      {error && <Text style={s.danger}>{t("shadow.error")}</Text>}
      {approval?.state === "elsewhere" && <Text style={s.muted}>{t("shadow.passphraseElsewhere")}</Text>}
      {approval && approval.state !== "waiting" && approval.state !== "elsewhere" && <>
        <Text style={s.danger}>{t(`shadow.passphraseEnded.${approval.state}`)}</Text>
        {current?.mode === "shadow" && current.baseline && !current.window && <Text style={s.text}>{t("shadow.passphraseWindow")}</Text>}
      </>}
    </View>
    {approval?.state === "waiting" && <View style={s.card}>
      <Text style={s.title}>{t("shadow.passphrase")}</Text>
      <Text style={s.text}>{t("shadow.passphraseHelp", { method: approval.method, time: new Date(approval.expiresAt).toLocaleTimeString() })}</Text>
      <CommandBox command={approval.command} s={s} />
      <Button s={s} label={t("shadow.cancel")} disabled={busy} secondary onPress={() => void run(async () => {
        await cancel({ workspaceId, id: approval.id });
        await state.refetch();
      })} />
    </View>}
    <View style={s.card}>
      <TextInput accessibilityLabel={t("shadow.binary")} placeholder={t("shadow.binary")} value={binary} onChangeText={setBinary}
        autoCapitalize="none" style={s.input} placeholderTextColor={theme.colors.foregroundMuted} />
      <TextInput accessibilityLabel={t("shadow.pin")} placeholder={t("shadow.pin")} value={pin} onChangeText={setPin}
        autoCapitalize="none" style={s.input} placeholderTextColor={theme.colors.foregroundMuted} />
      <View style={s.row}>
        {action(t("shadow.configure"), { action: "configure", path: binary, sha256: pin || undefined }, !current?.supported || !binary || (!!pin && !/^[a-f0-9]{64}$/.test(pin)))}
        {action(t("shadow.start"), { action: "start" }, !current?.configured)}
        {action(t("shadow.credentials"), { action: "credentials" }, !current?.configured)}
      </View>
      <Text style={s.muted}>{t("shadow.credentialHelp")}</Text>
    </View>
    {current?.credentials && <View style={s.card}>
      {!current.enrolled ? action(t("shadow.enrol"), { action: "enrol", workspaceId }) : <>
        <Text style={s.text}>{t("shadow.trust")}</Text>
        <View style={s.row}>
          {(["unknown", "isolated", "sandboxed", "mixed"] as const).map(label => <Button key={label} s={s} label={t(`shadow.trustLabel.${label}`)}
            onPress={() => setTrust(label)} secondary={trust !== label} disabled={busy} />)}
          <Button s={s} label={t("shadow.sandboxedMembers")} onPress={() => setSandboxed(!sandboxed)} secondary={!sandboxed} disabled={busy} />
        </View>
        <View style={s.row}>
          {action(t(current.mode === "shadow" ? "shadow.disable" : "shadow.enable"), { action: "mode", workspaceId,
            mode: current.mode === "shadow" ? "off" : "shadow", host: trust, membersSandboxed: sandboxed })}
          {action(t("shadow.apply"), { action: "apply", workspaceId }, current.mode !== "shadow")}
          {action(t("shadow.diagnostics"), { action: "diagnostics", workspaceId })}
        </View>
      </>}
    </View>}
    {pending && <View style={s.card}>
      <Text style={s.title}>{t("shadow.approval")}</Text>
      <Text style={s.text}>{t("shadow.approvalHelp")}</Text>
      {!!pending.detail && <Text selectable style={s.muted}>{pending.detail}</Text>}
      <CommandBox command={pending.command} s={s} />
      <View style={s.row}>
        <Button s={s} label={t("shadow.confirm")} disabled={busy} onPress={finish} />
        <Button s={s} label={t("shadow.cancel")} disabled={busy} onPress={() => setPending(undefined)} secondary />
      </View>
    </View>}
    {view && <View style={s.card}>
      <Text style={s.title}>{t("shadow.windows")}</Text>
      {page?.approval && <>
        <Text style={s.text}>{t("shadow.passphraseRead")}</Text>
        <CommandBox command={page.approval.command} s={s} />
        <Button s={s} label={t("shadow.passphraseCheck")} disabled={busy} onPress={() => inspect()} />
      </>}
      {windows?.windows.map(window => <Button key={window.window_id} s={s} label={`${new Date(window.opened_at).toLocaleString()} · ${window.state}`}
        onPress={() => inspect(window.window_id)} disabled={busy} secondary />)}
      {!!windows?.next_cursor && <Button s={s} label={t("shadow.more")} onPress={() => inspect(undefined, windows.next_cursor)} disabled={busy} secondary />}
      {report && <>
        <Text style={s.text}>{t("shadow.windowEvidence", { host: report.window.trust.host,
          baseline: Number(report.window.baseline_trusted), rollback: Number(report.window.control_rollback),
          revision: report.window.policy_revision, mode: report.window.mode_revision, control: report.window.control_revision })}</Text>
        <Text style={s.muted}>{t("shadow.attestation", { sandbox: Number(report.window.trust.members_sandboxed),
          operator: Number(report.window.trust.operator_approved_baseline), version: report.window.comparator_version })}</Text>
        {!eligible && <Text style={s.danger}>{t("shadow.ineligible")}</Text>}
        <Text style={s.muted}>{t("shadow.bypass")}</Text>
        {page?.instrumented !== undefined && <Text style={s.muted}>{t("shadow.instrumented", { count: page.instrumented })}</Text>}
        {report.window.captures?.map(run => <Text key={run.run_id} style={s.muted}>{t("shadow.capture", { count: run.count,
          min: run.min_ordinal, max: run.max_ordinal, gaps: run.ordinal_gaps })}</Text>)}
        {report.window.captures?.filter(run => !!run.ordinal_duplicates).map(run => <Text key={run.run_id} style={s.muted}>
          {t("shadow.duplicates", { count: run.ordinal_duplicates ?? 0 })}
        </Text>)}
        {report.gaps.some(gap => gap.reason === "apply_before_window") && <Text style={s.danger}>{t("shadow.applyUncovered")}</Text>}
        {report.window.captures_truncated && <Text style={s.muted}>{t("shadow.truncated")}</Text>}
        {report.rows.map(({ operation, stage, counts }) => <View key={`${operation}:${stage}`} style={s.card}>
          <Text style={s.text}>{operation} · {stage}</Text>
          <Text style={s.muted}>{t("shadow.counts", { ...counts, recorded_only: counts.recorded_only ?? 0,
            paired: counts.match + counts.expected_difference + counts.mismatch })}</Text>
          {Object.entries(counts.by_code ?? {}).slice(0, 20).map(([code, count]) => <Text key={code} style={s.muted}>{code} · {count}</Text>)}
          <Button s={s} label={t("shadow.stageDetails")} disabled={busy} onPress={() => setInspectRow({ operation, stage })} secondary />
          {inspectRow?.operation === operation && inspectRow.stage === stage && <StageDetails workspaceId={workspaceId}
            windowId={report.window.window_id} continuation={view.continuation} until={view.until} row={inspectRow} theme={theme} />}
        </View>)}
        {judged?.unpaired.map(operation => <Text key={operation} style={s.muted}>
          {t("shadow.noEvidence", { operation })}
        </Text>)}
        {judged?.usable && report.window.state === "open" && <ConfirmReport key={report.window.window_id} workspaceId={workspaceId} continuation={view.continuation} unpaired={judged.unpaired} s={s} />}
      </>}
      {Object.entries(page?.localDrops ?? {}).map(([reason, count]) => <Text key={reason} style={s.muted}>{t("shadow.localDrop", { reason, count })}</Text>)}
      <Button s={s} label={t("shadow.closeView")} onPress={() => { setView(undefined); setPage(undefined); setInspectRow(undefined); }} secondary />
    </View>}
  </ScrollView>;
}

/** The switch to the kernel needs the user's confirmation of this report. Without activation, nothing is shown or sent. */
export function ConfirmReport({ workspaceId, continuation, unpaired, s }: { workspaceId: string; continuation: string; unpaired: readonly Operation[]; s: Styles }) {
  const { t } = useTranslation(messages);
  const readState = useRpc(kernelStateRpc), confirm = useRpc(kernelConfirmRpc);
  const kernel = useQuery({ queryKey: ["kernel-state", workspaceId], queryFn: () => readState({ workspaceId }), retry: false });
  const open = useContext(KernelPanelLink);
  const [accepted, setAccepted] = useState<readonly Operation[]>([]);
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<RpcOutput<typeof kernelConfirmRpc> | "error">();
  if (!kernel.data?.available) return null;
  const saved = result !== "error" && result?.state === "saved" ? result : undefined;
  return <View style={s.card}>
    <Text style={s.title}>{t("kernelPanel.report.title")}</Text>
    <Text style={s.text}>{t("kernelPanel.report.text")}</Text>
    {unpaired.map(operation => <View key={operation} style={s.row}>
      <Switch accessibilityLabel={t("kernelPanel.report.accept", { operation })} value={accepted.includes(operation)} disabled={busy}
        onValueChange={on => setAccepted(on ? [...accepted, operation] : accepted.filter(item => item !== operation))} />
      <Text style={s.text}>{t("kernelPanel.report.accept", { operation })}</Text>
    </View>)}
    <Button s={s} label={t("kernelPanel.report.confirm")} disabled={busy} onPress={() => {
      setBusy(true);
      setResult(undefined);
      void confirm({ workspaceId, continuation, accept: [...accepted] }).then(setResult, () => setResult("error")).finally(() => setBusy(false));
    }} />
    {result === "error" || (result && result.state === "unavailable") ? <Text accessibilityRole="alert" style={s.danger}>{t("shadow.error")}</Text>
      : result?.state === "unusable" ? <Text accessibilityRole="alert" style={s.danger}>{t("kernelPanel.report.unusable")}</Text>
        : result?.state === "approval" && <>
          <Text style={s.text}>{t("kernelPanel.decide.approve", { button: t("kernelPanel.report.confirm") })}</Text>
          <CommandBox command={result.command} s={s} />
        </>}
    {saved && <Text accessibilityRole="alert" style={s.text}>{saved.differences.length ? t("kernelPanel.report.differs", { operations: saved.differences.join(", ") })
      : saved.missing.length ? t("kernelPanel.report.missing", { operations: saved.missing.join(", ") }) : t("kernelPanel.report.saved")}</Text>}
    {saved && open && <Button s={s} secondary label={t("kernelPanel.button.open")} onPress={open} />}
  </View>;
}

type Operation = (typeof shadowOperations)[number];
type StageInput = RpcInput<typeof shadowStagesRpc>;
type StageRow = Pick<Required<StageInput>, "operation" | "stage">;
type StageFilters = Pick<StageInput, "operation" | "stage" | "classification" | "attempt_id" | "code">;

function StageDetails({ workspaceId, windowId, continuation, until, row, theme }:
  Pick<StageInput, "workspaceId" | "windowId" | "continuation"> & { until: number; row: StageRow; theme: PluginWorkspacePanelProps["theme"] }) {
  const { t } = useTranslation(messages);
  const s = styles(theme.colors, true);
  const read = useRpc(shadowStagesRpc);
  const [classification, setClassification] = useState<StageInput["classification"]>();
  const [attempt, setAttempt] = useState("");
  const [code, setCode] = useState("");
  const [result, setResult] = useState<{ filters: StageFilters; page: RpcOutput<typeof shadowStagesRpc> }>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(false);
  const load = async (filters: StageFilters, cursor?: string) => {
    if (Date.now() >= until) return;
    setBusy(true);
    setError(false);
    try { setResult({ filters, page: await read({ workspaceId, windowId, continuation, ...filters, cursor }) }); }
    catch { setResult(undefined); setError(true); }
    finally { setBusy(false); }
  };
  const search = () => void load(attempt ? { attempt_id: attempt, code: code || undefined } : { ...row, classification, code: code || undefined });
  return <View style={s.card}>
    <Text style={s.muted}>{t("shadow.stageFilters")}</Text>
    <View style={s.row}>
      {([undefined, ...shadowClassifications] as const).map(value => <Button key={value ?? "all"} s={s}
        label={value ? t(`shadow.classificationLabel.${value}`) : t("shadow.allClassifications")}
        onPress={() => setClassification(value)} secondary={value !== classification} disabled={busy || !!attempt} />)}
    </View>
    <TextInput accessibilityLabel={t("shadow.attemptFilter")} placeholder={t("shadow.attemptFilter")} value={attempt}
      onChangeText={setAttempt} autoCapitalize="none" style={s.input} placeholderTextColor={theme.colors.foregroundMuted} />
    <TextInput accessibilityLabel={t("shadow.codeFilter")} placeholder={t("shadow.codeFilter")} value={code}
      onChangeText={setCode} autoCapitalize="none" style={s.input} placeholderTextColor={theme.colors.foregroundMuted} />
    <Button s={s} label={t("shadow.loadStages")} onPress={search}
      disabled={busy || (!!attempt && !shadowKey.safeParse(attempt).success) || (!!code && !shadowCode.safeParse(code).success)} />
    {error && <Text style={s.danger}>{t("shadow.error")}</Text>}
    {result?.page.stages.length === 0 && <Text style={s.muted}>{t("shadow.noStages")}</Text>}
    {result?.page.stages.map(stage => <View key={stage.observation_id} style={s.card}>
      <Text style={s.text}>{stage.operation} · {stage.stage} · {t(`shadow.classificationLabel.${stage.classification.kind}`)}</Text>
      <Text style={s.muted}>{t("shadow.stageDecisions", { native: stage.native.outcome, kernel: stage.kernel.outcome })}</Text>
      <Text style={s.muted}>{new Date(stage.observed_at).toLocaleString()}</Text>
      {"code" in stage.classification && <Text style={s.muted}>{stage.classification.code}</Text>}
      {"missing" in stage.classification && <Text style={s.muted}>{stage.classification.missing.join(", ")}</Text>}
      <Button s={s} label={t("shadow.openAttempt")} disabled={busy} onPress={() => {
        setAttempt(stage.attempt_id); setCode(""); void load({ attempt_id: stage.attempt_id });
      }} secondary />
    </View>)}
    {!!result?.page.next_cursor && <Button s={s} label={t("shadow.more")} disabled={busy}
      onPress={() => void load(result.filters, result.page.next_cursor)} secondary />}
  </View>;
}
