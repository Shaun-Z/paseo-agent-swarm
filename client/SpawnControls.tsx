import { useRpc, useTranslation } from "@getpaseo/plugin/client";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useState, type ReactNode } from "react";
import { Text, View } from "react-native";
import { researchSpawnPolicyRpc, researchStopGeneratedRpc } from "../shared/research-rpc";
import { generatedLimit } from "../shared/generated-profiles";
import { SpawnPolicySchema, SpawnProviderSchema, SpawnRateSchema, type SpawnPolicy, type SpawnRateStatus } from "../shared/spawn-policy";
import { rolesWithSpawnGrant } from "../shared/swarm-grants";
import type { ResearchTeam } from "../shared/research-team";
import { canonical } from "../shared/research-team";
import { LimitActions } from "./editor/LimitActions";
import { GuidanceTip, guidanceText, type HintPreferences } from "./GuidanceTip";
import { messages } from "./i18n";
import { KernelStopNotice } from "./KernelStopNotice";
import { Button } from "./kit/controls";
import { Dialog } from "./kit/Dialog";
import { Card, Notice, Section, SwitchRow } from "./kit/layout";
import { CardText, FieldRow } from "./kit/rows";
import { space, type, useKit } from "./kit/theme";
import { invalidateTeamQueries } from "./team-cache";
const rateFields = { windowMinutes: "spawn.rateWindowMinutes", maxSpawns: "spawn.rateMaxSpawns" } as const;
const limitKeys = {
  claude: "generatedMembers.limitClaude", opencode: "generatedMembers.limitOpencode",
  pi: "generatedMembers.limitPi", codex: "generatedMembers.limitCodex", agy: "generatedMembers.limitAgy",
  unsupported: "generatedMembers.limitUnsupported",
} as const;

export function SpawnControls({ preferences, saved, rateStatus, hasMembers, memberCount = 0, roles, pendingSpawnRole, beforeAllowSpawn, onAllowSpawn, onOpenAgent }: {
  preferences: HintPreferences; saved?: SpawnPolicy; rateStatus?: SpawnRateStatus; hasMembers: boolean; /** How many generated members Stop all ends. */ memberCount?: number; roles: ResearchTeam["roles"];
  pendingSpawnRole?: string; beforeAllowSpawn?: ReactNode; onAllowSpawn?: () => void;
  onOpenAgent?: (agentId: string) => void;
}) {
  const { t } = useTranslation(messages), { colors } = useKit();
  const { workspaceId } = preferences;
  const update = useRpc(researchSpawnPolicyRpc);
  const stop = useRpc(researchStopGeneratedRpc);
  const cache = useQueryClient();
  const policy = saved ?? SpawnPolicySchema.parse({});
  const [draft, setDraft] = useState<SpawnPolicy | null>(null);
  const [stopping, setStopping] = useState(false);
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
  const small = { ...type.small, color: colors.muted };
  const changed = !!draft && canonical(draft) !== canonical(policy);
  return <Section title={t("spawn.policy")} tip={guidanceText(preferences, [
    { id: "spawn-grant", text: t("guidance.spawnGrant") },
    { id: "spawn-roles", text: roleHint },
  ])}>
    <Card rows>
      <CardText><Text style={small}>{t("spawn.about")}</Text><Text style={small}>{t("limits.ownSave")}</Text></CardText>
      {policy.autoApprove && !spawningRoles.length && <CardText>
        {pendingSpawnRole
          ? <Notice inCard standing tone="warning" text={t("permissions.applySpawn", { role: pendingSpawnRole })} />
          : <>
            <Notice inCard standing tone="info" text={t("guidance.autoWithoutSpawn")} />
            {beforeAllowSpawn}
            {onAllowSpawn && <View style={{ flexDirection: "row" }}><Button wrap label={t("permissions.allowOrchestratorSpawn")} onPress={onAllowSpawn} disabled={busy} /></View>}
          </>}
      </CardText>}
      <SwitchRow label={t("spawn.auto")} disabled={busy} value={current.autoApprove} onValueChange={autoApprove => setDraft({ ...current, autoApprove })}
        beside={!policy.autoApprove && spawningRoles.length > 0 && <GuidanceTip preferences={preferences} colors={colors.raw} label={t("spawn.auto")}
          hints={[{ id: "manual-spawn", text: t("guidance.manualSpawn") }]} />} />
      {(["maxGeneratedMembers", "maxDepth"] as const).map(key => <FieldRow key={key} number label={t(`spawn.${key}`)} disabled={busy} value={String(current[key])} onChange={text => {
        if (/^\d{0,6}$/.test(text)) setDraft({ ...current, [key]: Number(text) });
      }} />)}
      <SwitchRow label={t("spawn.rateEnabled")} disabled={busy} value={!!rate} onValueChange={enableRate} />
      {rate && (["windowMinutes", "maxSpawns"] as const).map(key => <FieldRow key={key} number label={t(rateFields[key])} disabled={busy} value={String(rate[key])} onChange={text => {
        if (/^\d{0,4}$/.test(text)) setDraft({ ...current, rate: { ...rate, [key]: Number(text) } });
      }} />)}
      {rate && (!rateValid || rateStatus) && <CardText>
        {!rateValid && <Notice inCard tone="danger" text={t("spawn.rateInvalid")} />}
        {rateStatus && <Text style={small}>{t("spawn.rateUsage", rateStatus)}</Text>}
      </CardText>}
    </Card>
    <Text style={{ ...small, paddingHorizontal: space.xs, paddingTop: space.sm }}>{t("spawn.providers")}</Text>
    <Card rows>
      {SpawnProviderSchema.options.map(provider => {
        const checked = current.allowedProviders.includes(provider);
        return <View key={provider}>
          <SwitchRow label={provider} value={checked} disabled={busy} onValueChange={() => {
            if (checked) setDraft({ ...current, allowedProviders: current.allowedProviders.filter(entry => entry !== provider) });
            else setConfirmingProvider(provider);
          }} />
          {confirmingProvider === provider && <CardText><Notice inCard tone="warning" text={`${t("spawn.warning")} ${t(limitKeys[generatedLimit(provider)])}`} action={<View style={{ flexDirection: "row", flexWrap: "wrap", gap: space.sm }}>
            <Button label={t("review.cancel")} onPress={() => setConfirmingProvider(undefined)} />
            <Button label={t("spawn.enable", { provider })} onPress={() => {
              setDraft({ ...current, allowedProviders: [...current.allowedProviders, provider] });
              setConfirmingProvider(undefined);
            }} />
          </View>} /></CardText>}
        </View>;
      })}
    </Card>
    {changed && <LimitActions save={t("spawn.save")} disabled={busy || !rateValid || !!confirmingProvider} busy={save.isPending} onSave={() => save.mutate()} onUndo={() => { setDraft(null); setConfirmingProvider(undefined); save.reset(); }} />}
    {save.error && <Notice tone="danger" text={String(save.error)} />}
    <View style={{ flexDirection: "row", paddingVertical: space.sm }}><Button warns label={t("spawn.stopAll")} disabled={busy || (!hasMembers && !policy.autoApprove)} onPress={() => { stopAll.reset(); setStopping(true); }} /></View>
    {!!stopAll.data?.failed.length && <Notice tone="danger" text={t("spawn.stopFailed", { members: stopAll.data.failed.join(", ") })} />}
    {stopAll.data?.kernel && <Card><KernelStopNotice stop={stopAll.data.kernel} colors={{ ...colors.raw, foregroundMuted: colors.muted, statusWarning: colors.warning }} onOpenAgent={onOpenAgent} /></Card>}
    {stopAll.error && <Notice tone="danger" text={String(stopAll.error)} />}
    <Dialog title={t("spawn.stopAllTitle")} open={stopping} onClose={() => setStopping(false)} cancel={t("review.cancel")}
      action={{ kind: "danger", label: t("spawn.stopAll"), disabled: busy, onPress: () => { setStopping(false); stopAll.mutate(); } }}>
      <Text style={{ ...type.body, color: colors.text }}>{memberCount ? t("spawn.stopAllBody", { count: memberCount }) : t("spawn.stopAllNone")} {t("spawn.stopAllOff")}</Text>
    </Dialog>
  </Section>;
}
