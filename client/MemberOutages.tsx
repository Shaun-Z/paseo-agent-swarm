import type { RpcOutput } from "@getpaseo/plugin";
import { useRpc, useTranslation } from "@getpaseo/plugin/client";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { researchReleaseRpc, type researchReadRpc } from "../shared/research-rpc";
import { useDuration } from "./duration-text";
import { messages } from "./i18n";
import { HintedButton } from "./kit/HintedButton";
import { invalidateTeamQueries } from "./team-cache";

type Outage = NonNullable<RpcOutput<typeof researchReadRpc>["members"][number]["outage"]>;

/** Why a member stopped, since when, and what comes next. */
export function useOutageText() {
  const { t } = useTranslation(messages);
  const duration = useDuration();
  const next = ({ state, reason, retryAfterMs, continues }: Outage) => continues === "sent" ? t("outage.continueSent")
    : continues === "planned" ? (retryAfterMs ? t("outage.continuePlanned", { duration: duration(retryAfterMs) }) : t("outage.continueNow"))
    : state === "probing" ? t("outage.probing")
    : retryAfterMs !== undefined ? t("outage.retry", { duration: duration(retryAfterMs) })
    : t(reason === "signed_out" ? "outage.signIn" : "outage.noTime");
  return (outage: Outage, member: string) => ({
    title: t(outage.state === "probing" ? "outage.stopped" : "outage.cannotWork", { member, reason: t(`outage.reason.${outage.reason}`) }),
    detail: [t("outage.since", { duration: duration(outage.forMs) }), next(outage), ...(outage.waiting ? [t("outage.waiting", { count: outage.waiting })] : [])].join(" · "),
    refused: outage.refusal === undefined ? undefined : t("outage.refused", { error: outage.refusal }),
    lastKnown: outage.lastKnown ? t("outage.lastKnown") : undefined,
  });
}

/** Tries a member that stopped now. One request at a time for the whole list. */
export function useRelease(workspaceId: string) {
  const release = useRpc(researchReleaseRpc);
  const cache = useQueryClient();
  return useMutation({ mutationFn: (memberId: string) => release({ workspaceId, memberId }), onSuccess: () => invalidateTeamQueries(cache) });
}

export const canTryAgain = (outage: Outage | undefined) => !!outage && (outage.state === "unavailable" || !!outage.canContinue) && !outage.lastKnown;

export function TryAgainButton({ outage, member, disabled, onPress }: { outage: Outage; member: string; disabled: boolean; onPress(): void }) {
  const { t } = useTranslation(messages);
  return <HintedButton label={t("outage.tryAgain")} subject={member} icon="RotateCw" disabled={disabled} onPress={onPress}
    hint={t(outage.reason === "content_refused" ? "outage.tryAgainMessage" : "outage.tryAgainHint")} />;
}
