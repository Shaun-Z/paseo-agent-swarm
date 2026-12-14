import type { RpcOutput } from "@getpaseo/plugin";
import type { PluginWorkspacePanelProps } from "@getpaseo/plugin/client";
import { useRpc, useTranslation } from "@getpaseo/plugin/client";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Text, View } from "react-native";
import { durationParts } from "../shared/member-outage";
import { researchReleaseRpc, type researchReadRpc } from "../shared/research-rpc";
import { messages } from "./i18n";
import { InfoTip } from "./InfoTip";
import { invalidateTeamQueries } from "./team-cache";
import { TeamAction } from "./TeamControls";

type Members = RpcOutput<typeof researchReadRpc>["members"];
type Outage = NonNullable<Members[number]["outage"]>;

/** Members that stopped after an error: why, when they can probably work again, and a button to try them now. */
export function MemberOutages({ workspaceId, members, nameOf, unreadable, colors }: {
  workspaceId: string; members: Members; nameOf: (memberId: string) => string; unreadable?: string;
  colors: PluginWorkspacePanelProps["theme"]["colors"];
}) {
  const { t } = useTranslation(messages);
  const release = useRpc(researchReleaseRpc);
  const cache = useQueryClient();
  const again = useMutation({ mutationFn: (memberId: string) => release({ workspaceId, memberId }), onSuccess: () => invalidateTeamQueries(cache) });
  const out = members.filter((member): member is typeof member & { outage: Outage } => !!member.outage);
  if (!out.length && !unreadable) return null;

  const duration = (ms: number) => {
    const { hours, minutes } = durationParts(ms);
    return [...(hours ? [t("outage.hours", { hours })] : []), ...(minutes ? [t("outage.minutes", { minutes })] : [])].join(" ");
  };
  const next = ({ state, reason, retryAfterMs, continues }: Outage) => continues === "sent" ? t("outage.continueSent")
    : continues === "planned" ? (retryAfterMs ? t("outage.continuePlanned", { duration: duration(retryAfterMs) }) : t("outage.continueNow"))
    : state === "probing" ? t("outage.probing")
    : retryAfterMs !== undefined ? t("outage.retry", { duration: duration(retryAfterMs) })
    : t(reason === "signed_out" ? "outage.signIn" : "outage.noTime");
  return <View testID="member-outages" style={{ gap: 8, borderWidth: 1, borderColor: colors.statusWarning, borderRadius: 8, padding: 12 }}>
    {unreadable && <Text accessibilityRole="alert" style={{ color: colors.statusWarning, fontSize: 12 }}>{t("outage.unreadable", { path: unreadable })}</Text>}
    {out.map(({ id, outage }) => <View key={id} style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 8 }}>
      <View style={{ flex: 1, minWidth: 180, gap: 2 }}>
        <Text accessibilityRole="alert" style={{ color: colors.statusWarning, fontWeight: "600", fontSize: 12 }}>
          {t(outage.state === "probing" ? "outage.stopped" : "outage.cannotWork", { member: nameOf(id), reason: t(`outage.reason.${outage.reason}`) })}
        </Text>
        <Text style={{ color: colors.foregroundMuted, fontSize: 12 }}>{[t("outage.since", { duration: duration(outage.forMs) }), next(outage),
          ...(outage.waiting ? [t("outage.waiting", { count: outage.waiting })] : [])].join(" · ")}</Text>
        {outage.refusal !== undefined && <Text accessibilityRole="alert" style={{ color: colors.statusDanger, fontSize: 12 }}>{t("outage.refused", { error: outage.refusal })}</Text>}
        {outage.lastKnown && <Text style={{ color: colors.foregroundMuted, fontSize: 12 }}>{t("outage.lastKnown")}</Text>}
      </View>
      {outage.state === "unavailable" && !outage.lastKnown && <View style={{ flexDirection: "row", alignItems: "center", gap: 4 }}>
        <TeamAction label={t("outage.tryAgain")} icon="RotateCw" colors={colors} disabled={again.isPending} onPress={() => again.mutate(id)} />
        <InfoTip label={t("outage.tryAgain")} text={t(outage.reason === "content_refused" ? "outage.tryAgainMessage" : "outage.tryAgainHint")} colors={colors} />
      </View>}
    </View>)}
    {again.isError && <Text accessibilityRole="alert" style={{ color: colors.statusDanger, fontSize: 12 }}>{String(again.error)}</Text>}
  </View>;
}
