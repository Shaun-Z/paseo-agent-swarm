import { useCreateDraft } from "./useCreateDraft";
import { draftInterval, SwarmDrafter } from "./SwarmDrafter";
import { currentLiveUpdates, LIVE_SYNC_BUSY, LiveSettingsSync, liveUpdateKey, PendingLiveSync } from "./LiveSettingsSync";
import { StewardPanel, useSteward } from "./StewardPanel";
import type { LiveUpdate } from "../shared/research-rpc";
import { researchDraftCancelRpc, researchDraftStatusRpc } from "../shared/swarm-draft";
import { EditorHeader } from "./editor/Frame";
import { IssueList, useIssueText } from "./editor/Issues";
import { Review } from "./editor/Review";
import { Button, IconButton, MenuIconButton } from "./kit/controls";
import { Dialog } from "./kit/Dialog";
import { Card, EmptyState, Notice, Section } from "./kit/layout";
import type { MenuEntry } from "./kit/Menu";
import { CardText, Field, FieldRow } from "./kit/rows";
import { space, type as text } from "./kit/theme";
import { MemberMigration } from "./MemberMigration";
import { MemberPromotion } from "./MemberPromotion";
import { AutomaticContinue } from "./AutomaticContinue";
import { ConcurrencyControls } from "./ConcurrencyControls";
import { SpawnControls } from "./SpawnControls";
import type { RpcOutput } from "@getpaseo/plugin";
import type { PluginWorkspacePanelProps } from "@getpaseo/plugin/client";
import { usePaseo, useRpc, useTranslation } from "@getpaseo/plugin/client";
import { useToast } from "@getpaseo/plugin/client/ui";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useMemo, useRef, useState } from "react";
import { ScrollView, Text, View } from "react-native";
import { researchApplyRpc, researchGeneratedRemoveRpc, researchReadRpc, researchResetRpc } from "../shared/research-rpc";
import { canonical, PackageResearchTeamSchema, ResearchIdSchema, ResearchTeamSchema } from "../shared/research-team";
import { rolesWithSpawnGrant } from "../shared/swarm-grants";
import { namesDefinition, swarmPackageDirectory } from "../shared/swarm-paths";
import { messages } from "./i18n";
import { KernelNotice } from "./KernelNotice";
import { useProviderIcons } from "./MemberAvatar";
import { TeamConfigTransfer } from "./TeamConfigTransfer";
import { guidanceText } from "./GuidanceTip";
import { SwarmProposals } from "./SwarmProposals";
import { InfoTip } from "./InfoTip";
import { useDismissInfoTipOnScroll } from "./InfoTipHost";
import { GeneratedMembers } from "./editor/Generated";
import { MembersSection } from "./editor/Members";
import { PromptDraft, PromptFiles } from "./editor/PromptFiles";
import { RolesSection } from "./editor/Roles";
import { EditorTabs } from "./editor/Tabs";
import { StepFooter, StepHeader, stepsLeft } from "./editor/Steps";
import { useKit } from "./kit/theme";
import { GitTeamImport } from "./GitTeamImport";
import { invalidateTeamQueries } from "./team-cache";
import { fillTeamEditorDraft, updateEditorCommonPrompt, createTeamEditorDraft, renameEditorTeam, serializeTeamEditorDraft, updateEditorCommonPrompts, updateEditorRole, type TeamEditorDraft } from "./team-editor-draft";

import { CREATE_STEPS, type CreateStep, type LocatedIssue, locatedIssues } from "./team-create-flow";
import { addRoleGrants, defaultRoleGrants, membersWithChangedSwarmTools, unknownRoleRecipients } from "./role-permissions";

type Target = { workspaceId: string } | { projectId: string };
type Surface = Pick<PluginWorkspacePanelProps, "theme" | "layout" | "navigation">;
type State = RpcOutput<typeof researchReadRpc>;
type Applied = RpcOutput<typeof researchApplyRpc>;
const blankDraft = (workspace: string | null, goal?: string | null) => createTeamEditorDraft({ version: 2, id: "research-team", workspace: workspace ?? "research", goal: goal ?? "", commonPromptFiles: [], roles: [], members: [], orchestratorMemberId: "" }, {}, false);
const fingerprint = (draft: TeamEditorDraft) => { const { team, bindings } = serializeTeamEditorDraft(draft); return canonical({ team, bindings }); };
export function useResearch(target: Target) {
  const read = useRpc(researchReadRpc);
  const paseo = usePaseo();
  const query = useQuery({ queryKey: ["research", target], queryFn: () => read(target), refetchInterval: 5000 });
  useEffect(() => { let timer: ReturnType<typeof setTimeout> | undefined; const off = paseo.agents.subscribe(() => {
    if (!timer) timer = setTimeout(() => { timer = undefined; void query.refetch(); }, 1000);
  }); return () => { off(); if (timer) clearTimeout(timer); }; }, [paseo, JSON.stringify(target)]);
  return query;
}

export function ResearchTeamEditor({ target, onBack, onApplied, openDashboard, ...surface }: Surface & { target: Target; onBack?(): void; onApplied?(result: Applied): void; openDashboard?(): void }) {
  const dismissTipOnScroll = useDismissInfoTipOnScroll();
  const { t } = useTranslation(messages);
  const toast = useToast();
  const paseo = usePaseo();
  const { colors: kit } = useKit();
  const query = useResearch(target);
  const providerIcons = useProviderIcons();
  const apply = useRpc(researchApplyRpc);
  const cancelDrafter = useRpc(researchDraftCancelRpc);
  const draftStatus = useRpc(researchDraftStatusRpc);
  const [drafterBusy, setDrafterBusy] = useState(false);
  const [pendingDrafter, setPendingDrafter] = useState<string | null>(null);
  const [drafterRevision, setDrafterRevision] = useState<number | undefined>(undefined);
  const reset = useRpc(researchResetRpc);
  const removeGenerated = useRpc(researchGeneratedRemoveRpc);
  const cache = useQueryClient();
  const [draft, setDraft] = useState<TeamEditorDraft | null>(null);
  const [savedFingerprint, setSavedFingerprint] = useState<string | null>(null);
  const [liveQueue, setLiveQueueState] = useState<{ workspaceId: string; updates: LiveUpdate[] } | null>(null);
  // Updates this mount pushed right after Apply; the mount retry never repeats them.
  const [pushedKeys, setPushedKeys] = useState<ReadonlySet<string>>(() => new Set());
  const setLiveQueue = (queue: { workspaceId: string; updates: LiveUpdate[] }) => {
    setPushedKeys(current => new Set([...current, ...queue.updates.map(liveUpdateKey)]));
    setLiveQueueState(queue);
  };
  const stewardState = useSteward("workspaceId" in target ? target.workspaceId : undefined);
  const stewardApplied = (result: Applied) => {
    toast.show(t("steward.applied"));
    if (result.liveUpdates?.length) setLiveQueue({ workspaceId: result.workspaceId, updates: result.liveUpdates });
    for (const handoff of result.handoffs ?? []) toast.show(t("research.liveSync.handoff", { member: handoff.memberId }));
    for (const member of result.reloadFailures ?? []) toast.show(t("research.liveSync.reloadFailed", { member }));
    for (const failure of result.optionFailures ?? []) toast.show(t("research.liveSync.optionsRejected", { member: failure.memberId, error: failure.error }));
    // The editor must not keep the pre-change draft, or a later Apply would revert the Steward's change.
    setDraft(null); setSavedFingerprint(null);
  };
  const settleLive = (memberId: string, error?: string) => {
    if (error && error !== LIVE_SYNC_BUSY) toast.show(error === "unavailable" ? t("research.liveSync.unavailable", { member: memberId }) : t("research.liveSync.failed", { member: memberId, error }));
    setLiveQueueState(current => {
      const updates = current?.updates.filter(update => update.memberId !== memberId) ?? [];
      return current && updates.length ? { ...current, updates } : null;
    });
    void invalidateTeamQueries(cache);
  };
  const draftFingerprint = useMemo(() => draft && fingerprint(draft), [draft]);
  const saved = savedFingerprint !== null && savedFingerprint === draftFingerprint;
  const setSaved = (value: boolean) => setSavedFingerprint(value ? draftFingerprint : null);
  const [section, setSection] = useState<"team" | "roles" | "members" | "steward" | "proposals">("team");
  const [openRole, setOpenRole] = useState<number | null>(null);
  const [openMember, setOpenMember] = useState<number | null>(null);
  const [createFlow, setCreateFlow] = useState(false);
  const [createStep, setCreateStep] = useState<CreateStep>("team");
  const [leftSteps, setLeftSteps] = useState<ReadonlySet<CreateStep>>(() => new Set());
  const [transferring, setTransferring] = useState(false);
  const [dialog, setDialog] = useState<"load" | "export" | "git" | "leave" | "reload" | null>(null);
  const [waitingForDraft, setWaitingForDraft] = useState(false);
  const issueText = useIssueText();
  const scroll = useRef<ScrollView>(null), scrolled = useRef(0);
  const data = query.data;
  // What the editor starts from: the saved swarm, or a draft with nothing in it.
  const baseline = useMemo(() => data && fingerprint(data.team ? createTeamEditorDraft(data.team, data.bindings) : blankDraft(data.workspace)), [data?.team, data?.bindings, data?.workspace]);
  const edited = !!draft && !saved && draftFingerprint !== baseline;
  const persisted = useCreateDraft(target, !!data, createFlow && draft && !draft.hasSavedDefinition ? { draft, step: createStep, pendingDrafter, ...(drafterRevision ? { drafterRevision } : {}) } : null);
  const restoredCreate = useRef(false);
  useEffect(() => {
    if (restoredCreate.current || persisted.query.isFetching || persisted.query.status !== "success") return;
    restoredCreate.current = true;
    const state = persisted.query.data?.state;
    if (!data?.team && state) {
      setDraft(state.draft); setCreateFlow(true); setCreateStep(state.step); setLeftSteps(new Set(stepsLeft("team", state.step))); setPendingDrafter(state.pendingDrafter); setDrafterRevision(state.drafterRevision);
    }
  }, [persisted.query.status, persisted.query.isFetching, persisted.query.data, data?.team]);
  const catalog = useQuery({ queryKey: ["research-launch-providers", data?.project.root], queryFn: () => paseo.providers.snapshot({ cwd: data!.project.root }), enabled: createFlow && !draft?.hasSavedDefinition && !!data?.project.root, retry: false });
  useEffect(() => {
    if (!createFlow || !data?.project.root) return;
    return paseo.providers.subscribe(() => { void cache.invalidateQueries({ queryKey: ["research-launch-providers", data.project.root] }); });
  }, [createFlow, data?.project.root, paseo, cache]);
  const restoreDraft = useQuery({ queryKey: ["research", "draft", target, undefined], queryFn: () => draftStatus(target), enabled: !!data && !data.team && !draft && persisted.query.status === "success" && !persisted.query.data?.state, retry: false });
  useEffect(() => {
    const restored = restoreDraft.data;
    if (draft || !data || data.team || !restored?.agentId) return;
    const empty = blankDraft(data.workspace, restored.goal);
    setCreateFlow(true); setDraft(restored.draft ? fillTeamEditorDraft(empty, restored.draft) : empty); setDrafterRevision(restored.draft ? restored.revision : undefined);
    setPendingDrafter(restored.pending ? restored.agentId : null);
  }, [restoreDraft.data, draft, data]);
  const remove = useMutation({
    mutationFn: (memberId: string) => {
      if (!("workspaceId" in target)) throw new Error("A Workspace is required.");
      return removeGenerated({ workspaceId: target.workspaceId, memberId });
    },
    onSuccess: () => invalidateTeamQueries(cache),
  });
  useEffect(() => {
    if (!data?.team || draft?.hasSavedDefinition) return;
    setCreateFlow(false); setPendingDrafter(null);
    setDraft(createTeamEditorDraft(data.team, data.bindings, true, data.teamIdEditable === true));
  }, [data, draft]);
  const changeDraft = (edit: (current: TeamEditorDraft) => TeamEditorDraft) => setDraft(current => current && edit(current));
  const save = useMutation({ mutationFn: async (submitted: TeamEditorDraft) => {
    // While creating, the drafting session stays on as the swarm's Steward.
    const stewardAgentId = !submitted.hasSavedDefinition && pendingDrafter ? pendingDrafter : undefined;
    if (stewardAgentId) await cache.cancelQueries({ queryKey: ["research", "draft", target] });
    const serialized = serializeTeamEditorDraft(submitted);
    if ("workspaceId" in target && data?.team && data.workspace && submitted.workspace === data.team.workspace) {
      serialized.team = { ...serialized.team, workspace: data.workspace };
    }
    const reloadToolMembers = data?.team
      ? membersWithChangedSwarmTools(data.team, serialized.team, new Set(data.members.filter(member => member.agentId).map(member => member.id)))
      : [];
    const result = await apply({ ...target, ...serialized,
      ...(!submitted.hasSavedDefinition ? { storageOriginId: submitted.storageOriginId } : {}),
      ...(stewardAgentId ? { stewardAgentId } : {}),
    });
    return { ...result, reloadToolMembers };
  }, onSuccess: async (result, submitted) => {
    persisted.applied();
    if (!submitted.hasSavedDefinition) setPendingDrafter(null);
    const appliedWorkspace = result.workspace ?? data?.workspace ?? submitted.workspace;
    const savedIds = new Map(submitted.members.map(member => [member.rowKey, member.id]));
    changeDraft(current => ({ ...current, workspace: current.workspace === submitted.workspace ? appliedWorkspace : current.workspace, hasSavedDefinition: true, teamIdEditable: false, members: current.members.map(member => savedIds.get(member.rowKey) === member.id ? { ...member, saved: true } : member) }));
    void invalidateTeamQueries(cache);
    if (result.liveUpdates?.length) setLiveQueue({ workspaceId: result.workspaceId, updates: result.liveUpdates });
    for (const handoff of result.handoffs ?? []) toast.show(t("research.liveSync.handoff", { member: handoff.memberId }));
    for (const member of result.reloadFailures ?? []) toast.show(t("research.liveSync.reloadFailed", { member }));
    for (const failure of result.optionFailures ?? []) toast.show(t("research.liveSync.optionsRejected", { member: failure.memberId, error: failure.error }));
    const { team: savedTeam, bindings: savedBindings } = serializeTeamEditorDraft(submitted);
    setSavedFingerprint(canonical({ team: { ...savedTeam, workspace: appliedWorkspace }, bindings: savedBindings }));
    if (onApplied) {
      for (const role of result.emptyPromptRoles ?? []) toast.show(t("research.emptyRolePrompts", { role }));
      for (const warning of result.warnings ?? []) toast.show(t(`applyWarnings.${warning}`));
      onApplied(result);
    }
  } });
  // The first step reads the status itself. The later ones need it too: a resumed draft may open there, and a reply lets the drafter work again.
  const drafterStatus = useQuery({ queryKey: ["research", "draft", target, pendingDrafter ?? "none"], queryFn: () => draftStatus({ ...target, agentId: pendingDrafter! }),
    enabled: createFlow && !!pendingDrafter && createStep !== "team" && !save.isPending, retry: false, refetchOnMount: "always", refetchInterval: result => draftInterval(result.state.data) });
  // After its draft the drafter stays on (`pendingDrafter`) until Apply adopts it, but nothing waits for it any more. An answer from before this page opened does not count.
  const drafting = !!pendingDrafter && !(drafterStatus.isFetchedAfterMount && (drafterStatus.data?.status === "done" || drafterStatus.data?.status === "idle"));
  const restart = useMutation({ mutationFn: (memberId: string) => reset({ workspaceId: "workspaceId" in target ? target.workspaceId : save.data!.workspaceId, memberId }), onSuccess: () => { void invalidateTeamQueries(cache); } });
  const discard = () => {
    setDraft(null); setOpenRole(null); setOpenMember(null);
    cache.setQueryData(["research", "draft", target, undefined], { status: "idle" });
    setSection("team"); setCreateFlow(false); setCreateStep("team"); setLeftSteps(new Set());
    save.reset(); restart.reset();
  };
  const cancelCreation = useMutation({ mutationFn: async () => {
    if (pendingDrafter || persisted.query.isError) {
      await cache.cancelQueries({ queryKey: ["research", "draft", target] });
      const result = await cancelDrafter({ ...target, ...(pendingDrafter ? { agentId: pendingDrafter } : {}) });
      for (const warning of result.warnings) toast.show(warning);
      setPendingDrafter(null);
    }
    await persisted.clear();
    discard();
  } });
  const reload = useMutation({ mutationFn: async () => {
    const result = await query.refetch();
    if (result.error) throw result.error;
    if (result.data?.errors.length && !result.data.team) throw new Error(result.data.errors.join("\n"));
    return result.data;
  }, onSuccess: async fresh => { await persisted.clear(); discard(); setDraft(fresh?.team ? createTeamEditorDraft(fresh.team, fresh.bindings, true, fresh.teamIdEditable === true) : null); } });
  const loadDraft = async (result: { team: unknown }) => {
    if ("workspaceId" in target) await reload.mutateAsync();
    else { await persisted.clear(); discard(); reload.reset(); setDraft(createTeamEditorDraft(ResearchTeamSchema.parse(result.team), {}, false)); }
  };
  const importDraft = async (result: { team: unknown }) => {
    await reload.mutateAsync();
    if ("projectId" in target) setDraft(createTeamEditorDraft(ResearchTeamSchema.parse(result.team), {}, false));
  };
  // What an action answered stands at the top, so the page goes there.
  const troubles = [save.error, restart.error, reload.error, cancelCreation.error, save.data?.warnings?.length || save.data?.reloadToolMembers.length || save.data?.staleSessionsArchived?.length ? save.data : null];
  useEffect(() => { if (troubles.some(Boolean)) scroll.current?.scrollTo?.({ y: 0, animated: true }); }, troubles);
  /** Brings what was just opened into view when it is not. */
  const reveal = (view: View | null) => (scroll.current as unknown as View | null)?.measureInWindow?.((_x, top, _width, height) => view?.measureInWindow?.((_left, y) => {
    if (y < top || y > top + height - 160) scroll.current?.scrollTo({ y: Math.max(0, scrolled.current + y - top - space.lg), animated: true });
  }));
  if (!data) return <Text style={{ ...text.body, color: query.error ? kit.danger : kit.muted }}>{query.error ? String(query.error) : t("loading")}</Text>;
  const closeDialog = () => setDialog(null);
  const transfers = (disabled: boolean, loses?: string, loaded?: () => void) => <>
    <TeamConfigTransfer action={dialog === "load" || dialog === "export" ? dialog : null} loses={loses} onClose={closeDialog} target={target} hasFile={!!data.file} fileName={data.file ?? "team.yaml"} disabled={disabled}
      onLoaded={async result => { await loadDraft(result); loaded?.(); }} onBusyChange={setTransferring} />
    <GitTeamImport open={dialog === "git"} loses={loses} onClose={closeDialog} target={target} workspaceName={draft?.workspace} disabled={disabled} onBusyChange={setTransferring}
      onImported={async result => { await importDraft(result); loaded?.(); }} />
  </>;
  const warnings = [...(data.bindingWarnings ?? []).map(path => <Notice key={path} tone="warning" text={t("research.runtimeBindingWarning", { path })} />), ...data.errors.map(error => <Notice key={error} tone="danger" text={error} />)];
  const width = { width: "100%", maxWidth: 980, alignSelf: "center" } as const;
  if (!draft) {
    if (data.team || persisted.query.isPending || persisted.query.isFetching) return <Text style={{ ...text.body, color: kit.muted }}>{t("loading")}</Text>;
    // The server refuses every new swarm while a definition of the Project has an error. useResearch reads again every few seconds.
    const broken = namesDefinition(data.errors), off = reload.isPending || transferring || persisted.query.isError || broken;
    return <ScrollView onScroll={dismissTipOnScroll} style={{ flex: 1, backgroundColor: kit.page }} contentContainerStyle={{ ...width, padding: surface.layout.compact ? space.lg : space.xl, gap: space.lg }}>
      {onBack && <View style={{ flexDirection: "row" }}><IconButton label={t("review.cancel")} icon="ArrowLeft" onPress={onBack} /></View>}
      {warnings}
      {persisted.query.isError && <Notice tone="warning" text={t("createDraft.restoreError")} detail={String(persisted.query.error)} action={<View style={{ flexDirection: "row", flexWrap: "wrap", gap: space.sm }}>
        <Button label={t("createDraft.retry")} icon="RotateCw" onPress={() => { void persisted.query.refetch(); }} />
        <Button label={t("createDraft.cancelSaved")} icon="X" disabled={cancelCreation.isPending} onPress={() => cancelCreation.mutate()} />
      </View>} />}
      {(reload.error || cancelCreation.error) && <Notice tone="danger" text={String(reload.error ?? cancelCreation.error)} />}
      <EmptyState title={t(broken ? "overview.brokenFile" : "workspaceId" in target ? "editor.emptyTitle" : "editor.newSwarm")}
        text={t(!broken ? "editor.emptyText" : "workspaceId" in target ? "overview.brokenFileHint" : "editor.brokenInProject")} action={<View style={{ alignItems: "center", gap: space.lg }}>
        <View style={{ flexDirection: "row", flexWrap: "wrap", justifyContent: "center", gap: space.sm }}>
          <Button kind="primary" label={t("research.setup.createConfiguration")} icon="Plus" disabled={off} onPress={() => {
            discard(); persisted.activate(); reload.reset(); setCreateFlow(true);
            setDraft(blankDraft(data.workspace));
          }} />
          <Button label={t("editor.loadFile")} icon="FolderOpen" disabled={off} onPress={() => setDialog("load")} />
          <Button label={t("research.git.title")} icon="GitBranch" disabled={off} onPress={() => setDialog("git")} />
          {"workspaceId" in target && !!data.file && <Button label={t("research.transfer.export")} icon="Download" disabled={off} onPress={() => setDialog("export")} />}
        </View>
        <Text style={{ ...text.small, maxWidth: 440, textAlign: "center", color: kit.muted }}>{t(broken ? "editor.brokenActions" : "research.setup.createHint")}</Text>
      </View>} />
      <Text selectable style={{ ...text.small, color: kit.muted, textAlign: "center" }}>{data.project.root}</Text>
      {transfers(off, undefined, closeDialog)}
    </ScrollView>;
  }
  const packageDirectory = data.file ? swarmPackageDirectory(data.file) : undefined;
  const parsed = (packageDirectory ? PackageResearchTeamSchema : ResearchTeamSchema).safeParse(serializeTeamEditorDraft(draft).team);
  const duplicateRoleId = parsed.error?.issues.some(issue => issue.path[0] === "roles" && issue.path[2] === "id" && issue.message === "duplicate id");
  const teamIdEditable = !save.isPending && !save.isSuccess && (data.team ? data.teamIdEditable === true : draft.teamIdEditable);
  const storageErrors = (field: string, roleIndex?: number) => parsed.error?.issues.flatMap(issue => {
    if (issue.code !== "custom" || issue.path[0] !== field || (roleIndex !== undefined && issue.path[1] !== roleIndex)) return [];
    if (issue.params?.kind === "outsideSwarmPackage") return [t("swarmPackage.outside")];
    if (issue.params?.kind !== "foreignTeamStorage") return [];
    return [t("research.ui.foreignTeamStorage", { file: issue.params.file, owner: issue.params.owner, directory: issue.params.directory })];
  }) ?? [];
  const storageNotices = (field: string) => {
    const errors = told("team") ? storageErrors(field) : [];
    return errors.length > 0 && errors.map((error, index) => <Notice key={index} inCard tone="danger" text={error} />);
  };
  const proposalWorkspace = "workspaceId" in target && data.team ? target.workspaceId : undefined;
  const hintPreferences = proposalWorkspace && data.team ? {
    workspaceId: proposalWorkspace, dismissedHints: data.dismissedHints,
  } : undefined;
  const tabs: readonly (typeof section)[] = proposalWorkspace ? ["team", "roles", "members", "steward", "proposals"] : ["team", "roles", "members"];
  const guided = createFlow && !draft.hasSavedDefinition;
  const visibleSection = guided ? createStep : (section === "proposals" || section === "steward") && !proposalWorkspace ? "team" : section;
  const reviewSection = visibleSection === "proposals" || visibleSection === "steward";
  const orchestrator = draft.members.find(member => member.rowKey === draft.orchestratorRowKey);
  const orchestratorRole = draft.roles.find(role => role.rowKey === orchestrator?.roleRowKey);
  const sharedOrchestratorRoleMembers = draft.members.filter(member => orchestratorRole &&
    member.roleRowKey === orchestratorRole.rowKey && member.rowKey !== orchestrator?.rowKey)
    .map(member => member.name?.trim() || member.id);
  const memberNames = new Map([...(data.generatedMembers ?? []), ...draft.members].flatMap(member => {
    const id = ResearchIdSchema.safeParse(member.id);
    return id.success ? [[id.data, member.name?.trim() || id.data] as const] : [];
  }));
  const memberIds = [...new Set([...draft.members, ...(data.generatedMembers ?? [])].flatMap(member => {
    const id = ResearchIdSchema.safeParse(member.id);
    return id.success ? [id.data] : [];
  }))];
  const hasUnknownRecipients = draft.roles.some(role => unknownRoleRecipients(role.grants, memberIds).length);
  const draftSpawningRoles = rolesWithSpawnGrant(draft.roles);
  const pendingSpawnRole = draftSpawningRoles.find(role => role === orchestratorRole) ?? draftSpawningRoles[0];
  const orchestratorCannotMessage = orchestratorRole?.grants !== undefined &&
    !orchestratorRole.grants.some(grant => grant.capability === "team.message");
  const issues = locatedIssues(draft, !!packageDirectory, guided && catalog.status === "success" ? catalog.data : undefined);
  // While creating, nobody is told about a step that they have not left yet.
  const told = (step: CreateStep) => !guided || createStep === "review" || leftSteps.has(step);
  const issuesOf = (rowKey: number) => issues.filter(issue => issue.rowKey === rowKey && told(issue.step));
  const busy = save.isPending || restart.isPending || reload.isPending || transferring || cancelCreation.isPending || drafterBusy;
  const canApply = parsed.success && !hasUnknownRecipients && !busy && (!guided || createStep === "review" && !issues.length);
  const submit = () => { setSaved(false); save.mutate(draft); };
  const goTo = (step: CreateStep) => { setLeftSteps(current => new Set([...current, ...stepsLeft(createStep, step)])); setCreateStep(step); };
  const activeGeneratedMembers = data.generatedMembers?.filter(member =>
    data.members.some(state => state.id === member.id && state.agentId !== null)) ?? [];
  const creating = !draft.hasSavedDefinition, entered = creating && (edited || !!pendingDrafter);
  // Another start would leave a finished drafter behind, which could bring its draft back or be adopted by the other swarm. Cancel creation ends it.
  const stopped = busy ? t("editor.busy") : pendingDrafter ? t("editor.drafting") : undefined;
  const entry = (id: string, label: string, icon: string, onPress: () => void, disabled: string | undefined): MenuEntry => ({ id, label, icon, onPress, ...(disabled && { disabled }) });
  const leave = () => cancelCreation.mutate(), loses = entered || edited;
  const openIssue = (issue: LocatedIssue) => {
    if (guided) goTo(issue.step); else setSection(issue.step);
    if (issue.rowKey !== undefined) (issue.step === "roles" ? setOpenRole : setOpenMember)(issue.rowKey);
    else scroll.current?.scrollTo?.({ y: 0, animated: false });
  };
  const menu: MenuEntry[] = [
    ...(surface.layout.compact && openDashboard && data.team ? [{ id: "dashboard", label: t("research.ui.openDashboard"), icon: "Network", onPress: openDashboard }] : []),
    ...(reviewSection ? [] : [
      { ...entry("load", t("editor.loadFile"), "FolderOpen", () => setDialog("load"), stopped), separated: true },
      ...("workspaceId" in target ? [entry("export", t("research.transfer.export"), "Download", () => setDialog("export"), data.file ? stopped : t("editor.noFile"))] : []),
      entry("git", t("research.git.title"), "GitBranch", () => setDialog("git"), stopped),
      entry("reload", t("research.ui.reloadFile"), "RotateCw", () => { if (loses) setDialog("reload"); else reload.mutate(); }, stopped),
      { ...entry("leave", t(creating ? "editor.cancelCreation" : "editor.discard"), creating ? "X" : "Undo2", () => { if (loses) setDialog("leave"); else leave(); }, busy ? t("editor.busy") : undefined), separated: true },
    ]),
  ];
  const result = save.isSuccess ? save.data : undefined;
  const general = issues.filter(issue => issue.step === visibleSection && issue.rowKey === undefined && told(issue.step));
  const emptyRoles = !reviewSection && (!guided || createStep === "review") ? draft.roles.filter(role => !role.promptFiles.length) : [];
  return <View style={{ flex: 1, backgroundColor: kit.page }}>
    {"workspaceId" in target && <PendingLiveSync workspaceId={target.workspaceId} updates={currentLiveUpdates(query)} exclude={pushedKeys} />}
    {liveQueue?.updates.map(update => <LiveSettingsSync key={`${update.agentId}:${update.fingerprint}`} workspaceId={liveQueue.workspaceId} update={update} onSettled={settleLive} />)}
    <EditorHeader title={creating ? t("editor.newSwarm") : data.workspace ?? draft.workspace}
      subtitle={save.isPending ? t("research.applying") : saved ? t("research.saved") : creating ? undefined : t(edited ? "editor.unsaved" : "editor.clean")}
      actions={<>
        {!surface.layout.compact && openDashboard && data.team && <Button label={t("research.ui.openDashboard")} icon="Network" onPress={openDashboard} />}
        {!reviewSection && !guided && <Button kind="primary" label={t("review.apply")} onPress={submit} disabled={!canApply} busy={save.isPending || undefined} />}
        {menu.length > 0 && <MenuIconButton label={t("editor.actions")} entries={menu} />}
      </>}>
      {guided ? <StepHeader current={createStep} left={leftSteps} missing={new Set(issues.map(issue => issue.step))} onSelect={goTo}
        blocked={step => busy || CREATE_STEPS.indexOf(step) > CREATE_STEPS.indexOf(createStep) && drafting} /> : <EditorTabs<typeof section> current={visibleSection as typeof section} onSelect={setSection} tabs={tabs.map(id => ({ id,
        label: t(id === "team" ? "research.ui.general" : id === "roles" ? "research.roles" : id === "members" ? "research.members" : id === "steward" ? "steward.tab" : "proposals.title"),
        ...((id === "roles" || id === "members") && { count: id === "roles" ? draft.roles.length : draft.members.length }),
        ...(id === "steward" && stewardState.data?.change && { waiting: t("steward.pending") }) }))} />}
    </EditorHeader>
    <ScrollView ref={scroll} scrollEventThrottle={100} onScroll={event => { scrolled.current = event?.nativeEvent?.contentOffset?.y ?? 0; dismissTipOnScroll?.(); }} contentContainerStyle={{ ...width, padding: surface.layout.compact ? space.lg : space.xl, gap: space.lg }}>
    {[save.error, restart.error, reload.error, cancelCreation.error].filter(Boolean).map((error, index) => <Notice key={index} tone="danger" text={String(error)} />)}
    {result?.warnings?.map(warning => <Notice key={warning} tone="warning" text={t(`applyWarnings.${warning}`)} />)}
    {!!result?.reloadToolMembers.length && <Notice tone="warning" text={t("permissions.reloadSwarmTools", { members: result.reloadToolMembers.join(", ") })} />}
    {!!result?.staleSessionsArchived?.length && <Notice tone="info" text={t("research.ui.staleSessionsArchived", { ids: result.staleSessionsArchived.join(", ") })} />}
    {data.team && data.workspace && data.team.workspace !== data.workspace && !(save.isSuccess && draft.workspace === data.workspace) && <Notice tone="warning" text={t("research.workspaceRenamed", { old: data.team.workspace, new: data.workspace })} />}
    {data.titleConflicts?.map((pair, index) => <Notice key={index} tone="warning" text={t("research.workspaceTitleConflict", pair)} />)}
    {warnings}
    {data.kernel?.state === "unavailable" && <Card><KernelNotice kernel={data.kernel} color={kit.warning} /></Card>}
    {!!data.team && persisted.query.isError && <Notice tone="warning" text={t("createDraft.restoreError")} detail={String(persisted.query.error)} />}
    {guided && persisted.error && <Notice tone="warning" text={t("createDraft.saveError")} />}
    {guided && (createStep === "members" || createStep === "review") && catalog.status === "error" && <Notice tone="warning" text={t("drafter.catalogWarning")} />}
    {visibleSection === "review" || !guided && !reviewSection ? <IssueList issues={issues} onOpen={openIssue}
      labelOf={issue => t(guided ? `createFlow.steps.${issue.step}` : issue.step === "team" ? "research.ui.general" : issue.step === "roles" ? "research.roles" : "research.members")} />
      : general.length > 0 && <Notice tone="danger" text={general.map(issueText).join("\n")} />}
    {visibleSection === "proposals" && hintPreferences && <SwarmProposals preferences={hintPreferences} />}
    {visibleSection === "steward" && proposalWorkspace && <StewardPanel workspaceId={proposalWorkspace} cwd={data.project.root}
      onOpenAgent={surface.navigation ? agentId => surface.navigation?.openAgent({ agentId }) : undefined} onApplied={stewardApplied} />}
    {visibleSection === "team" && <Card rows>
      <FieldRow plain label={t("research.teamId")} value={draft.id} locked={teamIdEditable ? undefined : t("editor.idLocked")} onChange={id => changeDraft(current => packageDirectory
        ? renameEditorTeam({ ...current, teamIdEditable }, id, true)
        : renameEditorTeam({ ...current, teamIdEditable }, id))} />
      <FieldRow label={t("role.workspace")} value={draft.workspace} locked={!data.workspace && !data.team ? undefined : t("editor.workspaceLocked")} onChange={workspace => setDraft({ ...draft, workspace })} />
      <CardText>
        <View><Text style={{ ...text.body, color: kit.text }}>{t("research.goal")}</Text><Text style={{ ...text.small, color: kit.muted }}>{t("research.goalHint")}</Text></View>
        <Field label={t("research.goal")} value={draft.goal} lines={4} onChange={goal => setDraft({ ...draft, goal })} />
      </CardText>
      {data.file && <CardText>
        <View style={{ flexDirection: "row", alignItems: "center", gap: space.xs }}><Text style={{ ...text.body, color: kit.text }}>{t("research.ui.teamDefinition")}</Text><InfoTip label={t("research.ui.teamDefinition")} text={t("research.ui.fileHint")} colors={kit.raw} /></View>
        <Text selectable style={{ ...text.small, color: kit.muted }}>{data.file}</Text>
      </CardText>}
    </Card>}
    {visibleSection === "team" && guided && <SwarmDrafter initialAgentId={pendingDrafter ?? undefined} target={target} goal={draft.goal} cwd={data.project.root} onPending={setPendingDrafter} onBusyChange={setDrafterBusy} onWaitingForDraft={setWaitingForDraft}
      onOpenAgent={surface.navigation ? agentId => surface.navigation?.openAgent({ agentId }) : undefined}
      loadedRevision={drafterRevision}
      onResult={(proposed, goal, revision) => { setDrafterRevision(revision); changeDraft(current => fillTeamEditorDraft({ ...current, goal: current.goal || goal }, proposed)); }} />}
    {visibleSection === "team" && (guided && draft.commonPromptText !== undefined
      ? <PromptDraft title={t("editor.commonPromptFiles")} pathLabel={t("drafter.commonPath")} textLabel={t("drafter.commonText")} path={draft.commonPromptPath ?? ""} text={draft.commonPromptText}
        onPath={path => changeDraft(current => updateEditorCommonPrompt(current, { path }))} onText={text => changeDraft(current => updateEditorCommonPrompt(current, { text }))}>{storageNotices("commonPromptFiles")}</PromptDraft>
      : <PromptFiles title={t("editor.commonPromptFiles")} label={t("research.commonPrompts")} files={draft.commonPromptFiles} target={target} packageDirectory={packageDirectory} onChange={files => changeDraft(current => updateEditorCommonPrompts(current, files))}>{storageNotices("commonPromptFiles")}</PromptFiles>)}
    {visibleSection === "team" && !!draft.recordFiles?.length && <Section title={t("research.git.record")} count={draft.recordFiles.length} tip={t("research.git.recordsHint")}>
      <Card>
        <Text selectable style={{ ...text.body, color: kit.text }}>{draft.recordFiles.join("\n")}</Text>
        {storageNotices("recordFiles")}
      </Card>
    </Section>}
    {visibleSection === "team" && hintPreferences && <SpawnControls key={proposalWorkspace} preferences={hintPreferences}
      onOpenAgent={surface.navigation ? agentId => surface.navigation?.openAgent({ agentId }) : undefined}
      saved={data.team?.spawnPolicy} rateStatus={data.spawnRateStatus} roles={data.team?.roles ?? []}
      pendingSpawnRole={pendingSpawnRole && (pendingSpawnRole.name || pendingSpawnRole.id)}
      beforeAllowSpawn={sharedOrchestratorRoleMembers.length > 0 ? <>
        <Notice inCard standing tone="warning" text={t("permissions.sharedRoleSpawnWarning", { members: sharedOrchestratorRoleMembers.join(", ") })} />
        {orchestratorRole?.grants === undefined && <Notice inCard standing tone="warning" text={t("permissions.sharedRoleWarning", { members: sharedOrchestratorRoleMembers.join(", ") })} />}
      </> : undefined}
      onAllowSpawn={orchestratorRole && !busy ? () => {
        changeDraft(current => {
          const role = current.roles.find(role => role.rowKey === orchestratorRole.rowKey);
          return role ? updateEditorRole(current, role.rowKey, {
            grants: addRoleGrants(role.grants ?? defaultRoleGrants(true), ["swarm.spawn"]),
          }) : current;
        });
      } : undefined}
      hasMembers={!!data.generatedMembers?.length} memberCount={activeGeneratedMembers.length} />}
    {visibleSection === "team" && proposalWorkspace && data.team && <ConcurrencyControls key={`concurrency:${proposalWorkspace}`}
      workspaceId={proposalWorkspace} saved={data.team.concurrency} status={data.concurrencyStatus} />}
    {visibleSection === "team" && proposalWorkspace && data.team && data.automaticContinue !== undefined &&
      <AutomaticContinue key={`continue:${proposalWorkspace}`} workspaceId={proposalWorkspace} saved={data.automaticContinue} />}
    {visibleSection === "roles" && <RolesSection draft={draft} guided={guided} change={changeDraft} open={openRole} onOpen={setOpenRole} reveal={reveal} orchestratorRole={orchestratorRole} memberIds={memberIds} memberNames={memberNames} target={target} packageDirectory={packageDirectory}
      issues={(role, index) => {
        const paths = storageErrors("roles", index);
        return [...issuesOf(role.rowKey).filter(issue => issue.kind !== "rolePaths" || !paths.length).map(issueText), ...(told("roles") ? paths : [])];
      }} />}
    {visibleSection === "members" && <>
    <MembersSection draft={draft} data={data} guided={guided} busy={busy} providerIcons={providerIcons} change={changeDraft} open={openMember} onOpen={setOpenMember}
      issues={member => issuesOf(member.rowKey).map(issueText)} reveal={reveal}
      backupIssues={index => parsed.error?.issues.flatMap(issue => issue.path[0] === "members" && issue.path[1] === index && issue.path[2] === "backup"
        ? [{ path: issue.path.slice(3), params: "params" in issue ? issue.params as Record<string, unknown> | undefined : undefined }] : []) ?? []}
      reset={{ disabled: restart.isPending || transferring, run: memberId => restart.mutate(memberId) }}
      openAgent={surface.navigation ? agentId => surface.navigation?.openAgent({ agentId }) : undefined} />
    {"workspaceId" in target && data.team && <MemberMigration workspaceId={target.workspaceId}
      sourceOrchestrator={data.team.orchestratorMemberId} specMembers={data.team.members}
      generatedMembers={data.generatedMembers ?? []}
      disabled={save.isPending || transferring || remove.isPending || canonical(serializeTeamEditorDraft(draft).team) !== canonical(data.team)}
      onOpenAgent={surface.navigation ? agentId => surface.navigation?.openAgent({ agentId }) : undefined}
      onMoved={async () => {
        await invalidateTeamQueries(cache);
        await reload.mutateAsync();
        setSection("members");
      }} />}
    {(!!data.generatedMembers?.length || remove.data?.kernel) && <GeneratedMembers data={data} providerIcons={providerIcons} openAgent={surface.navigation ? agentId => surface.navigation?.openAgent({ agentId }) : undefined}
      tip={hintPreferences && activeGeneratedMembers.length > 0 ? guidanceText(hintPreferences, [{ id: "promote", text: t("guidance.promote") }]) : undefined}
      remove={{ busy: remove.isPending, error: remove.error, kernel: remove.data?.kernel, reset: remove.reset, run: remove.mutateAsync }}
      promote={"workspaceId" in target && data.team && <MemberPromotion workspaceId={target.workspaceId}
        members={activeGeneratedMembers}
        disabled={save.isPending || transferring || remove.isPending || canonical(serializeTeamEditorDraft(draft).team) !== canonical(data.team)}
        onPromoted={async () => {
          await invalidateTeamQueries(cache);
          await reload.mutateAsync();
          setSection("members");
        }} />} />}
    </>}
    {emptyRoles.length > 0 && <Notice standing tone="warning" text={emptyRoles.map(role => t("research.emptyRolePrompts", { role: role.name || role.id })).join("\n")} />}
    {orchestratorCannotMessage && (visibleSection === "roles" || visibleSection === "review") && <Notice standing tone="warning" text={t("permissions.orchestratorCannotMessage")} />}
    {duplicateRoleId && visibleSection === "roles" && told("roles") && <Notice tone="danger" text={t("research.ui.duplicateRoleId")} />}
    {guided && createStep === "review" && <Review draft={draft} providerIcons={providerIcons} disabled={busy} onEdit={goTo} />}
    </ScrollView>
    {guided && <StepFooter note={createStep === "review" ? t("createFlow.reviewHint") : undefined} back={createStep === "team" ? undefined : { onPress: () => goTo(CREATE_STEPS[CREATE_STEPS.indexOf(createStep) - 1]!), disabled: busy }}
      next={createStep === "review" ? { label: t("review.apply"), onPress: submit, disabled: !canApply, busy: save.isPending }
        : { label: t("createFlow.next"), onPress: () => goTo(CREATE_STEPS[CREATE_STEPS.indexOf(createStep) + 1]!), disabled: busy || drafting, quiet: createStep === "team" && waitingForDraft }} />}
    {transfers(!!stopped, loses ? t("editor.loseOnLoad") : undefined)}
    <Dialog title={t(dialog === "reload" ? "editor.reloadTitle" : creating ? "editor.cancelTitle" : "editor.discardTitle")} open={dialog === "leave" || dialog === "reload"} onClose={closeDialog} cancel={t("editor.keep")}
      action={{ kind: "danger", label: t(dialog === "reload" ? "research.ui.reloadFile" : creating ? "editor.cancelCreation" : "editor.discard"), disabled: busy, onPress: () => { closeDialog(); if (dialog === "reload") reload.mutate(); else leave(); } }}>
      <Text style={{ ...text.body, color: kit.text }}>{[t(creating ? "editor.loseCreation" : "editor.loseEdits"), ...(pendingDrafter ? [t("editor.loseDrafter")] : [])].join(" ")}</Text>
    </Dialog>
  </View>;
}
