import type { RpcOutput } from "@getpaseo/plugin";
import { useRpc, useSettings, useTranslation } from "@getpaseo/plugin/client";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import { Text, View } from "react-native";
import type { Member } from "../shared/research-team";
import { researchStewardApproveRpc, researchStewardDiscardRpc, researchStewardEditRpc, researchStewardReadRpc, researchStewardStartRpc,
  researchStewardStopRpc, type StewardChangeView } from "../shared/steward";
import { drafterPreferences } from "../shared/swarm-draft";
import { backupConditionText } from "./backup-text";
import { MemberStatus } from "./dashboard/MemberDetails";
import { messages } from "./i18n";
import { InfoTip } from "./InfoTip";
import { Badge, Button } from "./kit/controls";
import { Dialog } from "./kit/Dialog";
import { Diff } from "./kit/Diff";
import { Card, Notice, Section } from "./kit/layout";
import { CardText, ExpandRow, Field } from "./kit/rows";
import { space, type, useKit } from "./kit/theme";
import { MemberLaunchEditor } from "./MemberLaunchEditor";
import { invalidateTeamQueries } from "./team-cache";

type Applied = RpcOutput<typeof researchStewardApproveRpc>;
export const stewardQueryKey = (workspaceId: string) => ["research", "steward", workspaceId] as const;

/** Shared by the panel and the tab badge. */
export function useSteward(workspaceId: string | undefined, poll = false) {
  const read = useRpc(researchStewardReadRpc);
  return useQuery({ queryKey: stewardQueryKey(workspaceId ?? ""), queryFn: () => read({ workspaceId: workspaceId! }), enabled: !!workspaceId,
    retry: false, refetchInterval: poll ? 5000 : 30_000 });
}

const actions = { flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: space.sm } as const;
const Faults = ({ errors }: { errors: readonly unknown[] }) => <>{errors.filter(Boolean).map((error, index) => <Notice key={index} inCard tone="danger" text={String(error)} />)}</>;

function OutlineRow({ entry }: { entry: StewardChangeView["outline"][number] }) {
  const { t } = useTranslation(messages), { colors } = useKit();
  return <View style={{ gap: space.line, paddingVertical: space.xs }}>
    <View style={{ ...actions, rowGap: space.line }}>
      <Badge dot={false} label={t(`steward.${entry.kind}`)} tone={entry.kind === "added" ? "good" : entry.kind === "removed" ? "danger" : "neutral"} />
      <Text selectable style={{ ...type.body, flexShrink: 1, color: colors.text }}>{`${t(`steward.${entry.subject}`)} `}<Text style={{ fontWeight: type.strong.fontWeight }}>{entry.id}</Text></Text>
    </View>
    {!!entry.detail && <Text selectable style={{ ...type.small, color: colors.muted }}>{entry.detail}</Text>}
    {entry.backup && <Text selectable style={{ ...type.small, color: colors.muted }}>{backupConditionText(entry.backup, t)}</Text>}
    {entry.allowsMore && <View style={{ paddingTop: space.xs }}><Notice inCard standing tone="warning" text={t("backup.allowsMore")} /></View>}
  </View>;
}

function ChangeReview({ workspaceId, change, onApplied }: { workspaceId: string; change: StewardChangeView; onApplied(result: Applied): void }) {
  const { t } = useTranslation(messages), { colors } = useKit();
  const cache = useQueryClient();
  const edit = useRpc(researchStewardEditRpc), approve = useRpc(researchStewardApproveRpc), discard = useRpc(researchStewardDiscardRpc);
  const [editing, setEditing] = useState(false), [asked, setAsked] = useState<number>();
  const [definitionText, setDefinitionText] = useState(change.definitionText);
  const [files, setFiles] = useState(change.files.map(file => ({ path: file.path, text: file.text })));
  const [open, setOpen] = useState<Record<string, boolean>>({});
  // A new revision from the Steward replaces what is on screen unless the user is editing.
  useEffect(() => {
    if (editing) return;
    setDefinitionText(change.definitionText);
    setFiles(change.files.map(file => ({ path: file.path, text: file.text })));
  }, [change.revision]);
  const refresh = () => cache.invalidateQueries({ queryKey: stewardQueryKey(workspaceId) });
  const save = useMutation({ mutationFn: () => edit({ workspaceId, revision: change.revision, definitionText, files }),
    onSuccess: async () => { setEditing(false); await refresh(); } });
  const apply = useMutation({ mutationFn: () => approve({ workspaceId, revision: change.revision }),
    onSuccess: async result => { await invalidateTeamQueries(cache); await refresh(); onApplied(result); } });
  const drop = useMutation({ mutationFn: (revision: number) => discard({ workspaceId, revision }), onSuccess: refresh });
  const busy = save.isPending || apply.isPending || drop.isPending, broken = change.issues.length > 0;
  const texts = [
    { key: "definition", title: t("steward.definition", { file: change.file }), before: change.currentDefinitionText, text: definitionText, change: setDefinitionText },
    ...files.map((file, index) => ({ key: `file:${file.path}`, title: file.path, before: change.files.find(entry => entry.path === file.path)?.current ?? null, text: file.text,
      change: (text: string) => setFiles(current => current.map((entry, position) => position === index ? { ...entry, text } : entry)) })),
  ];
  return <><Card rows>
    {(change.stale || broken) && <CardText>
      {change.stale && <Notice inCard tone="warning" text={t("steward.stale")} />}
      {broken && <Notice inCard tone="danger" title={t("steward.issues")} text={change.issues.join("\n")} />}
    </CardText>}
    <CardText>
      <View>
        <Text accessibilityRole="header" style={{ ...type.card, color: colors.text }}>{t("steward.change", { revision: change.revision })}</Text>
        <Text style={{ ...type.small, color: colors.muted }}>{t(change.editedBy === "user" ? "steward.byUser" : "steward.bySteward")} · {new Date(change.updatedAt).toLocaleString()}</Text>
      </View>
      <Text selectable style={{ ...type.body, color: colors.text }}>{change.summary}</Text>
      {!!change.rationale && <Text selectable style={{ ...type.body, color: colors.muted }}>{change.rationale}</Text>}
    </CardText>
    {change.outline.length > 0 && <CardText>{change.outline.map((entry, index) => <OutlineRow key={index} entry={entry} />)}</CardText>}
    {texts.map(({ key, title, before, text, change: onChange }) => editing ? <CardText key={key}>
      <View style={actions}><Text selectable style={{ ...type.strong, flexShrink: 1, color: colors.text }}>{title}</Text>{before === null && <Badge dot={false} tone="good" label={t("steward.newFile")} />}</View>
      <Field plain mono label={title} lines={10} value={text} onChange={onChange} />
    </CardText> : <ExpandRow key={key} label={title} mark={before === null ? { label: t("steward.newFile"), tone: "good" } : undefined} open={!!open[key]} onPress={() => setOpen(current => ({ ...current, [key]: !current[key] }))}>
      <View style={{ paddingHorizontal: space.lg, paddingBottom: space.md }}><Diff before={before ?? ""} after={text} /></View>
    </ExpandRow>)}
    <CardText>
      <Faults errors={[save.error, apply.error, drop.error]} />
      <View style={actions}>
        {editing ? <>
          <Button kind="primary" label={t("steward.saveEdits")} icon="Save" disabled={busy} onPress={() => save.mutate()} />
          <Button label={t("steward.cancelEdit")} disabled={busy} onPress={() => {
            setEditing(false); setDefinitionText(change.definitionText); setFiles(change.files.map(file => ({ path: file.path, text: file.text })));
          }} />
        </> : <>
          <Button kind="primary" label={t("steward.approve")} icon="Check" disabled={busy || change.stale || broken} onPress={() => apply.mutate()} />
          <Button label={t("steward.edit")} icon="Pencil" disabled={busy} onPress={() => setEditing(true)} />
          <Button warns label={t("steward.discard")} icon="Trash2" disabled={busy} onPress={() => setAsked(change.revision)} />
        </>}
      </View>
      {!editing && (change.stale || broken) && <Text style={{ ...type.small, color: colors.muted }}>{t(change.stale ? "steward.offStale" : "steward.offIssues")}</Text>}
      <Text style={{ ...type.small, color: colors.muted }}>{t("steward.refine")}</Text>
    </CardText>
  </Card>
    {/* A new revision can arrive while the question is open. The answer is only about the one that was asked for, so the server refuses it then. */}
    <Dialog title={t("steward.discardTitle", { revision: asked ?? change.revision })} open={asked !== undefined} onClose={() => setAsked(undefined)} cancel={t("review.cancel")}
      action={{ kind: "danger", label: t("steward.discard"), disabled: busy, onPress: () => { if (asked === undefined) return; setAsked(undefined); drop.mutate(asked); } }}>
      <Text style={{ ...type.body, color: colors.text }}>{t("steward.discardBody")}</Text>
    </Dialog>
  </>;
}

export function StewardPanel({ workspaceId, cwd, onOpenAgent, onApplied }: {
  workspaceId: string; cwd: string; onOpenAgent?(agentId: string): void; onApplied(result: Applied): void;
}) {
  const { t } = useTranslation(messages), { colors } = useKit();
  const cache = useQueryClient();
  const query = useSteward(workspaceId, true);
  const preferences = useSettings(drafterPreferences);
  const startRpc = useRpc(researchStewardStartRpc), stopRpc = useRpc(researchStewardStopRpc);
  const [launch, setLaunch] = useState<Member["launchSnapshot"]>({ provider: "", model: "" }), [asking, setAsking] = useState(false);
  const edited = useRef(false);
  useEffect(() => {
    if (!edited.current && preferences.status === "ready" && preferences.values.launch) setLaunch(preferences.values.launch);
  }, [preferences.status, preferences.status === "ready" ? preferences.revision : undefined]);
  const refresh = () => cache.invalidateQueries({ queryKey: stewardQueryKey(workspaceId) });
  const start = useMutation({ mutationFn: async () => {
    if (preferences.status === "ready") await preferences.save({ launch }, preferences.revision).catch(() => false);
    return startRpc({ workspaceId, launch });
  }, onSuccess: async result => { await refresh(); onOpenAgent?.(result.agentId); } });
  const stop = useMutation({ mutationFn: () => stopRpc({ workspaceId }), onSuccess: refresh });
  const steward = query.data?.steward, waiting = query.data?.change;
  const main = waiting ? "secondary" : "primary", missing = !launch.provider.trim() ? "steward.needsProvider" : !launch.model.trim() ? "steward.needsModel" : undefined;
  const about = <>
    <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm }}>
      <Text accessibilityRole="header" style={{ ...type.card, flexShrink: 1, color: colors.text }}>{t("steward.title")}</Text>
      <InfoTip label={t("steward.title")} text={t("steward.help")} colors={colors.raw} />
      {steward && <View style={{ marginLeft: "auto", flexShrink: 0 }}><MemberStatus status={steward.status} /></View>}
    </View>
    <Text style={{ ...type.body, color: colors.muted }}>{t("steward.about")}</Text>
  </>;
  const session = <View style={{ gap: space.md }}>
    <Card>
      {about}
      {!steward && query.data && <Text style={{ ...type.body, color: colors.text }}>{t("steward.none")}</Text>}
      <Faults errors={[start.error, stop.error, query.error]} />
      {stop.data?.warnings.map(warning => <Notice key={warning} inCard tone="warning" text={warning} />)}
      {steward && <View style={{ ...actions, paddingTop: space.xs }}>
        {onOpenAgent && <Button kind={main} label={t("steward.open")} icon="MessageSquare" onPress={() => onOpenAgent(steward.agentId)} />}
        <Button warns label={t("steward.stop")} icon="Square" disabled={stop.isPending} onPress={() => setAsking(true)} />
      </View>}
    </Card>
    {!steward && query.data && <>
      <MemberLaunchEditor value={launch} cwd={cwd} onChange={value => { edited.current = true; setLaunch(value); }} />
      <View style={actions}>
        <Button kind={main} label={t("steward.start")} icon="Sparkles" disabled={start.isPending || !!missing} onPress={() => start.mutate()} />
        {missing && <Text style={{ ...type.small, flexShrink: 1, color: colors.muted }}>{t(missing)}</Text>}
      </View>
    </>}
    <Dialog title={t("steward.stopTitle")} open={asking} onClose={() => setAsking(false)} cancel={t("review.cancel")}
      action={{ kind: "danger", label: t("steward.stop"), onPress: () => { setAsking(false); stop.mutate(); } }}>
      <Text style={{ ...type.body, color: colors.text }}>{t("steward.stopBody")}</Text>
      {waiting && <Text style={{ ...type.body, color: colors.text }}>{t("steward.stopKeeps")}</Text>}
    </Dialog>
  </View>;
  const change = waiting || query.data?.changeError ? <Section key="change" title={t("steward.review")}>
    {query.data?.changeError && <Notice tone="danger" text={query.data.changeError} />}
    {waiting && <ChangeReview key={waiting.file} workspaceId={workspaceId} change={waiting} onApplied={onApplied} />}
  </Section> : null;
  // The change comes first while there is one. The keys keep what the user typed below when it goes away.
  return <View style={{ gap: space.xl }}>
    {change}
    <View key="session">{session}</View>
    {!change && query.data && <Text style={{ ...type.body, paddingHorizontal: space.xs, color: colors.muted }}>{t("steward.noChange")}</Text>}
  </View>;
}
