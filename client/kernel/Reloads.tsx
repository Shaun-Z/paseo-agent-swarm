import { useRpc } from "@getpaseo/plugin/client";
import { useEffect, useState } from "react";
import { kernelReloadRpc, type WaitingReload } from "../../shared/kernel-rpc";
import { Dialog } from "../kit/Dialog";
import { Card, Notice, Section } from "../kit/layout";
import { CardText } from "../kit/rows";
import { Act, Line, numbers, type OpenAgent, SessionLink, useTexts } from "./parts";

/** Whether the question about one session is still the question about the other. */
const same = (a: WaitingReload, b: WaitingReload) => a.agentId === b.agentId && a.cause === b.cause && a.count === b.count && String(a.own ?? []) === String(b.own ?? []) && String(a.others ?? []) === String(b.others ?? []);

export function ReloadList({ reloads, workspaceId, onOpenAgent, refresh }: { reloads: readonly WaitingReload[]; workspaceId: string; onOpenAgent: OpenAgent; refresh(): void }) {
  const { t } = useTexts();
  const reload = useRpc(kernelReloadRpc);
  const [asked, setAsking] = useState<WaitingReload>();
  // The question ends when its session has left the list or waits for something else. So what is sent is always what is shown.
  const asking = asked && reloads.find(item => same(item, asked)), over = !!asked && !asking;
  useEffect(() => { if (over) setAsking(undefined); }, [over]);
  const [busy, setBusy] = useState(false);
  const [answer, setAnswer] = useState<"requested" | "changed" | "error">();
  const request = (item: WaitingReload) => {
    setBusy(true);
    setAnswer(undefined);
    void reload({ workspaceId, agentId: item.agentId, ...(item.cause === "background_commands" && { endBackgroundWork: true }),
      ...(item.cause === "message_unclear" && item.others?.length && { acceptedUnclear: item.others }) })
      .then(result => setAnswer(result.state === "requested" ? "requested" : "changed"), () => setAnswer("error"))
      .finally(() => { setBusy(false); setAsking(undefined); refresh(); });
  };
  const cause = (item: WaitingReload) => item.cause !== "message_unclear" ? t(`kernelPanel.cause.${item.cause}`, { count: item.count ?? 0 })
    : item.own?.length ? t("kernelPanel.cause.own_unclear", { numbers: numbers(item.own) })
      : item.others?.length ? t("kernelPanel.cause.other_unclear", { numbers: numbers(item.others) }) : t("kernelPanel.cause.some_unclear");
  // The same rule as on the server, which applies it again.
  const allowed = (item: WaitingReload) => item.cause === "failed" || item.cause === "background_commands" || (item.cause === "message_unclear" && !item.own?.length && !!item.others?.length);
  const asks = (item: WaitingReload) => item.cause !== "failed", ends = asking?.cause === "background_commands";
  return <Section title={t("kernelPanel.reload.title")}><Card rows>
    <CardText>
      <Line>{t("kernelPanel.reload.text")}</Line>
      {answer && <Notice inCard tone={answer === "requested" ? "info" : answer === "changed" ? "warning" : "danger"} text={t(answer === "requested" ? "kernelPanel.reload.requested" : answer === "changed" ? "kernelPanel.ask.changed" : "kernelPanel.answer.error")} />}
    </CardText>
    {reloads.map(item => <CardText key={item.agentId}>
      <SessionLink member={item.memberId} agentId={item.agentId} onOpenAgent={onOpenAgent} />
      <Line tone="muted">{cause(item)}</Line>
      {allowed(item) && <Act disabled={busy} label={t(item.cause === "background_commands" ? "kernelPanel.reload.end" : "kernelPanel.reload.now")} hint={t("kernelPanel.reload.nowHint")} onPress={() => asks(item) ? setAsking(item) : request(item)} />}
    </CardText>)}
  </Card>
    <Dialog open={!!asking} title={!asking ? "" : ends ? t("kernelPanel.reload.askEnd", { member: asking.memberId }) : t("kernelPanel.reload.askUnclear", { member: asking.memberId, numbers: numbers(asking.others ?? []) })}
      cancel={t("kernelPanel.button.cancel")} cancelDisabled={busy} onClose={() => setAsking(undefined)}
      action={{ label: t(ends ? "kernelPanel.reload.end" : "kernelPanel.reload.now"), disabled: busy, onPress: () => { if (asking) request(asking); } }}>
      {asking && <><Line>{cause(asking)}</Line><Line tone="muted">{t("kernelPanel.reload.nowHint")}</Line></>}
    </Dialog>
  </Section>;
}
