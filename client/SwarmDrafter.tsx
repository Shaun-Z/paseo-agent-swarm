import { useRpc, useSettings, useTranslation } from "@getpaseo/plugin/client";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import { Text, View } from "react-native";
import { drafterPreferences, researchDraftCancelRpc, researchDraftContextRpc, researchDraftStartRpc, researchDraftStatusRpc, type SwarmDraft } from "../shared/swarm-draft";
import type { Member } from "../shared/research-team";
import { MemberLaunchEditor } from "./MemberLaunchEditor";
import { TeamAction, type TeamColors } from "./TeamControls";
import { InfoTip } from "./InfoTip";
import { messages } from "./i18n";

export function SwarmDrafter({ initialAgentId, target, goal, cwd, colors, loadedRevision, onResult, onPending, onBusyChange, onOpenAgent }: {
  initialAgentId?: string; target: { projectId: string } | { workspaceId: string }; goal: string; cwd: string; colors: TeamColors; loadedRevision?: number;
  onResult(draft: SwarmDraft, goal: string, revision: number | undefined): void; onPending(agentId: string | null): void; onBusyChange?(busy: boolean): void; onOpenAgent?(agentId: string): void;
}) {
  const cache = useQueryClient();
  const { t } = useTranslation(messages);
  const preferences = useSettings(drafterPreferences);
  const start = useRpc(researchDraftStartRpc), status = useRpc(researchDraftStatusRpc), cancel = useRpc(researchDraftCancelRpc);
  const context = useRpc(researchDraftContextRpc);
  const projectContext = useQuery({ queryKey: ["research", "draft-context", target], queryFn: () => context(target), retry: false, refetchOnMount: "always" });
  const [mode, setMode] = useState<"blank" | "agent">("blank");
  const [launch, setLaunch] = useState<Member["launchSnapshot"]>({ provider: "", model: "" });
  const [agentId, setAgentId] = useState<string | undefined>(initialAgentId);
  const [warnings, setWarnings] = useState<string[]>([]);
  const edited = useRef(false);
  // The first submitted revision fills the editor; later ones wait for an explicit load so edits are not lost.
  const consumed = useRef<{ agentId?: string; revision?: number }>({ agentId: initialAgentId, revision: loadedRevision });
  useEffect(() => {
    if (!edited.current && preferences.status === "ready" && preferences.values.launch) setLaunch(preferences.values.launch);
  }, [preferences.status, preferences.status === "ready" ? preferences.revision : undefined]);
  const begin = useMutation({ mutationFn: async () => {
    await cache.cancelQueries({ queryKey: ["research", "draft", target] });
    const saved = preferences.status === "ready" && await preferences.save({ launch }, preferences.revision);
    setWarnings(saved ? [] : [t("drafter.preferenceWarning")]);
    return start({ ...target, goal, launch });
  }, onSuccess: result => { consumed.current = { agentId: result.agentId }; setAgentId(result.agentId); onPending(result.agentId); setWarnings(current => [...current, ...result.warnings ?? []]); } });
  const query = useQuery({ queryKey: ["research", "draft", target, agentId], queryFn: () => status({ ...target, ...(agentId ? { agentId } : {}) }),
    enabled: !begin.isPending, retry: false, refetchInterval: result => !result.state.data?.pending ? false : result.state.data.running ? 2000 : 8000,
  });
  const stop = useMutation({ mutationFn: async () => {
    await cache.cancelQueries({ queryKey: ["research", "draft", target] });
    return cancel({ ...target, ...(agentId ? { agentId } : {}) });
  }, onSuccess: result => {
    setAgentId(undefined); setMode("blank"); setWarnings(result.warnings); onPending(null);
    cache.setQueryData(["research", "draft", target, agentId], { status: "idle" });
    cache.setQueryData(["research", "draft", target, undefined], { status: "idle" });
  } });
  useEffect(() => { onBusyChange?.(begin.isPending || stop.isPending); }, [begin.isPending, stop.isPending]);
  const result = query.data;
  useEffect(() => {
    if (result?.status === "idle") { onPending(null); return; }
    if (!result?.agentId) return;
    setMode("agent");
    if (result.pending) setAgentId(result.agentId);
    onPending(result.pending ? result.agentId : null);
    const seen = consumed.current.agentId === result.agentId ? consumed.current.revision : undefined;
    if (result.draft && seen === undefined) {
      consumed.current = { agentId: result.agentId, revision: result.revision };
      setWarnings(current => [...current, ...result.warnings ?? []]);
      onResult(result.draft, result.goal ?? goal, result.revision);
    }
  }, [result]);
  const seenRevision = result?.agentId && consumed.current.agentId === result.agentId ? consumed.current.revision : undefined;
  const newer = result?.draft && result.revision !== undefined && seenRevision !== undefined && result.revision > seenRevision ? result : undefined;
  const running = begin.isPending || result?.status === "running";
  return <View style={{ gap: 10 }}>
    <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
      <TeamAction label={t("drafter.blank")} icon="FilePlus" selected={mode === "blank"} colors={colors} disabled={stop.isPending || running} onPress={() => {
        if (result?.pending) stop.mutate(); else setMode("blank");
      }} />
      <TeamAction label={t("drafter.withAgent")} icon="Sparkles" selected={mode === "agent"} colors={colors} onPress={() => setMode("agent")} />
      {mode === "agent" && <InfoTip label={t("drafter.withAgent")} text={t("drafter.hint")} colors={colors} />}
    </View>
    {mode === "agent" && <>
      <MemberLaunchEditor value={launch} cwd={cwd} colors={colors} onChange={value => { edited.current = true; setLaunch(value); }} />
      <TeamAction label={t("drafter.start")} icon="Sparkles" primary colors={colors} disabled={running || stop.isPending || (!goal.trim() && projectContext.data?.briefRequired !== false) || !launch.provider.trim() || !launch.model.trim()} onPress={() => begin.mutate()} />
      {!goal.trim() && projectContext.data?.briefRequired && <Text style={{ color: colors.foregroundMuted }}>{t("drafter.briefRequired")}</Text>}
      {projectContext.isError && <Text style={{ color: colors.statusWarning }}>{t("drafter.contextError")}</Text>}
      {running && <Text style={{ color: colors.foregroundMuted }}>{t("drafter.running")}</Text>}
      {result?.status === "waiting" && <Text style={{ color: colors.foregroundMuted }}>{t("drafter.waiting")}</Text>}
      {seenRevision !== undefined && !newer && <Text style={{ color: colors.foregroundMuted }}>{t("drafter.loaded", { revision: seenRevision })}</Text>}
      {newer && <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 8 }}>
        <Text style={{ color: colors.accent }}>{t("drafter.newRevision", { revision: newer.revision ?? 0 })}</Text>
        <TeamAction label={t("drafter.loadRevision")} icon="Download" colors={colors} onPress={() => {
          consumed.current = { agentId: newer.agentId, revision: newer.revision };
          onResult(newer.draft!, newer.goal ?? goal, newer.revision);
        }} />
      </View>}
      {(result?.pending || agentId) && <TeamAction label={t("drafter.cancel")} icon="X" colors={colors} disabled={stop.isPending || begin.isPending} onPress={() => stop.mutate()} />}
      {(result?.agentId || agentId) && onOpenAgent && <TeamAction label={t("research.history.openConversation")} icon="MessageSquare" colors={colors} onPress={() => onOpenAgent(result?.agentId ?? agentId!)} />}
      {(query.error || result?.errors?.length) && <TeamAction label={t("drafter.check")} icon="RotateCw" colors={colors} onPress={() => { void query.refetch(); }} />}
    </>}
    {preferences.status === "error" || preferences.status === "invalid" ? <Text style={{ color: colors.statusWarning }}>{t("drafter.preferenceWarning")}</Text> : null}
    {[...warnings, ...result?.warnings ?? []].map((warning, index) => <Text key={index} style={{ color: colors.statusWarning }}>{warning}</Text>)}
    {[...result?.errors ?? [], ...[begin.error, stop.error, query.error].filter(Boolean).map(String)].map((error, index) => <Text key={index} style={{ color: colors.statusDanger }}>{error}</Text>)}
  </View>;
}
