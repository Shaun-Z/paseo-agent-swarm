import type { PluginWorkspacePanelProps } from "@getpaseo/plugin/client";
import { useRpc, useTranslation } from "@getpaseo/plugin/client";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Switch, Text, View } from "react-native";
import { researchContinueSetRpc } from "../shared/research-rpc";
import { messages } from "./i18n";
import { InfoTip } from "./InfoTip";
import { invalidateTeamQueries } from "./team-cache";

/** Whether the plugin sends "continue" by itself after an outage. It takes effect at once, without Apply. */
export function AutomaticContinue({ workspaceId, saved, colors }: {
  workspaceId: string; saved: boolean; colors: PluginWorkspacePanelProps["theme"]["colors"];
}) {
  const { t } = useTranslation(messages);
  const set = useRpc(researchContinueSetRpc);
  const cache = useQueryClient();
  const save = useMutation({ mutationFn: (on: boolean) => set({ workspaceId, on }), onSettled: () => invalidateTeamQueries(cache) });
  return <View testID="automatic-continue" style={{ padding: 14, gap: 8, borderColor: colors.border, borderWidth: 1, borderRadius: 10 }}>
    <View style={{ flexDirection: "row", gap: 4, alignItems: "center" }}>
      <Text style={{ color: colors.foreground, fontWeight: "600", flexShrink: 1 }}>{t("automaticContinue.title")}</Text>
      <InfoTip label={t("automaticContinue.title")} text={t("automaticContinue.hint")} colors={colors} />
    </View>
    <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
      <Switch accessibilityLabel={t("automaticContinue.switch")} disabled={save.isPending} value={save.isPending ? save.variables : saved} onValueChange={on => save.mutate(on)} />
      <Text style={{ color: colors.foreground, flexShrink: 1 }}>{t("automaticContinue.switch")}</Text>
    </View>
    <Text style={{ color: colors.statusWarning }}>{t("automaticContinue.cost")}</Text>
    <Text style={{ color: colors.foregroundMuted }}>{t("automaticContinue.host")}</Text>
    <Text style={{ color: colors.foregroundMuted }}>{t("automaticContinue.usageMonitor")}</Text>
    {save.isError && <Text accessibilityRole="alert" style={{ color: colors.statusDanger }}>{String(save.error)}</Text>}
  </View>;
}
