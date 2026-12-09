import { useEffect, useState } from "react";
import { Text, View } from "react-native";
import { useRpc, useTranslation, type PluginWorkspacePanelProps } from "@getpaseo/plugin/client";
import { ScrollView, TextInput } from "@getpaseo/plugin/client/ui";
import type { RpcOutput } from "@getpaseo/plugin";
import { useQuery } from "@tanstack/react-query";
import { shadowConsumeRpc, shadowDiagnosticsRpc, shadowOperations, shadowPrepareRpc, shadowStateRpc, type ShadowAction } from "../shared/shadow-rpc";
import { messages } from "./i18n";
import { Button, styles } from "./ui";

const digest = (bytes: Uint8Array) => Array.from(bytes, byte => byte.toString(16).padStart(2, "0")).join("");
const proofAvailable = () => typeof globalThis.crypto?.getRandomValues === "function" && typeof globalThis.crypto.subtle?.digest === "function";
async function approvalProof() {
  const crypto = globalThis.crypto;
  const continuation = digest(crypto.getRandomValues(new Uint8Array(32)));
  return { continuation, commitment: digest(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(continuation)))) };
}

export function ShadowPanel({ workspaceId, theme }: PluginWorkspacePanelProps) {
  const { t } = useTranslation(messages);
  const s = styles(theme.colors, true);
  const read = useRpc(shadowStateRpc), prepare = useRpc(shadowPrepareRpc), consume = useRpc(shadowConsumeRpc), diagnostics = useRpc(shadowDiagnosticsRpc);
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

  useEffect(() => {
    if (!view) return;
    const timer = setTimeout(() => { setView(undefined); setPage(undefined); }, Math.max(0, view.until - Date.now()));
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
    if (result.outcome !== "complete") setNotice(result.outcome);
    if (result.viewExpiresAt !== undefined) {
      setView({ until: result.viewExpiresAt, continuation: pending.continuation });
      setPage(await diagnostics({ workspaceId, continuation: pending.continuation }));
    }
    void state.refetch();
  });
  const inspect = (windowId?: string, cursor?: string) => void run(async () => {
    if (view) setPage(await diagnostics({ workspaceId, continuation: view.continuation, windowId, cursor }));
  });

  const current = state.data;
  const windows = page?.windows;
  const report = page?.report;
  const proofReady = proofAvailable();
  const action = (label: string, request: ShadowAction, disabled = false) => <Button s={s} label={label}
    onPress={() => begin(request)} disabled={busy || disabled || !proofReady} secondary />;
  const operationsWithPairs = new Set(report?.rows.filter(row => !row.counts.no_evidence).map(row => row.operation));
  const eligible = !!report && report.window.baseline_trusted && report.window.trust.operator_approved_baseline &&
    !report.window.control_rollback && report.window.state !== "discarded" && !!report.window.captures?.length &&
    shadowOperations.every(operation => operationsWithPairs.has(operation));

  if (current && !current.supported) return <View style={s.body}><Text style={s.text}>{t("shadow.unsupported")}</Text></View>;

  return <ScrollView style={s.screen} contentContainerStyle={s.body}>
    <View style={s.card}>
      <Text style={s.title}>{t("shadow.title")}</Text>
      <Text style={s.text}>{current ? t(current.mode === "off" ? "shadow.off" : current.mode === "shadow" ? "shadow.enabled" : "shadow.unavailable") : t("shadow.loading")}</Text>
      {current && <Text style={s.muted}>{t("shadow.health", { value: current.connection })}</Text>}
      {current?.lastReceipt !== undefined && <Text style={s.muted}>{t("shadow.lastReceipt", { time: new Date(current.lastReceipt).toLocaleString() })}</Text>}
      {current?.mode === "shadow" && !current.window && <Text style={s.muted}>{t("shadow.awaitingWindow")}</Text>}
      {current?.baselineExpired && <Text style={s.danger}>{t("shadow.baselineExpired")}</Text>}
      {notice && <Text style={s.muted}>{t(notice === "pending" ? "shadow.awaitingWindow" : "shadow.starting")}</Text>}
      {!proofReady && <Text style={s.muted}>{t("shadow.proofUnavailable")}</Text>}
      {error && <Text style={s.danger}>{t("shadow.error")}</Text>}
    </View>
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
      <Text selectable style={s.text}>{pending.command}</Text>
      <View style={s.row}>
        <Button s={s} label={t("shadow.confirm")} disabled={busy} onPress={finish} />
        <Button s={s} label={t("shadow.cancel")} disabled={busy} onPress={() => setPending(undefined)} secondary />
      </View>
    </View>}
    {view && <View style={s.card}>
      <Text style={s.title}>{t("shadow.windows")}</Text>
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
        {report.window.captures_truncated && <Text style={s.muted}>{t("shadow.truncated")}</Text>}
        {report.rows.map(({ operation, stage, counts }) => <View key={`${operation}:${stage}`} style={s.card}>
          <Text style={s.text}>{operation} · {stage}</Text>
          <Text style={s.muted}>{t("shadow.counts", { ...counts, recorded_only: counts.recorded_only ?? 0,
            paired: counts.match + counts.expected_difference + counts.mismatch })}</Text>
          {Object.entries(counts.by_code ?? {}).slice(0, 20).map(([code, count]) => <Text key={code} style={s.muted}>{code} · {count}</Text>)}
        </View>)}
        {shadowOperations.filter(operation => !operationsWithPairs.has(operation)).map(operation => <Text key={operation} style={s.muted}>
          {t("shadow.noEvidence", { operation })}
        </Text>)}
      </>}
      {Object.entries(page?.localDrops ?? {}).map(([reason, count]) => <Text key={reason} style={s.muted}>{t("shadow.localDrop", { reason, count })}</Text>)}
      <Button s={s} label={t("shadow.closeView")} onPress={() => { setView(undefined); setPage(undefined); }} secondary />
    </View>}
  </ScrollView>;
}
