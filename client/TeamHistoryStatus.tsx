import { useTranslation } from "@getpaseo/plugin/client";
import { messages } from "./i18n";
import { Button } from "./kit/controls";
import { Notice } from "./kit/layout";
import type { useTeamHistory } from "./useTeamHistory";

/** Which sessions could not be read, so that nobody takes the shown messages for all of them. */
export function TeamHistoryStatus({ history, nameOf }: { history: ReturnType<typeof useTeamHistory>; nameOf(memberId: string): string }) {
  const { t } = useTranslation(messages);
  const unavailable = [...new Set(history.unavailable.map(({ memberId }) => nameOf(memberId)))].join(", ");
  return <>
    {history.unavailable.length > 0 && <Notice tone="info" text={t("research.history.unavailable", { count: history.unavailable.length, members: unavailable })} />}
    {history.liveErrors.map(({ agentId, memberId, error }, index) => <Notice key={agentId} tone="danger" text={`${nameOf(memberId)}: ${error}`}
      action={index === history.liveErrors.length - 1 && <Button label={t("research.retryMessages")} onPress={history.retry} />} />)}
  </>;
}
