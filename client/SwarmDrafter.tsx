import { useRpc, useSettings, useTranslation } from "@getpaseo/plugin/client";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import { View } from "react-native";
import { drafterPreferences, researchDraftCancelRpc, researchDraftContextRpc, researchDraftStartRpc, researchDraftStatusRpc, type SwarmDraft } from "../shared/swarm-draft";
import type { Member } from "../shared/research-team";
import { MemberLaunchEditor } from "./MemberLaunchEditor";
import { messages } from "./i18n";
import { Button } from "./kit/controls";
import { Card, Notice, Section } from "./kit/layout";
import { ChoiceRow } from "./kit/rows";
import { space } from "./kit/theme";

/** How often the status of a drafter is read: quickly while it works, slowly while it waits for the user or stays on after its draft. */
export const draftInterval = (data?: { pending?: boolean; running?: boolean }) => !data?.pending ? false : data.running ? 2000 : 8000;

export function SwarmDrafter({ initialAgentId, target, goal, cwd, loadedRevision, onResult, onPending, onBusyChange, onWaitingForDraft, onOpenAgent }: {
  initialAgentId?: string; target: { projectId: string } | { workspaceId: string }; goal: string; cwd: string; loadedRevision?: number;
  onResult(draft: SwarmDraft, goal: string, revision: number | undefined): void; onPending(agentId: string | null): void; onBusyChange?(busy: boolean): void; /** The user wants a draft and none is loaded, so drafting is the next thing to do. */ onWaitingForDraft?(waiting: boolean): void; onOpenAgent?(agentId: string): void;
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
  }, onSuccess: result => { consumed.current = { agentId: result.agentId }; setAgentId(result.agentId); onPending(result.agentId); setWarnings(current => [...current, ...result.warnings ?? []]); }, onSettled: () => onBusyChange?.(false) });
  const query = useQuery({ queryKey: ["research", "draft", target, agentId], queryFn: () => status({ ...target, ...(agentId ? { agentId } : {}) }),
    enabled: !begin.isPending, retry: false, refetchInterval: result => draftInterval(result.state.data),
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
  const wantsDraft = mode === "agent" && seenRevision === undefined;
  useEffect(() => { onWaitingForDraft?.(wantsDraft); return () => onWaitingForDraft?.(false); }, [wantsDraft]);
  const agent = result?.agentId ?? agentId, notices: { tone: "info" | "warning" | "danger"; text: string }[] = [
    ...(mode === "agent" ? [
      ...(!goal.trim() && projectContext.data?.briefRequired ? [{ tone: "info" as const, text: t("drafter.briefRequired") }] : []),
      ...(projectContext.isError ? [{ tone: "warning" as const, text: t("drafter.contextError") }] : []),
      ...(running ? [{ tone: "info" as const, text: t("drafter.running") }] : []),
      ...(result?.status === "waiting" ? [{ tone: "info" as const, text: t("drafter.waiting") }] : []),
      ...(seenRevision !== undefined && !newer ? [{ tone: "info" as const, text: t("drafter.loaded", { revision: seenRevision }) }] : []),
    ] : []),
    ...(preferences.status === "error" || preferences.status === "invalid" ? [{ tone: "warning" as const, text: t("drafter.preferenceWarning") }] : []),
    ...[...warnings, ...result?.warnings ?? []].map(text => ({ tone: "warning" as const, text })),
    ...[...result?.errors ?? [], ...[begin.error, stop.error, query.error].filter(Boolean).map(String)].map(text => ({ tone: "danger" as const, text })),
  ];
  return <Section title={t("editor.start")} tip={t("drafter.hint")}>
    <View accessibilityRole="radiogroup" accessibilityLabel={t("editor.start")}><Card rows>
      <ChoiceRow label={t("drafter.blank")} hint={t("editor.blankHint")} checked={mode === "blank"} disabled={stop.isPending || running} onPress={() => {
        if (result?.pending) stop.mutate(); else setMode("blank");
      }} />
      <ChoiceRow label={t("drafter.withAgent")} hint={t("editor.agentHint")} checked={mode === "agent"} onPress={() => setMode("agent")} />
    </Card></View>
    {mode === "agent" && <MemberLaunchEditor value={launch} cwd={cwd} onChange={value => { edited.current = true; setLaunch(value); }} />}
    {(notices.length > 0 || mode === "agent" && newer) && <Card>
      {notices.map(({ tone, text }, index) => <Notice key={index} inCard tone={tone} text={text} />)}
      {mode === "agent" && newer && <Notice inCard tone="info" text={t("drafter.newRevision", { revision: newer.revision ?? 0 })} action={<Button label={t("drafter.loadRevision")} icon="Download" onPress={() => {
        consumed.current = { agentId: newer.agentId, revision: newer.revision };
        onResult(newer.draft!, newer.goal ?? goal, newer.revision);
      }} />} />}
    </Card>}
    {mode === "agent" && <View style={{ flexDirection: "row", flexWrap: "wrap", gap: space.sm }}>
      <Button kind={wantsDraft ? "primary" : "secondary"} label={t("drafter.start")} icon="Sparkles" disabled={running || stop.isPending || (!goal.trim() && projectContext.data?.briefRequired !== false) || !launch.provider.trim() || !launch.model.trim()} onPress={() => {
        // At once, not with the next drawing: "Next" in between would leave this page, and the draft would later replace what was typed on the next one.
        onBusyChange?.(true);
        begin.mutate();
      }} />
      {!!agent && onOpenAgent && <Button label={t("research.history.openConversation")} icon="MessageSquare" onPress={() => onOpenAgent(agent)} />}
      {(query.error || !!result?.errors?.length) && <Button label={t("drafter.check")} icon="RotateCw" onPress={() => { void query.refetch(); }} />}
      {(result?.pending || agentId) && <Button label={t("drafter.cancel")} icon="X" disabled={stop.isPending || begin.isPending} onPress={() => stop.mutate()} />}
    </View>}
  </Section>;
}
