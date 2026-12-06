import type { RpcOutput } from "@getpaseo/plugin";
import { useRpc, useTranslation } from "@getpaseo/plugin/client";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { Text, View } from "react-native";
import { researchDismissHintRpc, type HintId, type researchReadRpc } from "../shared/research-rpc";
import { messages } from "./i18n";
import { TeamAction, type TeamColors } from "./TeamControls";

export type HintPreferences = {
  workspaceId: string;
  teamId: string;
  dismissedHints?: HintId[];
};

export function DismissibleHint({ preferences, hintId, roleIds, colors, children }: {
  preferences: HintPreferences; hintId: HintId; roleIds?: string[]; colors: TeamColors; children: ReactNode;
}) {
  const { t } = useTranslation(messages);
  const dismiss = useRpc(researchDismissHintRpc);
  const cache = useQueryClient();
  const mutation = useMutation({
    mutationFn: dismiss,
    onSuccess: async ({ hintId }, { workspaceId, teamId }) => {
      const queryKey = ["research", { workspaceId }];
      if (hintId === "spawn-roles") {
        await cache.invalidateQueries({ queryKey, exact: true });
        return;
      }
      await cache.cancelQueries({ queryKey, exact: true });
      cache.setQueryData<RpcOutput<typeof researchReadRpc>>(queryKey, state => {
        if (state?.team?.id !== teamId) return state;
        return { ...state, dismissedHints: [...new Set([...(state.dismissedHints ?? []), hintId])] };
      });
      await cache.invalidateQueries({ queryKey, exact: true });
    },
  });
  if (preferences.dismissedHints?.includes(hintId)) return null;
  return <View style={{ gap: 4 }}>
    <View style={{ flexDirection: "row", alignItems: "flex-start", gap: 6 }}>
      <View style={{ flex: 1 }}>{children}</View>
      <TeamAction colors={colors} label={t("guidance.dismiss")} icon="X" iconOnly
        disabled={mutation.isPending}
        onPress={() => mutation.mutate({ workspaceId: preferences.workspaceId, teamId: preferences.teamId, hintId, ...(roleIds ? { roleIds } : {}) })} />
    </View>
    {mutation.isError && <Text accessibilityRole="alert" style={{ color: colors.statusDanger }}>{t("guidance.dismissError")}</Text>}
  </View>;
}
