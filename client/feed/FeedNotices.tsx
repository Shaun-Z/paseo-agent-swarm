import { useTranslation } from "@getpaseo/plugin/client";
import { useContext } from "react";
import { ScrollView } from "react-native";
import type { TeamHistoryStatus as Status } from "../TeamHistoryStatus";
import { messages } from "../i18n";
import { KernelPanelLink, useKernelNotice } from "../KernelNotice";
import { Button } from "../kit/controls";
import { Notice } from "../kit/layout";
import { space, useKit } from "../kit/theme";
import { TeamHistoryStatus } from "../TeamHistoryStatus";

/** What is wrong with the shown messages. It stays while the list scrolls, and never takes more than half of the room. */
export function FeedNotices({ kernel, errors, ...status }: { kernel: Parameters<typeof useKernelNotice>[0]; errors: readonly string[] } & Parameters<typeof Status>[0]) {
  const { t } = useTranslation(messages), { compact } = useKit(), openKernel = useContext(KernelPanelLink), silent = useKernelNotice(kernel), { history } = status;
  if (!silent && !errors.length && !history.unavailable.length && !history.liveErrors.length) return null;
  return <ScrollView testID="feed-notices" style={{ flexGrow: 0, flexShrink: 0, maxHeight: "50%" }} contentContainerStyle={{ gap: space.sm, paddingHorizontal: compact ? space.lg : space.xl, paddingBottom: space.sm }}>
    {silent && <Notice tone="warning" text={silent} action={openKernel && <Button label={t("kernelPanel.button.open")} onPress={openKernel} />} />}
    {errors.map(error => <Notice key={error} tone="danger" text={error} />)}
    <TeamHistoryStatus {...status} />
  </ScrollView>;
}
