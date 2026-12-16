import { useRpc } from "@getpaseo/plugin/client";
import type { RpcInput, RpcOutput } from "@getpaseo/plugin";
import { useState } from "react";
import { View } from "react-native";
import { shadowClassifications, shadowCode, shadowKey, shadowStagesRpc } from "../../shared/shadow-rpc";
import { Act, Line, time, useTexts } from "../kernel/parts";
import { Notice } from "../kit/layout";
import { CardText, Field, MenuRow } from "../kit/rows";
import { space } from "../kit/theme";
import { Inset } from "./parts";

type StageInput = RpcInput<typeof shadowStagesRpc>;
type StageRow = Pick<Required<StageInput>, "operation" | "stage">;
type StageFilters = Pick<StageInput, "operation" | "stage" | "classification" | "attempt_id" | "code">;

/** The single decisions behind one line of the report. Names and codes stay as the kernel writes them. */
export function StageDetails({ workspaceId, windowId, continuation, until, row }: Pick<StageInput, "workspaceId" | "windowId" | "continuation"> & { until: number; row: StageRow }) {
  const { t } = useTexts();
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
  const badAttempt = !!attempt && !shadowKey.safeParse(attempt).success, badCode = !!code && !shadowCode.safeParse(code).success;
  const name = (value: StageInput["classification"]) => value ? t(`shadow.classificationLabel.${value}`) : t("shadow.allClassifications");
  return <View style={{ gap: space.md }}>
    <Line tone="muted">{t("shadow.stageFilters")}</Line>
    <Inset><MenuRow label={t("shadow.classification")} value={name(classification)} disabled={busy || !!attempt} detail={attempt ? t("shadow.classificationOff") : undefined}
      entries={([undefined, ...shadowClassifications] as const).map(value => ({ id: value ?? "all", label: name(value), checked: value === classification, onPress: () => setClassification(value) }))} /></Inset>
    <View style={{ gap: space.xs }}><Line>{t("shadow.attemptFilter")}</Line><Field plain label={t("shadow.attemptFilter")} value={attempt} onChange={setAttempt} /></View>
    <View style={{ gap: space.xs }}><Line>{t("shadow.codeFilter")}</Line><Field plain label={t("shadow.codeFilter")} value={code} onChange={setCode} /></View>
    <Act label={t("shadow.loadStages")} onPress={search} disabled={busy || badAttempt || badCode} hint={badAttempt ? t("shadow.badAttempt") : badCode ? t("shadow.badCode") : undefined} />
    {error && <Notice inCard tone="danger" text={t("shadow.error")} />}
    {result?.page.stages.length === 0 && <Line>{t("shadow.noStages")}</Line>}
    {!!result?.page.stages.length && <Inset>{result.page.stages.map(stage => <CardText key={stage.observation_id}>
      <View style={{ gap: space.xs }}>
        <Line>{`${stage.operation} · ${stage.stage} · ${t(`shadow.classificationLabel.${stage.classification.kind}`)}`}</Line>
        <Line tone="muted">{t("shadow.stageDecisions", { native: stage.native.outcome, kernel: stage.kernel.outcome })}</Line>
        {"code" in stage.classification && <Line tone="muted">{stage.classification.code}</Line>}
        {"missing" in stage.classification && <Line tone="muted">{stage.classification.missing.join(", ")}</Line>}
        <Line small tone="muted">{time(stage.observed_at)}</Line>
      </View>
      <Act label={t("shadow.openAttempt")} disabled={busy} onPress={() => { setAttempt(stage.attempt_id); setCode(""); void load({ attempt_id: stage.attempt_id }); }} />
    </CardText>)}</Inset>}
    {!!result?.page.next_cursor && <Act label={t("shadow.moreStages")} disabled={busy} onPress={() => void load(result.filters, result.page.next_cursor)} />}
  </View>;
}
