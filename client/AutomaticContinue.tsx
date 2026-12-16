import { useRpc, useTranslation } from "@getpaseo/plugin/client";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Text, View } from "react-native";
import { researchContinueSetRpc } from "../shared/research-rpc";
import { messages } from "./i18n";
import { Card, Notice, Section, SwitchRow } from "./kit/layout";
import { CardText } from "./kit/rows";
import { type, useKit } from "./kit/theme";
import { invalidateTeamQueries } from "./team-cache";

/** Whether the plugin sends "continue" by itself after an outage. It takes effect at once, without Apply. */
export function AutomaticContinue({ workspaceId, saved }: { workspaceId: string; saved: boolean }) {
  const { t } = useTranslation(messages), { colors } = useKit(), small = { ...type.small, color: colors.muted };
  const set = useRpc(researchContinueSetRpc);
  const cache = useQueryClient();
  const save = useMutation({ mutationFn: (on: boolean) => set({ workspaceId, on }), onSettled: () => invalidateTeamQueries(cache) });
  return <View testID="automatic-continue"><Section title={t("automaticContinue.title")} tip={t("automaticContinue.hint")}>
    <Card rows>
      <SwitchRow label={t("automaticContinue.switch")} hint={t("limits.atOnce")} disabled={save.isPending} value={save.isPending ? save.variables : saved} onValueChange={on => save.mutate(on)} />
      <CardText>
        <Notice inCard standing tone="warning" text={t("automaticContinue.cost")} />
        <Text style={small}>{t("automaticContinue.host")}</Text>
        <Text style={small}>{t("automaticContinue.usageMonitor")}</Text>
        {save.isError && <Notice inCard tone="danger" text={String(save.error)} />}
      </CardText>
    </Card>
  </Section></View>;
}
