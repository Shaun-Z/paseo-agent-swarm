import { useRpc } from "@getpaseo/plugin/client";
import { useState } from "react";
import { View } from "react-native";
import { kernelDecideRpc, kernelWithdrawRpc, type DecisionChoice, type DecisionItem, type DecisionResult, type KernelState } from "../../shared/kernel-rpc";
import { CommandBox } from "../CommandBox";
import { Button } from "../kit/controls";
import { Dialog } from "../kit/Dialog";
import { Card, Notice, Section } from "../kit/layout";
import { space } from "../kit/theme";
import { Act, Line, type OpenAgent, Reason, SessionLink, time, type Translate, useTexts } from "./parts";

const newContinuation = () => Array.from(globalThis.crypto.getRandomValues(new Uint8Array(32)), byte => byte.toString(16).padStart(2, "0")).join("");
type Shared = { workspaceId: string; /** The page has its main action already. */ quiet: boolean; onOpenAgent: OpenAgent; refresh(): void };

export function DecisionList({ decisions: { items, refusal, unsaved }, hideRefusal, ...rest }: Shared & { decisions: KernelState["decisions"]; hideRefusal: boolean }) {
  const { t } = useTexts();
  // It outlives the item, because a decision that was carried out takes its item off the list.
  const [result, setResult] = useState<"decided" | "changed">();
  const incomplete = refusal && !hideRefusal;
  if (!items.length && !unsaved && !result && !incomplete) return null;
  return <Section title={t("kernelPanel.decide.title")}><View style={{ gap: space.md }}>
    {items.length > 0 && <View style={{ paddingHorizontal: space.xs }}><Line small tone="muted">{t("kernelPanel.decide.one")}</Line></View>}
    {(incomplete || unsaved || result) && <Card>
      {result && <Notice inCard tone={result === "decided" ? "info" : "warning"} text={t(`kernelPanel.answer.${result}`)} />}
      {incomplete && <View style={{ gap: space.xs }}><Notice inCard standing tone="warning" text={t("kernelPanel.decide.incomplete")} /><Reason code={refusal} /></View>}
      {unsaved && <Line>{t("kernelPanel.decide.unsaved", unsaved)}</Line>}
    </Card>}
    {items.map(item => <Decision key={item.id} item={item} {...rest} onResult={setResult} />)}
  </View></Section>;
}

function itemText(item: DecisionItem, t: Translate) {
  switch (item.kind) {
    case "message": return [t("kernelPanel.decide.message", { seq: item.seq, from: item.from, to: item.memberId ?? "–", summary: item.summary }), t(`kernelPanel.fact.${item.known}`)];
    case "action": return [item.memberId ? t("kernelPanel.decide.actionFor", { member: item.memberId, action: t(`kernelPanel.action.${item.action}`) })
      : t("kernelPanel.decide.action", { action: t(`kernelPanel.action.${item.action}`) })];
    case "earlier": return [t("kernelPanel.decide.earlier"), ...(item.action ? [t(`kernelPanel.action.${item.action}`)] : []), t(`kernelPanel.outcome.${item.outcome}`)];
    case "session": return [t(`kernelPanel.session.${item.cause}`, { member: item.usedBy ?? "–" })];
  }
}

function waitText({ waits, owner }: Extract<DecisionItem, { kind: "earlier" }>, t: Translate) {
  if (!waits) return;
  const text = waits === "call_running" || waits === "recovering" ? "working" : waits === "process_running" && owner?.self ? "own_process" : waits;
  return t(`kernelPanel.wait.${text}`, { path: owner?.path ?? "–", pid: owner?.pid ?? "–" });
}

function Decision({ item, workspaceId, quiet, onOpenAgent, refresh, onResult }: Shared & { item: DecisionItem; onResult(result: "decided" | "changed" | undefined): void }) {
  const { t } = useTexts();
  const decide = useRpc(kernelDecideRpc), withdraw = useRpc(kernelWithdrawRpc);
  const [asking, setAsking] = useState(false);
  const [busy, setBusy] = useState(false);
  // The same continuation repeats the same request, so a click after a lost answer never asks for something new.
  const [open, setOpen] = useState<{ choice: DecisionChoice; state: string; continuation: string }>();
  const [answer, setAnswer] = useState<DecisionResult | "error">();
  const [kept, setKept] = useState(false);
  const candidates = item.kind === "session" ? item.candidates : [];
  const choose = (choice: DecisionChoice) => {
    const request = open?.choice === choice && open.state === item.state ? open : { choice, state: item.state, continuation: newContinuation() };
    setOpen(request);
    setBusy(true);
    setAsking(false);
    setKept(false);
    onResult(undefined);
    void decide({ workspaceId, id: item.id, ...request }).then(result => {
      setAnswer(result);
      if (result.state === "decided" || result.state === "changed") onResult(result.state);
      // Only an open approval and an unknown result go on with the same request.
      if (result.state !== "approval" && result.state !== "unanswered") setOpen(undefined);
    }, () => setAnswer("error")).finally(() => { setBusy(false); refresh(); });
  };
  /** The card closes in every case, so a later choice always asks for a new approval. Without a clear answer, the old command may still run. */
  const giveUp = (request: NonNullable<typeof open>) => {
    setBusy(true);
    void withdraw({ workspaceId, id: item.id, ...request }).then(result => setKept(result.state !== "withdrawn"), () => setKept(true)).finally(() => {
      setOpen(undefined);
      setAnswer(undefined);
      setBusy(false);
    });
  };
  const hint = (choice: DecisionChoice) => choice === "leave" ? item.agentId ? t("kernelPanel.choiceHint.leave", { session: item.memberId ?? item.agentId }) : t("kernelPanel.choiceHint.leaveUnknown")
    : t(`kernelPanel.choiceHint.${choice}`);
  const waiting = item.kind === "earlier" ? waitText(item, t) : undefined;
  const approval = answer !== "error" && answer?.state === "approval" && open?.state === item.state ? answer : undefined;
  const label = (choice: DecisionChoice) => t(`kernelPanel.choice.${choice}`);
  const links = [...item.agentId ? [{ id: item.agentId, member: item.memberId }] : [], ...candidates.filter(id => id !== item.agentId).map(id => ({ id, member: undefined }))];
  return <Card>
    <View style={{ gap: space.xs }}>
      {itemText(item, t).map((line, index) => <Line key={index} strong={!index} tone={index ? "muted" : undefined}>{line}</Line>)}
      {item.at !== undefined && <Line small tone="muted">{time(item.at)}</Line>}
    </View>
    {links.length > 0 && <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", columnGap: space.md }}>
      <Line small tone="muted">{t("kernelPanel.decide.sessions")}</Line>
      {links.map(({ id, member }) => <SessionLink key={id} member={member} agentId={id} onOpenAgent={onOpenAgent} />)}
    </View>}
    {waiting && <Line>{waiting}</Line>}
    {item.kind === "action" && !item.choices.length && <Line>{t(["create", "reset", "rebind", "publish", "workspace"].includes(item.action) ? "kernelPanel.decide.noChoice" : "kernelPanel.decide.notNow")}</Line>}
    {item.kind === "message" && !item.choices.length && <Line>{t("kernelPanel.decide.notNow")}</Line>}
    {item.kind === "earlier" && item.offline && <Notice inCard standing tone="warning" text={t("kernelPanel.decide.offline")} />}
    {approval && open && <View style={{ gap: space.sm }}>
      <Line>{t("kernelPanel.decide.approve", { button: t("kernelPanel.button.approved") })}</Line>
      {approval.passphrase && <Line>{t("kernelPanel.decide.passphrase")}</Line>}
      <CommandBox command={approval.command} />
      <Line small tone="muted">{t("kernelPanel.facts.until", { time: time(approval.expiresAt) })}</Line>
      <View style={{ flexDirection: "row", flexWrap: "wrap", gap: space.sm }}>
        <Button kind={quiet ? "secondary" : "primary"} label={t("kernelPanel.button.approved")} disabled={busy} onPress={() => choose(open.choice)} />
        <Button label={t("kernelPanel.button.cancel")} disabled={busy} onPress={() => giveUp(open)} />
      </View>
    </View>}
    {kept && <Notice inCard tone="warning" text={t("kernelPanel.answer.kept")} />}
    {answer === "error" ? <Notice inCard tone="danger" text={t("kernelPanel.answer.error")} />
      : answer?.state === "unanswered" || answer?.state === "approval_ended" ? <Notice inCard tone="warning" text={t(`kernelPanel.answer.${answer.state}`)} />
        : answer?.state === "refused" && <>
          <Notice inCard tone="warning" text={t("kernelPanel.answer.refused")} />
          <Reason code={answer.reason} />
          {answer.command && <CommandBox command={answer.command} />}
        </>}
    {!approval && item.choices.length > 0 && <View style={{ gap: space.md, paddingTop: space.xs }}>
      {item.choices.map(choice => <Act key={choice} label={label(choice)} hint={hint(choice)} disabled={busy} onPress={() => choice === "send_again" ? setAsking(true) : choose(choice)} />)}
    </View>}
    <Dialog open={asking && !approval && item.choices.includes("send_again")} title={t("kernelPanel.decide.askTwice")} cancel={t("kernelPanel.button.cancel")} cancelDisabled={busy} onClose={() => setAsking(false)}
      action={{ label: label("send_again"), disabled: busy, onPress: () => choose("send_again") }}>
      {item.kind === "message" && <View style={{ gap: space.xs }}>{itemText(item, t).map((line, index) => <Line key={index} tone={index ? undefined : "muted"}>{line}</Line>)}</View>}
    </Dialog>
  </Card>;
}
