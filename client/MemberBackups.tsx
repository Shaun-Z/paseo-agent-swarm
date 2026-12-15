import { failureDue } from "../shared/backup-decision";
import type { RpcOutput } from "@getpaseo/plugin";
import type { PluginWorkspacePanelProps } from "@getpaseo/plugin/client";
import { useRpc, useTranslation } from "@getpaseo/plugin/client";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Text, View } from "react-native";
import { researchBackupMoveRpc, type researchReadRpc } from "../shared/research-rpc";
import type { Member } from "../shared/research-team";
import { useDuration } from "./duration-text";
import { messages } from "./i18n";
import { InfoTip } from "./InfoTip";
import { invalidateTeamQueries } from "./team-cache";
import { TeamAction } from "./TeamControls";

type State = RpcOutput<typeof researchReadRpc>["members"][number];
type Colors = PluginWorkspacePanelProps["theme"]["colors"];
type Shared = { workspaceId: string; kernel: boolean; colors: Colors };

/** The launch that the member's session should have now. */
export const launchInUse = (member: Pick<Member, "launchSnapshot" | "backup">, state?: State) =>
  state?.onBackup && member.backup ? member.backup.launch : member.launchSnapshot;
const launchName = ({ provider, model, modeId }: Member["launchSnapshot"]) => `${provider} / ${model}${modeId ? ` · ${modeId}` : ""}`;

/** Which launch one member uses, and the button that moves it to the other one. */
export function BackupControl({ workspaceId, member, name, state, kernel, colors }: Shared & { member: Member; name?: string; state: State }) {
  const { t } = useTranslation(messages);
  const duration = useDuration();
  const move = useRpc(researchBackupMoveRpc);
  const cache = useQueryClient();
  const { onBackup, moving, agentId } = state;
  const to = onBackup ? "primary" as const : "backup" as const;
  const target = to === "backup" && member.backup ? member.backup.launch : member.launchSnapshot;
  // The session and the launch are those that the user sees now. If one of them is another one by then, the plugin refuses.
  const start = useMutation({ mutationFn: (confirmed: boolean) => move({ workspaceId, memberId: member.id, to, agentId: agentId!, launch: target, ...(confirmed && { confirmed }) }),
    onSettled: () => invalidateTeamQueries(cache) });
  if (!member.backup) return null;
  const answer = start.isPending ? undefined : start.data;
  const small = { color: colors.foregroundMuted, fontSize: 12 } as const;
  const label = t(to === "backup" ? "backup.switch" : "backup.back");
  const primary = onBackup?.retryAfterMs === 0 ? t("backup.primaryReady")
    : !onBackup?.reason ? onBackup?.retryAfterMs !== undefined ? t("backup.primaryQuota", { duration: duration(onBackup.retryAfterMs) }) : undefined
    : onBackup.reason === "signed_out" || onBackup.reason === "runtime_lost" ? t("backup.primaryCheck", { reason: t(`outage.reason.${onBackup.reason}`) })
    : onBackup.retryAfterMs !== undefined ? t("backup.primaryLater", { reason: t(`outage.reason.${onBackup.reason}`), duration: duration(onBackup.retryAfterMs) })
    : t("backup.primaryUnknown", { reason: t(`outage.reason.${onBackup.reason}`) });
  const { outage } = state;
  // Only where the plugin would switch by itself otherwise.
  const waitsForPrimary = !kernel && !onBackup && !state.conditionsNotApplied && outage?.asked && failureDue({ reason: outage.reason, since: 0 }, member.backup.when, 0) !== undefined;
  return <View testID={`member-backup-${member.id}`} style={{ gap: 4 }}>
    <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 8 }}>
      <View style={{ flex: 1, minWidth: 180, gap: 2 }}>
        {name && <Text style={{ color: colors.foreground, fontWeight: "600", fontSize: 12 }}>{name}</Text>}
        {onBackup ? <Text style={{ color: colors.statusWarning, fontSize: 12 }}>{t("backup.on", { launch: launchName(member.backup.launch) })}</Text>
          : <Text style={small}>{t("backup.available", { launch: launchName(member.backup.launch) })}</Text>}
        {primary && <Text style={small}>{primary}</Text>}
        {waitsForPrimary && <Text style={small}>{t("backup.askedPrimary")}</Text>}
        {moving && <Text style={small}>{t("backup.moving")}</Text>}
        {state.conditionsNotApplied && <Text style={{ color: colors.statusWarning, fontSize: 12 }}>{t("backup.notApplied")}</Text>}
        {kernel && <Text style={small}>{t("backup.refusal.kernel")}</Text>}
      </View>
      {!kernel && !moving && agentId && <View style={{ flexDirection: "row", alignItems: "center", gap: 4 }}>
        <TeamAction label={label} icon="ArrowLeftRight" colors={colors} disabled={start.isPending} onPress={() => start.mutate(false)} />
        <InfoTip label={label} text={t("backup.moveHint", { launch: launchName(target) })} colors={colors} />
      </View>}
    </View>
    {answer?.status === "confirm" && <View style={{ gap: 6 }}>
      <Text accessibilityRole="alert" style={{ color: colors.statusWarning, fontSize: 12 }}>
        {answer.reason ? t("backup.confirmOut", { provider: answer.provider, reason: t(`outage.reason.${answer.reason}`) })
          : t("backup.confirmLow", { provider: answer.provider, percent: answer.percentLeft ?? 0 })}
        {answer.retryAfterMs ? ` ${t("outage.retry", { duration: duration(answer.retryAfterMs) })}` : ""}
      </Text>
      <View style={{ flexDirection: "row", gap: 8 }}>
        <TeamAction label={t("backup.confirm")} icon="ArrowLeftRight" colors={colors} onPress={() => start.mutate(true)} />
        <TeamAction label={t("review.cancel")} icon="X" colors={colors} onPress={() => start.reset()} />
      </View>
    </View>}
    {answer?.status === "refused" && !(kernel && answer.reason === "kernel") &&
      <Text accessibilityRole="alert" style={{ color: colors.statusWarning, fontSize: 12 }}>{t(`backup.refusal.${answer.reason}`)}</Text>}
    {answer?.status === "moved" && !!answer.unhandled &&
      <Text accessibilityRole="alert" style={{ color: colors.statusWarning, fontSize: 12 }}>{t("backup.unhandled", { count: answer.unhandled })}</Text>}
    {start.isError && <Text accessibilityRole="alert" style={{ color: colors.statusDanger, fontSize: 12 }}>{String(start.error)}</Text>}
  </View>;
}

/** Members for which the other launch matters now: they work on their backup, are moving, or cannot work and have one. */
export function MemberBackups({ members, states, nameOf, ...shared }: Shared & {
  members: readonly Member[]; states: ReadonlyMap<string, State>; nameOf: (memberId: string) => string;
}) {
  const shown = members.flatMap(member => {
    const state = states.get(member.id);
    return member.backup && state && (state.onBackup || state.moving || state.outage) ? [{ member, state }] : [];
  });
  if (!shown.length) return null;
  return <View testID="member-backups" style={{ gap: 8, borderWidth: 1, borderColor: shared.colors.border, borderRadius: 8, padding: 12 }}>
    {shown.map(({ member, state }) => <BackupControl key={member.id} member={member} state={state} name={nameOf(member.id)} {...shared} />)}
  </View>;
}
