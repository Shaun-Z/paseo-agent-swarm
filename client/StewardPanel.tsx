import type { RpcOutput } from "@getpaseo/plugin";
import { useRpc, useSettings, useTranslation } from "@getpaseo/plugin/client";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useMemo, useRef, useState } from "react";
import { Text, TextInput, View } from "react-native";
import type { Member } from "../shared/research-team";
import { foldDiff, lineDiff } from "../shared/line-diff";
import { memberStatusLabel } from "../shared/member-status";
import { researchStewardApproveRpc, researchStewardDiscardRpc, researchStewardEditRpc, researchStewardReadRpc, researchStewardStartRpc,
  researchStewardStopRpc, type StewardChangeView } from "../shared/steward";
import { drafterPreferences } from "../shared/swarm-draft";
import { messages } from "./i18n";
import { InfoTip } from "./InfoTip";
import { backupConditionText } from "./backup-text";
import { MemberLaunchEditor } from "./MemberLaunchEditor";
import { TeamAction, type TeamColors } from "./TeamControls";
import { invalidateTeamQueries } from "./team-cache";

type Applied = RpcOutput<typeof researchStewardApproveRpc>;
export const stewardQueryKey = (workspaceId: string) => ["research", "steward", workspaceId] as const;

/** Shared by the panel and the tab badge. */
export function useSteward(workspaceId: string | undefined, poll = false) {
  const read = useRpc(researchStewardReadRpc);
  return useQuery({ queryKey: stewardQueryKey(workspaceId ?? ""), queryFn: () => read({ workspaceId: workspaceId! }), enabled: !!workspaceId,
    retry: false, refetchInterval: poll ? 5000 : 30_000 });
}

function Diff({ before, after, colors: c }: { before: string; after: string; colors: TeamColors }) {
  const { t } = useTranslation(messages);
  const blocks = useMemo(() => foldDiff(lineDiff(before, after)), [before, after]);
  return <View style={{ borderWidth: 1, borderColor: c.border, borderRadius: 8, padding: 8, backgroundColor: c.surface0 }}>
    {blocks.map((block, index) => block.kind === "skip"
      ? <Text key={index} style={{ color: c.foregroundMuted, fontSize: 11 }}>{t("steward.unchanged", { count: block.count })}</Text>
      : <Text key={index} selectable style={{ fontFamily: "monospace", fontSize: 11,
        color: block.kind === "added" ? c.statusSuccess : block.kind === "removed" ? c.statusDanger : c.foregroundMuted }}>
        {`${block.kind === "added" ? "+" : block.kind === "removed" ? "-" : " "} ${block.text}`}</Text>)}
  </View>;
}

function ChangeReview({ workspaceId, change, colors: c, onApplied }: { workspaceId: string; change: StewardChangeView; colors: TeamColors; onApplied(result: Applied): void }) {
  const { t } = useTranslation(messages);
  const cache = useQueryClient();
  const edit = useRpc(researchStewardEditRpc), approve = useRpc(researchStewardApproveRpc), discard = useRpc(researchStewardDiscardRpc);
  const [editing, setEditing] = useState(false);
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
  const drop = useMutation({ mutationFn: () => discard({ workspaceId, revision: change.revision }), onSuccess: refresh });
  const busy = save.isPending || apply.isPending || drop.isPending;
  const input = { borderWidth: 1, borderColor: c.border, borderRadius: 9, padding: 10, fontSize: 12, color: c.foreground, backgroundColor: c.surface0, fontFamily: "monospace", minHeight: 120 };
  const toggle = (key: string) => setOpen(current => ({ ...current, [key]: !current[key] }));
  const section = (key: string, title: string, before: string | null, after: string, onChange: (text: string) => void) => <View key={key} style={{ gap: 6 }}>
    <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 8 }}>
      <Text selectable style={{ color: c.foreground, fontSize: 12, fontWeight: "600", flexShrink: 1 }}>{title}</Text>
      {before === null && <Text style={{ color: c.statusSuccess, fontSize: 11 }}>{t("steward.newFile")}</Text>}
      {!editing && <TeamAction label={t(open[key] ? "steward.hideDiff" : "steward.showDiff")} icon={open[key] ? "ChevronUp" : "ChevronDown"} colors={c} onPress={() => toggle(key)} />}
    </View>
    {editing ? <TextInput accessibilityLabel={title} multiline value={after} onChangeText={onChange} autoCapitalize="none" autoCorrect={false} style={input} />
      : open[key] && <Diff before={before ?? ""} after={after} colors={c} />}
  </View>;
  return <View style={{ gap: 12 }}>
    <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 8 }}>
      <Text style={{ color: c.foreground, fontSize: 15, fontWeight: "600" }}>{t("steward.change", { revision: change.revision })}</Text>
      <Text style={{ color: c.foregroundMuted, fontSize: 12 }}>{t(change.editedBy === "user" ? "steward.byUser" : "steward.bySteward")} · {new Date(change.updatedAt).toLocaleString()}</Text>
    </View>
    <Text selectable style={{ color: c.foreground, fontSize: 13 }}>{change.summary}</Text>
    {!!change.rationale && <Text selectable style={{ color: c.foregroundMuted, fontSize: 12 }}>{change.rationale}</Text>}
    {change.stale && <Text style={{ color: c.statusWarning, fontSize: 12 }}>{t("steward.stale")}</Text>}
    {change.issues.length > 0 && <View style={{ gap: 4 }}>
      <Text style={{ color: c.statusDanger, fontSize: 12, fontWeight: "600" }}>{t("steward.issues")}</Text>
      {change.issues.map(issue => <Text key={issue} selectable style={{ color: c.statusDanger, fontSize: 12 }}>• {issue}</Text>)}
    </View>}
    {change.outline.length > 0 && <View style={{ gap: 3 }}>
      {change.outline.map((entry, index) => <Text key={index} style={{ fontSize: 12,
        color: entry.kind === "added" ? c.statusSuccess : entry.kind === "removed" ? c.statusDanger : c.statusWarning }}>
        {`${t(`steward.${entry.kind}`)} · ${t(`steward.${entry.subject}`)} ${entry.id}${entry.detail ? ` — ${entry.detail}` : ""}`}
        {entry.backup && `\n${backupConditionText(entry.backup, t)}`}
        {entry.allowsMore && <Text style={{ color: c.statusWarning }}>{`\n${t("backup.allowsMore")}`}</Text>}</Text>)}
    </View>}
    {section("definition", t("steward.definition", { file: change.file }), change.currentDefinitionText, definitionText, setDefinitionText)}
    {files.map((file, index) => section(`file:${file.path}`, file.path, change.files.find(entry => entry.path === file.path)?.current ?? null, file.text,
      text => setFiles(current => current.map((entry, position) => position === index ? { ...entry, text } : entry))))}
    <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
      {editing ? <>
        <TeamAction label={t("steward.saveEdits")} icon="Save" primary colors={c} disabled={busy} onPress={() => save.mutate()} />
        <TeamAction label={t("steward.cancelEdit")} icon="X" colors={c} disabled={busy} onPress={() => {
          setEditing(false); setDefinitionText(change.definitionText); setFiles(change.files.map(file => ({ path: file.path, text: file.text })));
        }} />
      </> : <>
        <TeamAction label={t("steward.approve")} icon="Check" primary colors={c} disabled={busy || change.stale || change.issues.length > 0} onPress={() => apply.mutate()} />
        <TeamAction label={t("steward.edit")} icon="Pencil" colors={c} disabled={busy} onPress={() => setEditing(true)} />
        <TeamAction label={t("steward.discard")} icon="Trash2" danger colors={c} disabled={busy} onPress={() => drop.mutate()} />
      </>}
    </View>
    <Text style={{ color: c.foregroundMuted, fontSize: 12 }}>{t("steward.refine")}</Text>
    {[save.error, apply.error, drop.error].filter(Boolean).map((error, index) => <Text key={index} selectable style={{ color: c.statusDanger, fontSize: 12 }}>{String(error)}</Text>)}
  </View>;
}

export function StewardPanel({ workspaceId, cwd, colors: c, onOpenAgent, onApplied }: {
  workspaceId: string; cwd: string; colors: TeamColors; onOpenAgent?(agentId: string): void; onApplied(result: Applied): void;
}) {
  const { t } = useTranslation(messages);
  const cache = useQueryClient();
  const query = useSteward(workspaceId, true);
  const preferences = useSettings(drafterPreferences);
  const startRpc = useRpc(researchStewardStartRpc), stopRpc = useRpc(researchStewardStopRpc);
  const [launch, setLaunch] = useState<Member["launchSnapshot"]>({ provider: "", model: "" });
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
  const card = { borderWidth: 1, borderColor: c.border, borderRadius: 12, padding: 18, gap: 12, backgroundColor: c.surface1 };
  const steward = query.data?.steward;
  return <View style={{ gap: 14 }}>
    <View style={card}>
      <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
        <Text style={{ color: c.foreground, fontSize: 15, fontWeight: "600" }}>{t("steward.title")}</Text>
        <InfoTip label={t("steward.title")} text={t("steward.help")} colors={c} />
      </View>
      {steward ? <>
        <Text style={{ color: c.foregroundMuted, fontSize: 12 }}>{t("steward.status", { status: t(memberStatusLabel(steward.status)) })}</Text>
        <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
          {onOpenAgent && <TeamAction label={t("steward.open")} icon="MessageSquare" primary colors={c} onPress={() => onOpenAgent(steward.agentId)} />}
          <TeamAction label={t("steward.stop")} icon="Square" danger colors={c} disabled={stop.isPending} onPress={() => stop.mutate()} />
        </View>
      </> : <>
        <Text style={{ color: c.foregroundMuted, fontSize: 12 }}>{t("steward.none")}</Text>
        <MemberLaunchEditor value={launch} cwd={cwd} colors={c} onChange={value => { edited.current = true; setLaunch(value); }} />
        <TeamAction label={t("steward.start")} icon="Sparkles" primary colors={c} disabled={start.isPending || !launch.provider.trim() || !launch.model.trim()} onPress={() => start.mutate()} />
      </>}
      {[start.error, stop.error, query.error].filter(Boolean).map((error, index) => <Text key={index} selectable style={{ color: c.statusDanger, fontSize: 12 }}>{String(error)}</Text>)}
      {stop.data?.warnings.map(warning => <Text key={warning} style={{ color: c.statusWarning, fontSize: 12 }}>{warning}</Text>)}
    </View>
    <View style={card}>
      {query.data?.changeError && <Text selectable style={{ color: c.statusDanger, fontSize: 12 }}>{query.data.changeError}</Text>}
      {query.data?.change
        ? <ChangeReview key={query.data.change.file} workspaceId={workspaceId} change={query.data.change} colors={c} onApplied={onApplied} />
        : <Text style={{ color: c.foregroundMuted, fontSize: 12 }}>{t("steward.noChange")}</Text>}
    </View>
  </View>;
}
