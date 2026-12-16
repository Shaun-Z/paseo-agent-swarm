import { useRpc, type PluginWorkspacePanelProps } from "@getpaseo/plugin/client";
import type { RpcOutput } from "@getpaseo/plugin";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { type ReactNode, useEffect, useState } from "react";
import { View } from "react-native";
import { behaviourDifferences, kernelCheckRpc, kernelHeldRpc, kernelRunRpc, kernelStartRpc, kernelStateRpc, type KernelState, type SwitchCheck } from "../shared/kernel-rpc";
import { CommandBox } from "./CommandBox";
import { InfoTipHost } from "./InfoTipHost";
import { DecisionList } from "./kernel/Decisions";
import { LastRunCard } from "./kernel/LastRun";
import { Act, Line, type OpenAgent, Reason, time, useTexts } from "./kernel/parts";
import { KernelPaths } from "./kernel/Paths";
import { AskHandBack, AskSwitch } from "./kernel/Questions";
import { ReloadList } from "./kernel/Reloads";
import { Stages } from "./kernel/Stages";
import { currentStep, placeOf, type WayStep, WaySteps } from "./kernel/Way";
import { panelView, readableSize, type PanelButton, type StateText } from "./kernel-texts";
import { Badge, Button, MenuIconButton } from "./kit/controls";
import { Card, Notice, Page, Section } from "./kit/layout";
import { CardText, FactRow } from "./kit/rows";
import { KitProvider, space } from "./kit/theme";

type Commands = Extract<RpcOutput<typeof kernelRunRpc>, { state: "commands" }>;
type Stranded = KernelState["stranded"][number];

export function KernelPanel(props: PluginWorkspacePanelProps & { openShadow?(): void }) {
  // Another Workspace starts again with nothing open and nothing asked.
  return <KitProvider colors={props.theme.colors} compact={props.layout.compact}><InfoTipHost><KernelWorkspacePanel key={props.workspaceId} {...props} /></InfoTipHost></KitProvider>;
}

function KernelWorkspacePanel({ workspaceId, navigation, openShadow }: PluginWorkspacePanelProps & { openShadow?(): void }) {
  const { t } = useTexts();
  const [stranded, setStranded] = useState<Stranded>();
  const target = stranded?.workspaceId ?? workspaceId;
  const read = useRpc(kernelStateRpc);
  const state = useQuery({ queryKey: ["kernel-state", target], queryFn: () => read({ workspaceId: target }), retry: false, refetchInterval: 5_000 });
  const data = state.data;
  const above = <>
    {state.isError && <Notice tone="danger" text={t("kernelPanel.readError")} />}
    {stranded && <Notice standing tone="warning" text={t("kernelPanel.hint.strandedShown", { team: stranded.teamId, workspace: stranded.workspace })}
      action={<Button label={t("kernelPanel.button.back")} onPress={() => setStranded(undefined)} />} />}
  </>;
  const below = !stranded && !!data?.stranded.length && <Section title={t("kernelPanel.strandedTitle")}><Card>
    <Line>{t("kernelPanel.hint.stranded")}</Line>
    {data.stranded.map(item => <Act key={item.workspaceId} label={t("kernelPanel.button.openWorkspace", { team: item.teamId, workspace: item.workspace })} onPress={() => setStranded(item)} />)}
  </Card></Section>;
  return data ? <SwarmKernel key={target} state={data} workspaceId={target} openShadow={stranded ? undefined : openShadow} gone={!!stranded} above={above} below={below}
    onOpenAgent={navigation ? agentId => navigation.openAgent({ agentId }) : undefined} refresh={() => void state.refetch()} />
    : <Page title={t("kernelPanel.title")}>{above}{!state.isError && <Line tone="muted">{t("kernelPanel.loading")}</Line>}</Page>;
}

const charges = { paseo: "neutral", kernel: "good", closed: "warning", unsure: "warning" } as const;
/** What stands in the menu, because nothing is wrong or because it solves none of the reasons. */
const menus: { [state in StateText]?: readonly PanelButton[] } = { ready: ["check", "paths"], kernel: ["check", "paths"], notEnrolled: ["check", "paths"], refused: ["shadow", "paths"], checkFailed: ["shadow", "paths"] };
const menuIcons: { [button in PanelButton]?: string } = { check: "RotateCw", paths: "Pencil", shadow: "Activity" };

function SwarmKernel({ state, workspaceId, openShadow, gone, above, below, onOpenAgent, refresh }: {
  state: KernelState; workspaceId: string; gone: boolean; openShadow?(): void; above: ReactNode; below: ReactNode; onOpenAgent: OpenAgent; refresh(): void;
}) {
  const { t } = useTexts();
  const readCheck = useRpc(kernelCheckRpc), start = useRpc(kernelStartRpc), act = useRpc(kernelRunRpc);
  const { charge, run, blocked, kernel, missing, supported, enrolled, decisions, last, failed } = state;
  const asksCheck = charge === "paseo" && enrolled && supported && !missing.length && !blocked && !run;
  const check = useQuery({ queryKey: ["kernel-check", workspaceId], queryFn: () => readCheck({ workspaceId }), enabled: asksCheck, retry: false });
  const found = asksCheck && !check.isFetching && !check.isError ? check.data : undefined;
  const [asking, setAsking] = useState<"switch" | "handBack">();
  /** The check that the open question is about. Only its digest is ever sent. */
  const [asked, setAsked] = useState<SwitchCheck>();
  const [endBackgroundWork, setEndBackgroundWork] = useState(false);
  /** The check whose messages the user gives up. Another check asks again. */
  const [givenUp, setGivenUp] = useState<string>();
  const [editing, setEditing] = useState(false);
  const [commands, setCommands] = useState<Commands>();
  const [busy, setBusy] = useState(false);
  const [answer, setAnswer] = useState<{ refused: string } | "changed" | "error">();
  const view = panelView(state, found, asksCheck && check.isError && !check.isFetching);
  const readHeld = useRpc(kernelHeldRpc);
  const cache = useQueryClient();
  const held = useQuery({ queryKey: ["kernel-held", workspaceId], queryFn: () => readHeld({ workspaceId }), enabled: asking === "handBack", retry: false, gcTime: 0 });
  // After a failed read, the query can still have the list of an earlier one.
  const seen = held.isSuccess && held.data.state === "read" ? held.data.messages : undefined;
  // The question ends with its check: another one, a failed one, or none because a run has begun. While it is only read again, nobody can agree.
  const over = asking === "switch" && !busy && (!asksCheck || (!check.isFetching && found?.digest !== asked?.digest));
  useEffect(() => {
    if (!over) return;
    setAsking(undefined);
    if (found) setAnswer("changed");
  }, [over, !!found]);

  const ask = (work: () => Promise<RpcOutput<typeof kernelStartRpc> | RpcOutput<typeof kernelRunRpc>>) => {
    setBusy(true);
    setAnswer(undefined);
    void work().then(result => {
      if (result.state === "refused") setAnswer({ refused: result.reason });
      if (result.state === "changed") setAnswer("changed");
      setCommands(result.state === "commands" ? result : undefined);
      if (result.state === "refused" || result.state === "changed") void check.refetch();
    }, () => setAnswer("error")).finally(() => {
      setBusy(false);
      setAsking(undefined);
      refresh();
    });
  };
  const press: Record<PanelButton, () => void> = {
    switch: () => { if (!found) return; setAnswer(undefined); setAsked(found); setAsking("switch"); },
    handBack: () => {
      // Each question starts without a list. A read that waits for the network would leave the earlier one in place.
      cache.removeQueries({ queryKey: ["kernel-held", workspaceId] });
      setAsking("handBack");
    },
    check: () => { setAnswer(undefined); refresh(); if (asksCheck) void check.refetch(); },
    cancel: () => ask(() => act({ workspaceId, action: "cancel" })),
    continue: () => ask(() => act({ workspaceId, action: "continue" })),
    finish: () => ask(() => act({ workspaceId, action: "continue" })),
    finishSwitch: () => ask(() => act({ workspaceId, action: "continue" })),
    commands: () => ask(() => act({ workspaceId, action: "commands" })),
    shadow: () => openShadow?.(),
    paths: () => setEditing(true),
  };
  const hint = (button: PanelButton) => t(`kernelPanel.hint.${button === "cancel" && run?.to === "native" ? "cancelHandback" : button === "finishSwitch" ? "continue" : button}`);
  // A dialog can have its own “Cancel”.
  const label = (button: PanelButton) => t(`kernelPanel.button.${button === "paths" && missing.length === 5 ? "enterPaths" : button !== "cancel" ? button : run?.to === "native" ? "cancelHandback" : "cancelSwitch"}`);
  const offered = ([...view.primary ? [view.primary] : [], ...view.secondary])
    // A Swarm without its Workspace can only go back.
    .filter(button => openShadow || (button !== "shadow" && (button !== "switch" || !gone)));
  const off = (button: PanelButton) => busy || (button === "check" && check.isFetching);
  const action = (button: PanelButton) => <Act key={button} label={label(button)} hint={hint(button)} disabled={off(button)} onPress={press[button]}
    // Nothing has to be done while the kernel serves, so going back is not the page's main action.
    kind={button === view.primary && view.state !== "kernel" ? "primary" : "secondary"} />;
  // While Paseo serves, the steps have the actions. Each one is offered once: in the step that it belongs to, in the menu, or beside the sentence.
  const steps = charge === "paseo" && !run && !blocked && supported && !gone, now = steps ? currentStep(view.state, found) : undefined;
  const reasonsIn = (step: WayStep) => !!steps && !!found?.reasons.some(({ reason }) => placeOf(reason) === step);
  const inMenu = offered.filter(button => menus[view.state]?.includes(button) && !reasonsIn(button === "shadow" ? "compare" : "host"));
  const rest = offered.filter(button => !inMenu.includes(button));
  const inStep: Record<WayStep, PanelButton[]> = { host: [], compare: [], switch: [] };
  if (steps) {
    if (rest.includes("paths") && (now === "host" || reasonsIn("host"))) inStep.host.push("paths");
    if (rest.includes("shadow") && (now === "compare" || reasonsIn("compare"))) inStep.compare.push("shadow");
    if (now === "switch" && rest.includes("switch")) inStep.switch.push("switch");
  }
  const beside = rest.filter(button => !Object.values(inStep).flat().includes(button));
  const menu = [
    ...inMenu.map(button => ({ id: button, label: label(button), detail: hint(button), icon: menuIcons[button]!, onPress: press[button], ...(off(button) && { disabled: t("kernelPanel.loading") }) })),
    ...(openShadow && !offered.includes("shadow") ? [{ id: "shadow", label: t("kernelPanel.button.shadow"), detail: t("kernelPanel.hint.shadow"), icon: "Activity", onPress: press.shadow }] : []),
  ];
  // A refusal that the state sentence already names needs no second text.
  const trouble = !run?.running && failed && failed !== "kernel_required" && failed !== "begin_unresolved" ? failed : undefined;
  const refusal = charge === "kernel" && view.state === "unreachable" ? decisions.refusal : undefined;
  const sentence = t(`kernelPanel.state.${view.state}`, { time: run?.until === undefined ? "" : time(run.until) });
  const who = blocked ? "unsure" : charge, mainElsewhere = !!view.primary && view.state !== "kernel" && rest.includes(view.primary);
  const details = kernel || state.ledgerBytes !== undefined;

  return <Page title={t("kernelPanel.title")} action={menu.length > 0 && <MenuIconButton label={t("kernelPanel.menu")} entries={menu} />}>
    {above}
    <Card>
      <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: space.sm }}>
        {who !== "closed" && <Line small tone="muted">{t("kernelPanel.charge.label")}</Line>}<Badge label={t(`kernelPanel.charge.${who}`)} tone={view.attention ? "warning" : charges[who]} />
      </View>
      {view.attention ? <Notice inCard tone="warning" text={sentence} /> : <Line>{sentence}</Line>}
      {run?.running && run.since !== undefined && <Line small tone="muted">{t("kernelPanel.facts.since", { time: time(run.since) })}</Line>}
      {run?.running && <Stages run={run} charge={charge} />}
      {run?.running && run.step === "approving" && run.command && <View style={{ gap: space.sm }}>
        <Line>{t("kernelPanel.hint.approve")}</Line>
        <CommandBox command={run.command} />
        {run.until !== undefined && <Line small tone="muted">{t("kernelPanel.facts.until", { time: time(run.until) })}</Line>}
      </View>}
      {run?.running && run.step === "reading" && run.command && <Line small tone="muted">{t("kernelPanel.facts.command", { command: run.command })}</Line>}
      {blocked && <Reason code={blocked} />}
      {!supported && <Reason code="unsupported_platform" />}
      {refusal && <Reason code={refusal} />}
      {trouble && <Reason code={trouble} fields={state.failedFields} />}
      {!steps && view.state === "missing" && missing.map(name => <Line key={name}>{`• ${t(`kernelPanel.setting.${name}`)}`}</Line>)}
      {!steps && found?.reasons.map(reason => <Reason key={`${reason.reason}:${reason.role ?? ""}`} code={reason.reason} reason={reason} />)}
      {answer === "changed" ? <Notice inCard tone="warning" text={t("kernelPanel.ask.changed")} /> : answer === "error" ? <Notice inCard tone="danger" text={t("kernelPanel.answer.error")} />
        : answer && <Reason code={answer.refused} />}
      {beside.length > 0 && <View style={{ gap: space.md, paddingTop: space.xs }}>{beside.map(action)}</View>}
    </Card>
    {commands && <Section title={t("kernelPanel.offline.title")}><Card rows>
      {(["status", "prepare", "downgrade"] as const).map(step => <CardText key={step}>
        <Line>{t(`kernelPanel.offline.${step}`)}</Line>
        <CommandBox command={commands[step]} />
      </CardText>)}
      <CardText>
        <Line>{t("kernelPanel.offline.finish")}</Line>
        <Act label={t("kernelPanel.button.prepareAgain")} hint={t("kernelPanel.offline.again")} disabled={busy} onPress={() => ask(() => act({ workspaceId, action: "prepare_again" }))} />
      </CardText>
    </Card></Section>}
    <DecisionList key="decisions" decisions={decisions} workspaceId={workspaceId} quiet={mainElsewhere} onOpenAgent={onOpenAgent} refresh={refresh} hideRefusal={view.state === "silent" || !!refusal} />
    {steps && <WaySteps state={state} check={found} view={view.state} actions={{ host: buttons(inStep.host.map(action)), compare: buttons(inStep.compare.map(action)), switch: buttons(inStep.switch.map(action)) }} />}
    {state.reloads.length > 0 && <ReloadList reloads={state.reloads} workspaceId={workspaceId} onOpenAgent={onOpenAgent} refresh={refresh} />}
    {last && !run?.running && <LastRunCard last={last} onOpenAgent={onOpenAgent} />}
    {details && <Section title={t("kernelPanel.details")}><Card rows>
      {kernel?.confirmedAt !== undefined && <FactRow label={t("kernelPanel.facts.confirmed")} value={time(kernel.confirmedAt)} />}
      {kernel?.waiting !== undefined && <FactRow label={t("kernelPanel.facts.waiting")} value={String(kernel.waiting)} />}
      {kernel?.uncertain !== undefined && <FactRow label={t("kernelPanel.facts.uncertain")} value={String(kernel.uncertain)} />}
      {kernel?.delivery && <FactRow label={t("kernelPanel.facts.delivery")} value={t(`kernelPanel.delivery.${kernel.delivery.state}`)} detail={t("kernelPanel.facts.since", { time: time(kernel.delivery.since) })} />}
      {kernel?.delivery?.reason && <CardText><Reason code={kernel.delivery.reason} /></CardText>}
      {state.ledgerBytes !== undefined && <FactRow label={t("kernelPanel.facts.ledger")} value={readableSize(state.ledgerBytes)} detail={t("kernelPanel.facts.ledgerKept")} />}
    </Card></Section>}
    {below}
    {asked && <AskSwitch found={asked} open={asking === "switch"} stale={check.isFetching} busy={busy} endBackgroundWork={endBackgroundWork} onEndBackgroundWork={setEndBackgroundWork}
      giveUp={givenUp === asked.digest} onGiveUp={value => setGivenUp(value ? asked.digest : undefined)} onClose={() => setAsking(undefined)}
      onConfirm={() => ask(() => start({ to: "kernel", workspaceId, digest: asked.digest, confirmed: [...behaviourDifferences], endBackgroundWork, ...(givenUp === asked.digest && { giveUp: true }) }))} />}
    <AskHandBack open={asking === "handBack"} busy={busy} loading={held.isFetching} seen={seen} onClose={() => setAsking(undefined)}
      onConfirm={() => ask(() => start({ to: "native", workspaceId, ...(seen && { seen: seen.map(({ seq }) => seq) }) }))} />
    {editing && <KernelPaths onClose={() => setEditing(false)} onSaved={() => { setEditing(false); press.check(); }} />}
  </Page>;
}
const buttons = (items: ReactNode[]) => items.length > 0 && <View style={{ gap: space.md }}>{items}</View>;
