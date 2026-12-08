import type { PluginWorkspacePanelProps } from "@getpaseo/plugin/client";
import { useRpc, useTranslation } from "@getpaseo/plugin/client";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useState, type ReactNode } from "react";
import { Pressable, Switch, Text, TextInput, View } from "react-native";
import type { z } from "zod";
import { researchSpawnApprovalRpc, researchSpawnPolicyRpc, researchStopGeneratedRpc } from "../shared/research-rpc";
import { generatedLimit, requiresGeneratedAcknowledgement } from "../shared/generated-profiles";
import { SpawnPolicySchema, SpawnProviderSchema, SpawnRateSchema, type SpawnPolicy, type SpawnRateStatus } from "../shared/spawn-policy";
import { rolesWithSpawnGrant } from "../shared/swarm-grants";
import type { ResearchTeam } from "../shared/research-team";
import type { SpawnProposalViewSchema } from "../shared/swarm-spawn";
import { messages } from "./i18n";
import { invalidateTeamQueries } from "./team-cache";
import { TeamAction } from "./TeamControls";
import { GuidanceTip, type HintPreferences } from "./GuidanceTip";
import { InfoTip } from "./InfoTip";

type Colors = PluginWorkspacePanelProps["theme"]["colors"];
const rateFields = { windowMinutes: "spawn.rateWindowMinutes", maxSpawns: "spawn.rateMaxSpawns" } as const;
const limitKeys = {
  claude: "generatedMembers.limitClaude", opencode: "generatedMembers.limitOpencode",
  pi: "generatedMembers.limitPi", codex: "generatedMembers.limitCodex", agy: "generatedMembers.limitAgy",
  unsupported: "generatedMembers.limitUnsupported",
} as const;

export function SpawnControls({ preferences, saved, rateStatus, hasMembers, roles, colors, pendingSpawnRole, beforeAllowSpawn, onAllowSpawn }: {
  preferences: HintPreferences; saved?: SpawnPolicy; rateStatus?: SpawnRateStatus; hasMembers: boolean; roles: ResearchTeam["roles"]; colors: Colors;
  pendingSpawnRole?: string; beforeAllowSpawn?: ReactNode; onAllowSpawn?: () => void;
}) {
  const { t } = useTranslation(messages);
  const { workspaceId } = preferences;
  const update = useRpc(researchSpawnPolicyRpc);
  const stop = useRpc(researchStopGeneratedRpc);
  const cache = useQueryClient();
  const policy = saved ?? SpawnPolicySchema.parse({});
  const [draft, setDraft] = useState<SpawnPolicy | null>(null);
  const [confirmingProvider, setConfirmingProvider] = useState<SpawnPolicy["allowedProviders"][number]>();
  const current = draft ?? policy;
  const rate = current.rate;
  const rateValid = !rate || SpawnRateSchema.safeParse(rate).success;
  const enableRate = (enabled: boolean) => {
    const { rate: previous, ...withoutRate } = current;
    setDraft(enabled ? { ...withoutRate, rate: previous ?? policy.rate ?? { windowMinutes: 60, maxSpawns: 6 } } : withoutRate);
  };
  const spawningRoles = rolesWithSpawnGrant(roles);
  const roleHint = spawningRoles.length
    ? t("guidance.spawnRoles", { roles: spawningRoles.map(role => `${role.name} (${role.id})`).join(", ") })
    : t("guidance.noSpawnRoles");
  const save = useMutation({
    mutationFn: () => update({ workspaceId, policy: current }),
    onSuccess: async () => { await invalidateTeamQueries(cache); setDraft(null); },
  });
  const stopAll = useMutation({
    mutationFn: () => stop({ workspaceId }),
    onSuccess: async () => { setDraft(null); setConfirmingProvider(undefined); await invalidateTeamQueries(cache); },
  });
  const busy = save.isPending || stopAll.isPending;
  return <View style={{ padding: 14, gap: 10, borderColor: colors.border, borderWidth: 1, borderRadius: 10 }}>
    <View style={{ flexDirection: "row", alignItems: "center", gap: 4, flexWrap: "wrap" }}>
      <Text style={{ color: colors.foreground, fontWeight: "600" }}>{t("spawn.policy")}</Text>
      <GuidanceTip preferences={preferences} colors={colors} label={t("spawn.policy")} hints={[
        { id: "spawn-grant", text: t("guidance.spawnGrant") },
        { id: "spawn-roles", text: roleHint },
      ]} />
    </View>
    {policy.autoApprove && !spawningRoles.length && <View style={{ gap: 4 }}>
      {pendingSpawnRole
        ? <Text style={{ color: colors.statusWarning }}>{t("permissions.applySpawn", { role: pendingSpawnRole })}</Text>
        : <>
          <Text style={{ color: colors.statusWarning }}>{t("guidance.autoWithoutSpawn")}</Text>
          {beforeAllowSpawn}
          {onAllowSpawn && <TeamAction label={t("permissions.allowOrchestratorSpawn")} icon="Plus"
            onPress={onAllowSpawn} disabled={busy} colors={colors} />}
        </>}
    </View>}
    <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
      <Switch accessibilityLabel={t("spawn.auto")} disabled={busy} value={current.autoApprove} onValueChange={autoApprove => setDraft({ ...current, autoApprove })} />
      <Text style={{ color: colors.foreground }}>{t("spawn.auto")}</Text>
      {!policy.autoApprove && spawningRoles.length > 0 && <GuidanceTip preferences={preferences} colors={colors} label={t("spawn.auto")}
        hints={[{ id: "manual-spawn", text: t("guidance.manualSpawn") }]} />}
    </View>
    {(["maxGeneratedMembers", "maxDepth"] as const).map(key => <View key={key} style={{ gap: 4 }}>
      <Text style={{ color: colors.foreground }}>{t(`spawn.${key}`)}</Text>
      <TextInput accessibilityLabel={t(`spawn.${key}`)} keyboardType="number-pad" editable={!busy}
        value={String(current[key])} onChangeText={text => {
          if (/^\d{0,6}$/.test(text)) setDraft({ ...current, [key]: Number(text) });
        }} style={{ color: colors.foreground, borderColor: colors.border, borderWidth: 1, borderRadius: 6, padding: 8 }} />
    </View>)}
    <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
      <Switch accessibilityLabel={t("spawn.rateEnabled")} disabled={busy} value={!!rate} onValueChange={enableRate} />
      <Text style={{ color: colors.foreground }}>{t("spawn.rateEnabled")}</Text>
    </View>
    {rate && <View style={{ gap: 6 }}>
      {(["windowMinutes", "maxSpawns"] as const).map(key => <View key={key} style={{ gap: 4 }}>
        <Text style={{ color: colors.foreground }}>{t(rateFields[key])}</Text>
        <TextInput accessibilityLabel={t(rateFields[key])} keyboardType="number-pad" editable={!busy}
          value={String(rate[key])} onChangeText={text => {
            if (/^\d{0,4}$/.test(text)) setDraft({ ...current, rate: { ...rate, [key]: Number(text) } });
          }} style={{ color: colors.foreground, borderColor: colors.border, borderWidth: 1, borderRadius: 6, padding: 8 }} />
      </View>)}
      {!rateValid && <Text accessibilityRole="alert" style={{ color: colors.statusDanger }}>{t("spawn.rateInvalid")}</Text>}
      {rateStatus && <Text style={{ color: colors.foregroundMuted }}>{t("spawn.rateUsage", rateStatus)}</Text>}
    </View>}
    <Text style={{ color: colors.foreground }}>{t("spawn.providers")}</Text>
    <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 10 }}>
      {SpawnProviderSchema.options.map(provider => {
        const checked = current.allowedProviders.includes(provider);
        return <Pressable key={provider} accessibilityRole="checkbox" accessibilityState={{ checked, disabled: busy }} disabled={busy} onPress={() => {
          if (checked) setDraft({ ...current, allowedProviders: current.allowedProviders.filter(entry => entry !== provider) });
          else setConfirmingProvider(provider);
        }} style={{ borderWidth: 1, borderColor: checked ? colors.accent : colors.border, borderRadius: 6, padding: 8 }}>
          <Text style={{ color: checked ? colors.accent : colors.foreground }}>{provider}</Text>
        </Pressable>;
      })}
    </View>
    {confirmingProvider && <View style={{ gap: 6 }}>
      <Text style={{ color: colors.statusWarning }}>{t("spawn.warning")} {t(limitKeys[generatedLimit(confirmingProvider)])}</Text>
      <View style={{ flexDirection: "row", gap: 8 }}>
        <TeamAction colors={colors} label={t("review.cancel")} icon="X" onPress={() => setConfirmingProvider(undefined)} />
        <TeamAction colors={colors} label={t("spawn.enable", { provider: confirmingProvider })} icon="Check" onPress={() => {
          setDraft({ ...current, allowedProviders: [...current.allowedProviders, confirmingProvider] });
          setConfirmingProvider(undefined);
        }} />
      </View>
    </View>}
    <View style={{ flexDirection: "row", gap: 8 }}>
      <TeamAction colors={colors} label={t("spawn.save")} icon="Check" disabled={busy || !draft || !rateValid || !!confirmingProvider} onPress={() => save.mutate()} />
      <TeamAction colors={colors} label={t("spawn.stopAll")} icon="Square" danger disabled={busy || (!hasMembers && !policy.autoApprove)} onPress={() => stopAll.mutate()} />
    </View>
    {!!stopAll.data?.failed.length && <Text style={{ color: colors.statusDanger }}>{t("spawn.stopFailed", { members: stopAll.data.failed.join(", ") })}</Text>}
    {(save.error || stopAll.error) && <Text style={{ color: colors.statusDanger }}>{String(save.error ?? stopAll.error)}</Text>}
  </View>;
}

export function SpawnProposal({ record, workspaceId, colors }: {
  record: z.infer<typeof SpawnProposalViewSchema>; workspaceId: string; colors: Colors;
}) {
  const { t } = useTranslation(messages);
  const approve = useRpc(researchSpawnApprovalRpc);
  const cache = useQueryClient();
  const [acknowledged, setAcknowledged] = useState(false);
  const [promptExpanded, setPromptExpanded] = useState(false);
  const { request, parent, status } = record;
  const promptLabel = t(promptExpanded ? "proposals.hidePrompt" : "proposals.showPrompt");
  const { provider, model } = request.launchSnapshot;
  const requiresAck = requiresGeneratedAcknowledgement(provider);
  const review = useMutation({
    mutationFn: () => approve({ workspaceId, proposalId: record.proposalId, proposalHash: record.proposalHash,
      ...(requiresAck && acknowledged ? { acknowledgements: { [request.memberId]: true } } : {}) }),
    onSuccess: () => invalidateTeamQueries(cache),
  });
  return <View style={{ borderWidth: 1, borderColor: colors.border, borderRadius: 10, padding: 12, gap: 8 }}>
    <Text style={{ color: colors.foreground, fontWeight: "600" }}>{t("spawn.proposal", { member: request.name ?? request.memberId })}</Text>
    <Text style={{ color: colors.foregroundMuted }}>{t("spawn.parent", { parent: parent.memberId, depth: parent.depth })}</Text>
    <View style={{ flexDirection: "row", gap: 4, alignItems: "center" }}>
      <Text selectable style={{ color: colors.foreground, flexShrink: 1 }}>{[ `${provider}/${model}`, request.launchSnapshot.modeId, request.launchSnapshot.thinkingOptionId ].filter(Boolean).join(" · ")}</Text>
      {!(status === "pending" && requiresAck) && <InfoTip label={provider} text={t(limitKeys[generatedLimit(provider)])} colors={colors} />}
    </View>
    <Text selectable style={{ color: colors.foreground }}>{request.role.name} ({request.role.id})</Text>
    {status === "pending" && <Pressable accessibilityRole="button" accessibilityLabel={promptLabel}
      accessibilityState={{ expanded: promptExpanded }} onPress={() => setPromptExpanded(expanded => !expanded)}>
      <Text style={{ color: colors.accent }}>{promptLabel}</Text>
    </Pressable>}
    {(status !== "pending" || promptExpanded) && <Text selectable style={{ color: colors.foregroundMuted }}>{request.role.promptBody}</Text>}
    {request.role.grants.map((grant, index) => <Text key={index} selectable style={{ color: colors.foregroundMuted }}>
      {grant.capability}{"scope" in grant && grant.scope ? ` · ${Array.isArray(grant.scope) ? grant.scope.join(", ") : grant.scope}` : ""}
    </Text>)}
    {record.reasons.map(reason => <Text key={reason} style={{ color: colors.statusWarning }}>{t(`spawn.${reason}Reason`)}</Text>)}
    {status === "pending" && requiresAck && <Text style={{ color: colors.foregroundMuted }}>{t(limitKeys[generatedLimit(provider)])}</Text>}
    {status === "pending" && <>
      {requiresAck && <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
        <Switch accessibilityLabel={t("spawn.acknowledge")} value={acknowledged} onValueChange={setAcknowledged} />
        <Text style={{ color: colors.foreground }}>{t("spawn.acknowledge")}</Text>
      </View>}
      <TeamAction colors={colors} label={t("generatedMembers.approve")} icon="Check" disabled={review.isPending || (requiresAck && !acknowledged)} onPress={() => review.mutate()} />
    </>}
    {status === "approved" && <Text style={{ color: colors.foreground }}>{t("generatedMembers.approved")}</Text>}
    {status === "superseded" && <Text style={{ color: colors.foregroundMuted }}>{t("spawn.superseded")}</Text>}
    {status === "unavailable" && <Text style={{ color: colors.statusWarning }}>{t("spawn.unavailable")}</Text>}
    {review.error && <Text style={{ color: colors.statusDanger }}>{String(review.error)}</Text>}
  </View>;
}
