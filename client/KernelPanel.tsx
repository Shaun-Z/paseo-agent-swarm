import { useState, type ReactNode } from "react";
import { Pressable, Switch, Text, View } from "react-native";
import { useRpc, useSettings, useTranslation, type PluginWorkspacePanelProps } from "@getpaseo/plugin/client";
import { ScrollView, TextInput } from "@getpaseo/plugin/client/ui";
import type { RpcOutput } from "@getpaseo/plugin";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { behaviourDifferences, kernelCheckRpc, kernelDecideRpc, kernelHeldRpc, kernelReloadRpc, kernelRunRpc, kernelSettingsRpc, kernelStartRpc, kernelStateRpc, kernelWithdrawRpc, primarySettingNames, primarySettings,
  sessionGroups, type DecisionChoice, type DecisionItem, type DecisionResult, type KernelState, type PrimarySettings, type SettingProblem, type SwitchCheck, type SwitchReason, type WaitingReload } from "../shared/kernel-rpc";
import { en } from "../shared/messages";
import { CommandBox } from "./CommandBox";
import { messages } from "./i18n";
import { panelView, readableSize, reasonText, reasonValues, resultText, type PanelButton } from "./kernel-texts";
import { Button, styles, type Styles } from "./ui";

const reasons = en.kernelPanel.reason;
/** A long list says how many more there are. */
const shownMessages = 50;
const time = (at: number) => new Date(at).toLocaleString();
const numbers = (seqs: readonly number[]) => seqs.map(seq => `#${seq}`).join(", ");

type Ready = Extract<SwitchCheck, { available: true }>;
type SettingName = (typeof primarySettingNames)[number];
type Commands = Extract<RpcOutput<typeof kernelRunRpc>, { state: "commands" }>;
const useTexts = () => useTranslation(messages);
type Translate = ReturnType<typeof useTexts>["t"];
type OpenAgent = ((agentId: string) => void) | undefined;

const newContinuation = () => Array.from(globalThis.crypto.getRandomValues(new Uint8Array(32)), byte => byte.toString(16).padStart(2, "0")).join("");

export function KernelPanel(props: PluginWorkspacePanelProps & { openShadow?(): void }) {
  // Another Workspace starts again with nothing open and nothing asked.
  return <KernelWorkspacePanel key={props.workspaceId} {...props} />;
}

function KernelWorkspacePanel({ workspaceId, theme, navigation, openShadow }: PluginWorkspacePanelProps & { openShadow?(): void }) {
  const { t } = useTexts();
  const s = styles(theme.colors, true);
  const [stranded, setStranded] = useState<KernelState["stranded"][number]>();
  const target = stranded?.workspaceId ?? workspaceId;
  const read = useRpc(kernelStateRpc);
  const state = useQuery({ queryKey: ["kernel-state", target], queryFn: () => read({ workspaceId: target }), retry: false,
    // Without activation there is nothing to wait for.
    refetchInterval: query => query.state.data?.available === false ? false : 5_000 });
  const data = state.data;

  if (data && !data.available) return <View style={s.body}><Text style={s.text}>{t("kernelPanel.state.unavailable")}</Text></View>;
  return <ScrollView style={s.screen} contentContainerStyle={s.body}>
    {state.isError && <Text accessibilityRole="alert" style={s.danger}>{t("kernelPanel.readError")}</Text>}
    {!data ? !state.isError && <Text style={s.muted}>{t("kernelPanel.loading")}</Text>
      : <SwarmKernel key={target} state={data} workspaceId={target} s={s} colors={theme.colors} openShadow={stranded ? undefined : openShadow} gone={!!stranded}
        onOpenAgent={navigation ? agentId => navigation.openAgent({ agentId }) : undefined} refresh={() => void state.refetch()} />}
    {stranded ? <View style={s.card}>
      <Text style={s.text}>{t("kernelPanel.hint.strandedShown", { team: stranded.teamId, workspace: stranded.workspace })}</Text>
      <Button s={s} secondary label={t("kernelPanel.button.back")} onPress={() => setStranded(undefined)} />
    </View> : !!data?.stranded.length && <View style={s.card}>
      <Text style={s.text}>{t("kernelPanel.hint.stranded")}</Text>
      {data.stranded.map(item => <Button key={item.workspaceId} s={s} secondary label={t("kernelPanel.button.openWorkspace", { team: item.teamId, workspace: item.workspace })}
        onPress={() => setStranded(item)} />)}
    </View>}
  </ScrollView>;
}

function Reason({ code, reason, fields, s, result }: { code: string; reason?: SwitchReason; fields?: readonly string[]; s: Styles; result?: "kernel" | "native" }) {
  const { t } = useTexts();
  const text = result ? resultText(code, result, reasons) : reasonText(code, reasons, !!reason || !!fields?.length);
  const limits = reason?.limits?.map(({ setting, value, limit }) => {
    const name = setting === "generated" || setting === "depth" || setting === "others" ? t(`kernelPanel.limit.${setting}`) : t("kernelPanel.limit.spawn", { name: setting });
    return `${name}: ${value} > ${limit}`;
  }).join(", ") ?? "";
  const role = reason?.role ? t(`kernelPanel.role.${reason.role}`) : `${t("kernelPanel.role.operator")} / ${t("kernelPanel.role.driver")}`;
  return <View>
    <Text style={s.text}>{t(`kernelPanel.reason.${text}`, { ...reasonValues(reason ?? {}), fields: fields?.join(", ") ?? "", limits, role })}</Text>
    <Text selectable style={s.muted}>{t("kernelPanel.code", { code })}</Text>
  </View>;
}

function Ask({ title, children, confirm, onConfirm, onCancel, busy, blocked, s }: {
  title: string; children?: ReactNode; confirm: string; onConfirm(): void; onCancel(): void; busy: boolean; /** The question is not complete yet. */ blocked?: boolean; s: Styles;
}) {
  const { t } = useTexts();
  return <View style={s.card}>
    <Text accessibilityRole="header" style={s.title}>{title}</Text>
    {children}
    <View style={s.row}>
      <Button s={s} label={confirm} disabled={busy || blocked} onPress={onConfirm} />
      <Button s={s} secondary label={t("kernelPanel.button.cancel")} disabled={busy} onPress={onCancel} />
    </View>
  </View>;
}

function SwarmKernel({ state, workspaceId, s, colors, openShadow, gone, onOpenAgent, refresh }: {
  state: KernelState; workspaceId: string; gone: boolean; s: Styles; colors: PluginWorkspacePanelProps["theme"]["colors"]; openShadow?(): void; onOpenAgent: OpenAgent; refresh(): void;
}) {
  const { t } = useTexts();
  const readCheck = useRpc(kernelCheckRpc), start = useRpc(kernelStartRpc), act = useRpc(kernelRunRpc);
  const { charge, run, blocked, kernel, missing, supported, enrolled, decisions, last, failed } = state;
  const asksCheck = charge === "paseo" && enrolled && supported && !missing.length && !blocked && !run;
  const check = useQuery({ queryKey: ["kernel-check", workspaceId], queryFn: () => readCheck({ workspaceId }), enabled: asksCheck, retry: false });
  const found = asksCheck && !check.isFetching && check.data?.available ? check.data : undefined;
  const [asking, setAsking] = useState<"switch" | "handBack">();
  const [endBackgroundWork, setEndBackgroundWork] = useState(false);
  /** The check whose messages the user gives up. Another check asks again. */
  const [givenUp, setGivenUp] = useState<string>();
  const [editing, setEditing] = useState(false);
  const [commands, setCommands] = useState<Commands>();
  const [busy, setBusy] = useState(false);
  const [answer, setAnswer] = useState<{ refused: string } | "changed" | "error">();
  const view = panelView(state, found);
  const readHeld = useRpc(kernelHeldRpc);
  const cache = useQueryClient();
  const held = useQuery({ queryKey: ["kernel-held", workspaceId], queryFn: () => readHeld({ workspaceId }), enabled: asking === "handBack", retry: false, gcTime: 0 });
  // After a failed read, the query can still have the list of an earlier one.
  const seen = held.isSuccess && held.data.state === "read" ? held.data.messages : undefined;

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
    switch: () => setAsking("switch"),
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
    paths: () => setEditing(!editing),
  };
  const hint = (button: PanelButton) => t(`kernelPanel.hint.${button === "cancel" && run?.to === "native" ? "cancelHandback" : button === "finishSwitch" ? "continue" : button}`);
  // A dialog below can have its own “Cancel”.
  const label = (button: PanelButton) => t(`kernelPanel.button.${button !== "cancel" ? button : run?.to === "native" ? "cancelHandback" : "cancelSwitch"}`);
  const offered = ([...view.primary ? [view.primary] : [], ...view.secondary])
    // A Swarm without its Workspace can only go back.
    .filter(button => openShadow || (button !== "shadow" && (button !== "switch" || !gone)));
  // A refusal that the state sentence already names needs no second text.
  const trouble = !run?.running && failed && failed !== "kernel_required" && failed !== "begin_unresolved" ? failed : undefined;
  const refusal = charge === "kernel" && view.state === "unreachable" ? decisions.refusal : undefined;

  return <>
    <View style={s.card}>
      <Text accessibilityRole="header" style={s.title}>{t("kernelPanel.title")}</Text>
      <Text accessibilityRole={view.attention ? "alert" : undefined} style={view.attention ? { color: colors.statusWarning } : s.text}>
        {t(`kernelPanel.state.${view.state}`, { missing: missing.map(name => t(`kernelPanel.setting.${name}`)).join(", "), time: run?.until === undefined ? "" : time(run.until) })}</Text>
      {run?.running && run.since !== undefined && <Text style={s.muted}>{t("kernelPanel.facts.since", { time: time(run.since) })}</Text>}
      {run?.running && run.step === "approving" && run.command && <>
        <Text style={s.text}>{t("kernelPanel.hint.approve")}</Text>
        <CommandBox command={run.command} s={s} />
        {run.until !== undefined && <Text style={s.muted}>{t("kernelPanel.facts.until", { time: time(run.until) })}</Text>}
      </>}
      {run?.running && run.step === "reading" && run.command && <Text style={s.muted}>{t("kernelPanel.facts.command", { command: run.command })}</Text>}
      {blocked && <Reason code={blocked} s={s} />}
      {!supported && <Reason code="unsupported_platform" s={s} />}
      {refusal && <Reason code={refusal} s={s} />}
      {trouble && <Reason code={trouble} fields={state.failedFields} s={s} />}
      {asksCheck && check.isError && <Text accessibilityRole="alert" style={s.danger}>{t("kernelPanel.readError")}</Text>}
      {found?.reasons.map(reason => <Reason key={`${reason.reason}:${reason.role ?? ""}`} code={reason.reason} reason={reason} s={s} />)}
      {answer === "changed" ? <Text accessibilityRole="alert" style={{ color: colors.statusWarning }}>{t("kernelPanel.ask.changed")}</Text>
        : answer === "error" ? <Text accessibilityRole="alert" style={s.danger}>{t("kernelPanel.answer.error")}</Text>
          : answer && <Reason code={answer.refused} s={s} />}
      {!asking && offered.map((button, index) => <View key={button} style={{ gap: 2, alignItems: "flex-start" }}>
        <Button s={s} label={label(button)} disabled={busy || (button === "check" && check.isFetching)} onPress={press[button]}
          secondary={index > 0 || !view.primary} />
        <Text style={s.muted}>{hint(button)}</Text>
      </View>)}
      {state.ledgerBytes !== undefined && <Text style={s.muted}>{t("kernelPanel.facts.ledger", { size: readableSize(state.ledgerBytes) })}</Text>}
    </View>
    {asking === "switch" && found && <AskSwitch found={found} s={s} busy={busy} endBackgroundWork={endBackgroundWork} onEndBackgroundWork={setEndBackgroundWork}
      giveUp={givenUp === found.digest} onGiveUp={value => setGivenUp(value ? found.digest : undefined)}
      onCancel={() => setAsking(undefined)} onConfirm={() => ask(() => start({ to: "kernel", workspaceId, digest: found.digest, confirmed: [...behaviourDifferences], endBackgroundWork,
        ...(givenUp === found.digest && { giveUp: true }) }))} />}
    {asking === "handBack" && <Ask title={t("kernelPanel.ask.handBack")} confirm={t("kernelPanel.button.handBack")} busy={busy} blocked={held.isFetching} s={s}
      onCancel={() => setAsking(undefined)} onConfirm={() => ask(() => start({ to: "native", workspaceId, ...(seen && { seen: seen.map(({ seq }) => seq) }) }))}>
      <Text style={s.text}>{t("kernelPanel.ask.handBackText")}</Text>
      {held.isFetching ? <Text style={s.muted}>{t("kernelPanel.loading")}</Text> : !seen ? <Text style={s.text}>{t("kernelPanel.ask.heldUnknown")}</Text>
        : seen.length > 0 && <>
          <Text style={s.text}>{t("kernelPanel.ask.held", { count: seen.length })}</Text>
          <MessageLines items={seen} s={s} />
        </>}
    </Ask>}
    {commands && <View style={s.card}>
      <Text accessibilityRole="header" style={s.title}>{t("kernelPanel.offline.title")}</Text>
      {(["status", "prepare", "downgrade"] as const).map(step => <View key={step} style={{ gap: 4 }}>
        <Text style={s.text}>{t(`kernelPanel.offline.${step}`)}</Text>
        <CommandBox command={commands[step]} s={s} />
      </View>)}
      <Text style={s.text}>{t("kernelPanel.offline.finish")}</Text>
      <Text style={s.muted}>{t("kernelPanel.offline.again")}</Text>
      <Button s={s} secondary label={t("kernelPanel.button.prepareAgain")} disabled={busy} onPress={() => ask(() => act({ workspaceId, action: "prepare_again" }))} />
    </View>}
    {editing && <KernelPaths s={s} colors={colors} onSaved={() => { setEditing(false); press.check(); }} />}
    {kernel && <View style={s.card}>
      <Text accessibilityRole="header" style={s.title}>{t("kernelPanel.details")}</Text>
      {kernel.confirmedAt !== undefined && <Text style={s.muted}>{t("kernelPanel.facts.confirmed", { time: time(kernel.confirmedAt) })}</Text>}
      {kernel.waiting !== undefined && <Text style={s.muted}>{t("kernelPanel.facts.waiting", { count: kernel.waiting })}</Text>}
      {kernel.uncertain !== undefined && <Text style={s.muted}>{t("kernelPanel.facts.uncertain", { count: kernel.uncertain })}</Text>}
      {kernel.delivery && <>
        <Text style={s.muted}>{t("kernelPanel.facts.delivery", { state: t(`kernelPanel.delivery.${kernel.delivery.state}`) })}</Text>
        <Text style={s.muted}>{t("kernelPanel.facts.since", { time: time(kernel.delivery.since) })}</Text>
        {kernel.delivery.reason && <Reason code={kernel.delivery.reason} s={s} />}
      </>}
    </View>}
    <DecisionList decisions={decisions} workspaceId={workspaceId} s={s} colors={colors} onOpenAgent={onOpenAgent} refresh={refresh} hideRefusal={view.state === "silent" || !!refusal} />
    {state.reloads.length > 0 && <ReloadList reloads={state.reloads} workspaceId={workspaceId} s={s} onOpenAgent={onOpenAgent} refresh={refresh} />}
    {last && !run?.running && <LastRunCard last={last} s={s} onOpenAgent={onOpenAgent} />}
  </>;
}

function AskSwitch({ found, endBackgroundWork, onEndBackgroundWork, giveUp, onGiveUp, s, ...ask }: {
  found: Ready; endBackgroundWork: boolean; onEndBackgroundWork(value: boolean): void; giveUp: boolean; onGiveUp(value: boolean): void; s: Styles; busy: boolean; onConfirm(): void; onCancel(): void;
}) {
  const { t } = useTexts();
  const unknown = found.sessions.filter(session => session.backgroundWork === undefined);
  const working = found.sessions.filter(session => session.backgroundWork);
  const out = found.waiting.filter(message => message.out), waiting = found.waiting.filter(message => !message.out);
  return <Ask {...ask} s={s} blocked={out.length > 0 && !giveUp} title={t("kernelPanel.ask.switch")} confirm={t("kernelPanel.button.switch")}>
    <Text style={s.text}>{t("kernelPanel.ask.switchText")}</Text>
    <Text style={s.text}>{t("kernelPanel.ask.differences")}</Text>
    {behaviourDifferences.map(item => <Text key={item} style={s.muted}>• {t(`kernelPanel.difference.${item}`)}</Text>)}
    <Text style={s.text}>{t("kernelPanel.ask.stage")}</Text>
    <Text style={s.text}>{t("kernelPanel.ask.native")}</Text>
    <Text style={s.text}>{t("kernelPanel.ask.composer")}</Text>
    {waiting.length > 0 && <>
      <Text style={s.text}>{t("kernelPanel.ask.waiting", { count: waiting.length })}</Text>
      <MessageLines items={waiting} s={s} />
    </>}
    {out.length > 0 && <>
      <Text style={s.text}>{t("kernelPanel.ask.out", { count: out.length })}</Text>
      <MessageLines items={out} s={s} />
      <View style={s.row}>
        <Switch accessibilityLabel={t("kernelPanel.ask.giveUp")} value={giveUp} onValueChange={onGiveUp} />
        <Text style={s.text}>{t("kernelPanel.ask.giveUp")}</Text>
      </View>
    </>}
    {working.map(({ memberId, backgroundWork }) => <Text key={memberId} style={s.text}>{t("kernelPanel.ask.background", { member: memberId, count: backgroundWork! })}</Text>)}
    {unknown.length > 0 && <Text style={s.muted}>{t("kernelPanel.ask.backgroundUnknown", { members: unknown.map(session => session.memberId).join(", ") })}</Text>}
    <View style={s.row}>
      <Switch accessibilityLabel={t("kernelPanel.ask.endBackground")} value={endBackgroundWork} onValueChange={onEndBackgroundWork} />
      <Text style={s.text}>{t("kernelPanel.ask.endBackground")}</Text>
    </View>
    <Text style={s.muted}>{t("kernelPanel.ask.endBackgroundHint")}</Text>
  </Ask>;
}

function KernelPaths({ s, colors, onSaved }: { s: Styles; colors: PluginWorkspacePanelProps["theme"]["colors"]; onSaved(): void }) {
  const { t } = useTexts();
  const settings = useSettings(primarySettings), checkSettings = useRpc(kernelSettingsRpc);
  // What this host suggests. Nothing polls it, and the check before the save reads everything again.
  const known = useQuery({ queryKey: ["kernel-settings"], queryFn: () => checkSettings({}), retry: false, gcTime: 0, staleTime: Infinity });
  const [draft, setDraft] = useState<PrimarySettings>({});
  const [problems, setProblems] = useState<SettingProblem[]>([]);
  const [left, setLeft] = useState<{ home: string; teams: string[] }>();
  const [failed, setFailed] = useState(false);
  const [busy, setBusy] = useState(false);
  const editable = settings.status === "ready" || settings.status === "invalid";
  const saved: PrimarySettings = settings.status === "ready" ? settings.values : {};
  const home = known.data?.available ? known.data.home : undefined;
  const suggested: PrimarySettings = known.data?.available ? known.data.suggested : {};
  const shown = (name: SettingName) => name === "kernelHome" && home ? home.path : draft[name] ?? saved[name] ?? suggested[name] ?? "";
  const save = async () => {
    if (!editable) return;
    const values: PrimarySettings = Object.fromEntries(primarySettingNames.flatMap(name => shown(name).trim() ? [[name, shown(name).trim()]] : []));
    const found = await checkSettings({ values });
    if (!found.available) throw new Error();
    setProblems(found.problems);
    if (found.problems.length) return void known.refetch();
    // The second click has to be about the same folder and the same Swarms.
    if (found.left.length && (left?.home !== values.kernelHome || found.left.some(team => !left?.teams.includes(team)))) return setLeft({ home: values.kernelHome ?? "", teams: found.left });
    if (!await settings.save(values, settings.revision)) throw new Error();
    onSaved();
  };
  const problem = (of: SettingProblem) => <Text key={`${of.setting}:${of.problem}`} accessibilityRole="alert" style={s.danger}>
    {of.problem !== "unusable" ? t(`kernelPanel.problem.${of.problem}`)
      // A checksum has its own two problems, so this one is always about a path.
      : t(`kernelPanel.unusable.${of.setting === undefined || of.setting === "binarySha256" ? "binaryPath" : of.setting}`)}</Text>;
  return <View style={s.card}>
    <Text style={s.muted}>{t("kernelPanel.hint.paths")}</Text>
    {known.isPending ? <Text style={s.muted}>{t("kernelPanel.loading")}</Text> : primarySettingNames.map(name => <View key={name} style={{ gap: 4 }}>
      <Text style={s.text}>{t(`kernelPanel.setting.${name}`)}</Text>
      {name === "kernelHome" && home ? <>
        <Text selectable style={s.text}>{home.path}</Text>
        <Text style={s.muted}>{t("kernelPanel.hint.homeInUse", { teams: home.teams.join(", ") })}</Text>
      </> : <TextInput accessibilityLabel={t(`kernelPanel.setting.${name}`)} value={shown(name)} autoCapitalize="none" autoCorrect={false}
        onChangeText={text => { setDraft({ ...draft, [name]: text }); if (name === "kernelHome") setLeft(undefined); setProblems(problems.filter(item => item.setting !== name)); }}
        style={s.input} placeholderTextColor={colors.foregroundMuted} />}
      {!home || name !== "kernelHome" ? draft[name] === undefined && saved[name] === undefined && suggested[name] !== undefined
        && <Text style={s.muted}>{t("kernelPanel.hint.suggested")}</Text> : null}
      {problems.filter(item => item.setting === name).map(problem)}
    </View>)}
    {problems.filter(item => !item.setting).map(problem)}
    {failed && <Text accessibilityRole="alert" style={s.danger}>{t("kernelPanel.hint.saveFailed")}</Text>}
    {left && <Text accessibilityRole="alert" style={{ color: colors.statusWarning }}>{t("kernelPanel.hint.leftBehind", { teams: left.teams.join(", ") })}</Text>}
    <Button s={s} label={t(left ? "kernelPanel.button.saveAnyway" : "kernelPanel.button.save")} disabled={busy || known.isPending || settings.saving || !editable} onPress={() => {
      setFailed(false);
      setBusy(true);
      void save().catch(() => setFailed(true)).finally(() => setBusy(false));
    }} />
    <Text style={s.muted}>{t("kernelPanel.hint.save")}</Text>
  </View>;
}

function MessageLines({ items, s }: { items: readonly { seq: number; from: string; to: string; summary?: string }[]; s: Styles }) {
  const { t } = useTexts();
  return <>
    {items.slice(0, shownMessages).map(({ seq, from, to, summary }) => <Text key={seq} style={s.muted}>{t("kernelPanel.last.message", { seq, from, to, summary: summary ?? "–" })}</Text>)}
    {items.length > shownMessages && <Text style={s.muted}>{t("kernelPanel.last.more", { count: items.length - shownMessages })}</Text>}
  </>;
}

function SessionLink({ member, agentId, s, onOpenAgent }: { member?: string; agentId?: string; s: Styles; onOpenAgent: OpenAgent }) {
  const { t } = useTexts();
  const name = member ?? agentId ?? t("kernelStop.unnamed");
  return agentId && onOpenAgent ? <Pressable accessibilityRole="link" accessibilityLabel={t("kernelPanel.button.session", { member: name })} onPress={() => onOpenAgent(agentId)}>
    <Text style={[s.text, { textDecorationLine: "underline" }]}>{name}</Text>
  </Pressable> : <Text style={s.text}>{name}</Text>;
}

function LastRunCard({ last, s, onOpenAgent }: { last: NonNullable<KernelState["last"]>; s: Styles; onOpenAgent: OpenAgent }) {
  const { t } = useTexts();
  const { details } = last;
  const sentence = last.state === "cancelled" && last.to === "native" ? "cancelledHandback" : last.state;
  return <View style={s.card}>
    <Text accessibilityRole="header" style={s.title}>{t("kernelPanel.last.title")}</Text>
    <Text style={s.text}>{t(`kernelPanel.last.${sentence}`, { time: time(last.at) })}</Text>
    {last.state === "cancelled" && last.reason && <Reason code={last.reason} result={last.to} s={s} />}
    {(["not_sent", "uncertain"] as const).map(outcome => {
      const items = last.messages.filter(message => message.outcome === outcome);
      return items.length > 0 && <View key={outcome} style={{ gap: 4 }}>
        <Text style={s.text}>{t(`kernelPanel.last.${outcome}`)}</Text>
        <MessageLines items={items} s={s} />
      </View>;
    })}
    {details && sessionGroups.map(group => details.sessions[group].length > 0 && <View key={group} style={{ gap: 4 }}>
      <Text style={s.text}>{t(`kernelPanel.last.${group}`)}</Text>
      {details.sessions[group].map(({ memberId, agentId }, index) => <SessionLink key={agentId ?? index} member={memberId} agentId={agentId} s={s} onOpenAgent={onOpenAgent} />)}
    </View>)}
    {details && (["spawningStopped", "unpublishedApply", "reformatted"] as const).map(fact => details[fact] && <Text key={fact} style={s.text}>{t(`kernelPanel.last.${fact}`)}</Text>)}
    {!!details?.lost.length && <Text style={s.muted}>{t("kernelPanel.last.lost", { names: details.lost.join(", ") })}</Text>}
  </View>;
}

function DecisionList({ decisions: { items, refusal, unsaved }, hideRefusal, ...rest }: {
  decisions: KernelState["decisions"]; hideRefusal: boolean; workspaceId: string; s: Styles; colors: PluginWorkspacePanelProps["theme"]["colors"]; onOpenAgent: OpenAgent; refresh(): void;
}) {
  const { t } = useTexts();
  const { s } = rest;
  // It outlives the item, because a decision that was carried out takes its item off the list.
  const [result, setResult] = useState<"decided" | "changed">();
  const incomplete = refusal && !hideRefusal;
  if (!items.length && !unsaved && !result && !incomplete) return null;
  return <View style={s.card}>
    <Text accessibilityRole="header" style={s.title}>{t("kernelPanel.decide.title")}</Text>
    {items.length > 0 && <Text style={s.muted}>{t("kernelPanel.decide.one")}</Text>}
    {incomplete && <><Text style={s.muted}>{t("kernelPanel.decide.incomplete")}</Text><Reason code={refusal} s={s} /></>}
    {unsaved && <Text style={s.text}>{t("kernelPanel.decide.unsaved", unsaved)}</Text>}
    {result && <Text accessibilityRole="alert" style={s.text}>{t(`kernelPanel.answer.${result}`)}</Text>}
    {items.map(item => <Decision key={item.id} item={item} {...rest} onResult={setResult} />)}
  </View>;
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

function Decision({ item, workspaceId, s, colors, onOpenAgent, refresh, onResult }: {
  item: DecisionItem; workspaceId: string; s: Styles; colors: PluginWorkspacePanelProps["theme"]["colors"]; onOpenAgent: OpenAgent; refresh(): void; onResult(result: "decided" | "changed" | undefined): void;
}) {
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
  return <View style={s.card}>
    {itemText(item, t).map((line, index) => <Text key={index} style={index ? s.muted : s.text}>{line}</Text>)}
    {item.at !== undefined && <Text style={s.muted}>{time(item.at)}</Text>}
    {item.agentId && <SessionLink member={item.memberId} agentId={item.agentId} s={s} onOpenAgent={onOpenAgent} />}
    {candidates.filter(id => id !== item.agentId).map(id => <SessionLink key={id} agentId={id} s={s} onOpenAgent={onOpenAgent} />)}
    {waiting && <Text style={s.text}>{waiting}</Text>}
    {item.kind === "action" && !item.choices.length && <Text style={s.text}>{t(["create", "reset", "rebind", "publish", "workspace"].includes(item.action) ? "kernelPanel.decide.noChoice" : "kernelPanel.decide.notNow")}</Text>}
    {item.kind === "message" && !item.choices.length && <Text style={s.text}>{t("kernelPanel.decide.notNow")}</Text>}
    {item.kind === "earlier" && item.offline && <Text style={{ color: colors.statusWarning }}>{t("kernelPanel.decide.offline")}</Text>}
    {approval && open && <View style={{ gap: 4 }}>
      <Text style={s.text}>{t("kernelPanel.decide.approve", { button: t("kernelPanel.button.approved") })}</Text>
      {approval.passphrase && <Text style={s.text}>{t("kernelPanel.decide.passphrase")}</Text>}
      <CommandBox command={approval.command} s={s} />
      <Text style={s.muted}>{t("kernelPanel.facts.until", { time: time(approval.expiresAt) })}</Text>
      <View style={s.row}>
        <Button s={s} label={t("kernelPanel.button.approved")} disabled={busy} onPress={() => choose(open.choice)} />
        <Button s={s} secondary label={t("kernelPanel.button.cancel")} disabled={busy} onPress={() => giveUp(open)} />
      </View>
    </View>}
    {kept && <Text accessibilityRole="alert" style={{ color: colors.statusWarning }}>{t("kernelPanel.answer.kept")}</Text>}
    {answer === "error" ? <Text accessibilityRole="alert" style={s.danger}>{t("kernelPanel.answer.error")}</Text>
      : answer?.state === "unanswered" || answer?.state === "approval_ended" ? <Text accessibilityRole="alert" style={{ color: colors.statusWarning }}>{t(`kernelPanel.answer.${answer.state}`)}</Text>
        : answer?.state === "refused" && <>
          <Text accessibilityRole="alert" style={{ color: colors.statusWarning }}>{t("kernelPanel.answer.refused")}</Text>
          <Reason code={answer.reason} s={s} />
          {answer.command && <CommandBox command={answer.command} s={s} />}
        </>}
    {asking ? <Ask title={t("kernelPanel.decide.askTwice")} confirm={label("send_again")} busy={busy} s={s} onConfirm={() => choose("send_again")} onCancel={() => setAsking(false)}>
      {item.kind === "message" && <Text style={s.text}>{t(`kernelPanel.fact.${item.known}`)}</Text>}
    </Ask> : !approval && item.choices.map(choice => <View key={choice} style={{ gap: 2, alignItems: "flex-start" }}>
      <Button s={s} secondary label={label(choice)} disabled={busy} onPress={() => choice === "send_again" ? setAsking(true) : choose(choice)} />
      <Text style={s.muted}>{hint(choice)}</Text>
    </View>)}
  </View>;
}

function ReloadList({ reloads, workspaceId, s, onOpenAgent, refresh }: { reloads: readonly WaitingReload[]; workspaceId: string; s: Styles; onOpenAgent: OpenAgent; refresh(): void }) {
  const { t } = useTexts();
  const reload = useRpc(kernelReloadRpc);
  const [asking, setAsking] = useState<WaitingReload>();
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
  const asks = (item: WaitingReload) => item.cause !== "failed";
  return <View style={s.card}>
    <Text accessibilityRole="header" style={s.title}>{t("kernelPanel.reload.title")}</Text>
    <Text style={s.text}>{t("kernelPanel.reload.text")}</Text>
    {answer && <Text accessibilityRole="alert" style={s.text}>{t(answer === "requested" ? "kernelPanel.reload.requested" : answer === "changed" ? "kernelPanel.ask.changed" : "kernelPanel.answer.error")}</Text>}
    {reloads.map(item => <View key={item.agentId} style={s.card}>
      <SessionLink member={item.memberId} agentId={item.agentId} s={s} onOpenAgent={onOpenAgent} />
      <Text style={s.muted}>{cause(item)}</Text>
      {asking?.agentId === item.agentId ? <Ask busy={busy} s={s} onCancel={() => setAsking(undefined)} onConfirm={() => request(asking)}
        title={asking.cause === "background_commands" ? t("kernelPanel.reload.askEnd", { member: asking.memberId }) : t("kernelPanel.reload.askUnclear", { member: asking.memberId, numbers: numbers(asking.others ?? []) })}
        confirm={t(asking.cause === "background_commands" ? "kernelPanel.reload.end" : "kernelPanel.reload.now")} />
        : allowed(item) && <>
          <Button s={s} secondary disabled={busy} label={t(item.cause === "background_commands" ? "kernelPanel.reload.end" : "kernelPanel.reload.now")} onPress={() => asks(item) ? setAsking(item) : request(item)} />
          <Text style={s.muted}>{t("kernelPanel.reload.nowHint")}</Text>
        </>}
    </View>)}
  </View>;
}
