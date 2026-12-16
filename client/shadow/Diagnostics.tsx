import { useRpc } from "@getpaseo/plugin/client";
import type { RpcOutput } from "@getpaseo/plugin";
import { type ReactNode, useContext, useState } from "react";
import { Text, View as Box } from "react-native";
import { kernelConfirmRpc } from "../../shared/kernel-rpc";
import { judgeReport, type ShadowOperation } from "../../shared/shadow-evidence";
import type { shadowDiagnosticsRpc } from "../../shared/shadow-rpc";
import { CommandBox } from "../CommandBox";
import { Act, Line, time, useTexts } from "../kernel/parts";
import { KernelPanelLink } from "../KernelNotice";
import { Button } from "../kit/controls";
import { Notice, Row, SwitchRow } from "../kit/layout";
import { ExpandRow, FactRow } from "../kit/rows";
import { space, type, useKit } from "../kit/theme";
import { Inset } from "./parts";
import { StageDetails } from "./Stages";

export type View = { continuation: string; until: number };
type Page = RpcOutput<typeof shadowDiagnosticsRpc>;
type Report = NonNullable<Page["report"]>;

/** The kernel's windows and one report. The judgement comes first, then what it is based on. */
export function Diagnostics({ workspaceId, view, page, busy, quiet, inspect, onConfirmed, onClose }: {
  workspaceId: string; view: View; page?: Page; busy: boolean; /** The page has its main action elsewhere. */ quiet: boolean;
  inspect(windowId?: string, cursor?: string): void; onConfirmed(complete: boolean): void; onClose(): void;
}) {
  const { t } = useTexts(), windows = page?.windows, report = page?.report, drops = Object.entries(page?.localDrops ?? {});
  const missing = drops.length > 0 && <Box style={{ gap: space.xs }}>
    <Line strong>{t("shadow.localDrops")}</Line>
    {drops.map(([reason, count]) => <FactRow dense key={reason} label={reason} value={String(count)} />)}
  </Box>;
  return <Box style={{ gap: space.lg }}>
    <Box style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: space.sm }}>
      <Box style={{ flexGrow: 1, flexShrink: 1 }}><Line strong>{t("shadow.openUntil", { time: time(view.until) })}</Line></Box>
      <Button label={t("shadow.closeView")} onPress={onClose} />
    </Box>
    {page?.approval && <Box style={{ gap: space.sm }}>
      <Line>{t("shadow.passphraseRead")}</Line>
      <CommandBox command={page.approval.command} />
      <Act kind={quiet ? "secondary" : "primary"} label={t("shadow.passphraseCheck")} disabled={busy} onPress={() => inspect()} />
    </Box>}
    {!!windows?.windows.length && <Box style={{ gap: space.xs }}>
      <Line strong>{t("shadow.windows")}</Line>
      <Inset>{windows.windows.map(window => <Row key={window.window_id} title={time(window.opened_at)} detail={window.window_id === report?.window.window_id ? `${window.state} · ${t("shadow.windowShown")}` : window.state}
        disabled={busy} onPress={() => inspect(window.window_id)} />)}</Inset>
      {!!windows.next_cursor && <Act label={t("shadow.more")} disabled={busy} onPress={() => inspect(undefined, windows.next_cursor)} />}
    </Box>}
    {page && !page.approval && !report && <Line>{t("shadow.noReport")}</Line>}
    {report ? <ReportView key={report.window.window_id} report={report} instrumented={page?.instrumented} workspaceId={workspaceId} view={view} quiet={quiet} missing={missing} onConfirmed={onConfirmed} /> : missing}
  </Box>;
}

function ReportView({ report, instrumented, workspaceId, view, quiet, missing, onConfirmed }: { report: Report; instrumented?: number; workspaceId: string; view: View; quiet: boolean; /** What never reached the kernel. The user should know it before confirming. */ missing: ReactNode; onConfirmed(complete: boolean): void }) {
  const { t } = useTexts(), { window, rows, gaps } = report, judged = judgeReport(report);
  const [opened, setOpened] = useState<string>(), [details, setDetails] = useState(false), [rest, setRest] = useState(false), [stage, setStage] = useState<string>();
  const uncovered = gaps.some(gap => gap.reason === "apply_before_window"), yes = (value: boolean) => t(value ? "shadow.yes" : "shadow.no");
  const faults = [...!window.baseline_trusted || !window.trust.operator_approved_baseline ? ["baseline" as const] : [], ...window.control_rollback ? ["rollback" as const] : [],
    ...window.state === "discarded" ? ["discarded" as const] : [], ...!window.captures.length ? ["empty" as const] : []];
  // What the kernel decided differently comes first. Otherwise the order is the kernel's.
  const operations = [...new Set([...judged.differences, ...rows.map(row => row.operation)])];
  const sumOf = (operation: ShadowOperation, pick: (counts: Report["rows"][number]["counts"]) => number) => rows.filter(row => row.operation === operation).reduce((total, row) => total + pick(row.counts), 0);
  // Only an operation that was compared, without a difference and without a gap, may stand in the closed group.
  const fine = (operation: ShadowOperation) => !judged.unpaired.includes(operation) && !sumOf(operation, counts => counts.mismatch + counts.incomplete + counts.missing + counts.late + counts.expired + counts.dropped);
  const shown = operations.filter(operation => !fine(operation)), others = operations.filter(fine);
  const operationRow = (operation: ShadowOperation) => {
    const own = rows.filter(row => row.operation === operation), sum = (pick: Parameters<typeof sumOf>[1]) => sumOf(operation, pick);
    const mismatch = sum(counts => counts.mismatch), open = opened === operation;
    return <ExpandRow key={operation} label={operation} open={open} onPress={() => { setOpened(open ? undefined : operation); setStage(undefined); }}
      detail={t("shadow.summary", { paired: sum(counts => counts.match + counts.expected_difference + counts.mismatch), incomplete: sum(counts => counts.incomplete + counts.missing) })} warning={mismatch ? t("shadow.different", { count: mismatch }) : undefined}>
      <Box style={{ gap: space.lg, paddingHorizontal: space.lg, paddingBottom: space.lg }}>{own.map(row => {
        const codes = Object.entries(row.counts.by_code), { counts } = row, staged = stage === row.stage;
        return <Box key={row.stage} style={{ gap: space.sm }}>
          <Line strong>{`${operation} · ${row.stage}`}</Line>
          <Line tone="muted">{t("shadow.counts", { ...counts, paired: counts.match + counts.expected_difference + counts.mismatch })}</Line>
          {codes.slice(0, 20).map(([code, count]) => <FactRow dense key={code} label={code} value={String(count)} />)}
          {codes.length > 20 && <Line small tone="muted">{t("kernelPanel.last.more", { count: codes.length - 20 })}</Line>}
          <Act label={t(staged ? "shadow.hideStages" : "shadow.stageDetails")} onPress={() => setStage(staged ? undefined : row.stage)} />
          {staged && <StageDetails workspaceId={workspaceId} windowId={window.window_id} continuation={view.continuation} until={view.until} row={{ operation, stage: row.stage }} />}
        </Box>;
      })}</Box>
    </ExpandRow>;
  };
  return <>
    <Box style={{ gap: space.md }}>
      <Line strong>{t("shadow.judgement")}</Line>
      {!judged.usable && <Notice inCard standing tone="danger" title={t("shadow.ineligible")} text={faults.map(fault => t(`shadow.fault.${fault}`)).join("\n")} />}
      {judged.differences.length > 0 && <Notice inCard standing tone="danger" text={t("shadow.differs", { operations: judged.differences.join(", ") })} />}
      {judged.unpaired.length > 0 && <Notice inCard standing tone="warning" text={t("shadow.noEvidence", { operations: judged.unpaired.join(", ") })} />}
      {uncovered && <Notice inCard standing tone="warning" text={t("shadow.applyUncovered")} />}
      {window.captures_truncated && <Notice inCard standing tone="warning" text={t("shadow.truncated")} />}
      {judged.usable && !judged.differences.length && <Notice inCard tone="info" text={t(judged.unpaired.length ? "shadow.usable" : "shadow.clean")} />}
      <Line tone="muted">{t("shadow.bypass")}</Line>
    </Box>
    <Box style={{ gap: space.xs }}>
      {operations.length > 0 && <Line strong>{t("shadow.operations")}</Line>}
      <Inset>
        {shown.map(operationRow)}
        {others.length > 0 && <ExpandRow label={t("shadow.others", { count: others.length })} detail={t("shadow.othersHint")} open={rest} onPress={() => setRest(!rest)}><Box>{others.map(operationRow)}</Box></ExpandRow>}
        <ExpandRow label={t("shadow.windowDetails")} open={details} onPress={() => setDetails(!details)}>
      <FactRow label={t("shadow.fact.host")} value={t(`shadow.trustLabel.${window.trust.host}`)} />
      <FactRow label={t("shadow.fact.sandboxed")} value={yes(window.trust.members_sandboxed)} />
      <FactRow label={t("shadow.fact.trusted")} value={yes(window.baseline_trusted)} />
      <FactRow label={t("shadow.fact.approved")} value={yes(window.trust.operator_approved_baseline)} />
      <FactRow label={t("shadow.fact.rollback")} value={yes(window.control_rollback)} />
      <FactRow label={t("shadow.fact.revisions")} value={`${window.policy_revision} · ${window.mode_revision} · ${window.control_revision}`} />
      <FactRow label={t("shadow.fact.comparator")} value={window.comparator_version} />
      {instrumented !== undefined && <FactRow label={t("shadow.instrumented")} value={String(instrumented)} />}
      {window.captures.map(run => <FactRow key={run.run_id} label={t("shadow.fact.capture")} value={String(run.count)} detail={t("shadow.capture", { min: run.min_ordinal, max: run.max_ordinal, gaps: run.ordinal_gaps, duplicates: run.ordinal_duplicates })} />)}
        </ExpandRow>
      </Inset>
    </Box>
    {missing}
    {judged.usable && window.state === "open" && <ConfirmReport workspaceId={workspaceId} continuation={view.continuation} unpaired={judged.unpaired} quiet={quiet || judged.differences.length > 0} onConfirmed={onConfirmed} />}
  </>;
}

/** The switch to the kernel needs the user's confirmation of this report. */
export function ConfirmReport({ workspaceId, continuation, unpaired, quiet, onConfirmed }: { workspaceId: string; continuation: string; unpaired: readonly ShadowOperation[]; quiet?: boolean; /** Whether nothing stayed open. */ onConfirmed?(complete: boolean): void }) {
  const { t } = useTexts(), { colors } = useKit();
  const confirm = useRpc(kernelConfirmRpc);
  const open = useContext(KernelPanelLink);
  const [accepted, setAccepted] = useState<readonly ShadowOperation[]>([]);
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<RpcOutput<typeof kernelConfirmRpc> | "error">();
  const saved = result !== "error" && result?.state === "saved" ? result : undefined, complete = !!saved && !saved.differences.length && !saved.missing.length;
  return <Box style={{ gap: space.md }}>
    <Box style={{ gap: space.xs }}><Text accessibilityRole="header" style={{ ...type.strong, color: colors.text }}>{t("kernelPanel.report.title")}</Text><Line>{t("kernelPanel.report.text")}</Line></Box>
    {unpaired.length > 0 && <Inset>{unpaired.map(operation => <SwitchRow key={operation} label={t("kernelPanel.report.accept", { operation })} value={accepted.includes(operation)} disabled={busy}
      onValueChange={on => setAccepted(on ? [...accepted, operation] : accepted.filter(item => item !== operation))} />)}</Inset>}
    <Act kind={quiet || complete ? "secondary" : "primary"} label={t("kernelPanel.report.confirm")} disabled={busy} onPress={() => {
      setBusy(true);
      setResult(undefined);
      void confirm({ workspaceId, continuation, accept: [...accepted] }).then(answer => {
        setResult(answer);
        if (answer.state === "saved") onConfirmed?.(!answer.differences.length && !answer.missing.length);
      }, () => setResult("error")).finally(() => setBusy(false));
    }} />
    {result === "error" ? <Notice inCard tone="danger" text={t("shadow.error")} />
      : result?.state === "unusable" ? <Notice inCard tone="danger" text={t("kernelPanel.report.unusable")} />
        : result?.state === "approval" && <>
          <Line>{t("kernelPanel.decide.approve", { button: t("kernelPanel.report.confirm") })}</Line>
          <CommandBox command={result.command} />
          <Line small tone="muted">{t("kernelPanel.facts.until", { time: time(result.expiresAt) })}</Line>
        </>}
    {saved && <Notice inCard tone={complete ? "info" : "warning"} text={saved.differences.length ? t("kernelPanel.report.differs", { operations: saved.differences.join(", ") })
      : saved.missing.length ? t("kernelPanel.report.missing", { operations: saved.missing.join(", ") }) : t("kernelPanel.report.saved")} />}
    {saved && open && <Act kind={complete && !quiet ? "primary" : "secondary"} label={t("kernelPanel.button.open")} onPress={open} />}
  </Box>;
}
