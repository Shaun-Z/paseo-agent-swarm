import type { PluginTimelineItemProps, PluginWorkspacePanelProps } from "@getpaseo/plugin/client";
import { useRpc, useTranslation } from "@getpaseo/plugin/client";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { Text, TextInput, View } from "react-native";
import { z } from "zod";
import { ConcurrencyPolicySchema, DEFAULT_EXPIRY_MINUTES, type ConcurrencyPolicy, type ConcurrencyStatusSchema } from "../shared/concurrency-policy";
import { researchConcurrencySetRpc } from "../shared/research-rpc";
import { SpawnProviderSchema } from "../shared/spawn-policy";
import { messages } from "./i18n";
import { invalidateTeamQueries } from "./team-cache";
import { TeamAction } from "./TeamControls";
import { InfoTip } from "./InfoTip";

type Colors = PluginWorkspacePanelProps["theme"]["colors"];

export function ConcurrencyControls({ workspaceId, saved, status, colors }: {
  workspaceId: string;
  saved?: ConcurrencyPolicy;
  status?: z.infer<typeof ConcurrencyStatusSchema>;
  colors: Colors;
}) {
  const { t } = useTranslation(messages);
  const update = useRpc(researchConcurrencySetRpc);
  const cache = useQueryClient();
  const [caps, setCaps] = useState<Record<string, string>>({});
  const [expiry, setExpiry] = useState<string>();
  const providers = [...new Set([...SpawnProviderSchema.options, ...Object.keys(saved?.perProvider ?? {}),
    ...(status?.providers.map(row => row.provider) ?? [])])].sort();
  const perProvider = Object.fromEntries(providers.flatMap(provider => {
    const value = caps[provider] ?? saved?.perProvider[provider];
    return value ? [[provider, Number(value)]] : [];
  }));
  const parsed = ConcurrencyPolicySchema.safeParse({
    perProvider, expiryMinutes: expiry === undefined ? saved?.expiryMinutes : expiry ? Number(expiry) : undefined,
  });
  const save = useMutation({
    mutationFn: () => {
      if (!parsed.success) throw new Error(t("concurrency.invalid"));
      const policy = Object.keys(parsed.data.perProvider).length || parsed.data.expiryMinutes !== undefined ? parsed.data : null;
      return update({ workspaceId, policy });
    },
    onSuccess: async () => { await invalidateTeamQueries(cache); setCaps({}); setExpiry(undefined); },
  });
  const editable = !!status?.available && !save.isPending;
  const field = { color: colors.foreground, borderColor: colors.border, borderWidth: 1, borderRadius: 6, padding: 8 };
  return <View style={{ padding: 14, gap: 8, borderColor: colors.border, borderWidth: 1, borderRadius: 10 }}>
    <View style={{ flexDirection: "row", gap: 4, alignItems: "center" }}>
      <Text style={{ color: colors.foreground, fontWeight: "600", flexShrink: 1 }}>{t("concurrency.title")}</Text>
      <InfoTip label={t("concurrency.title")} text={t("concurrency.hint")} colors={colors} />
    </View>
    {status?.available === false && <Text accessibilityRole="alert" style={{ color: colors.statusWarning }}>{t("concurrency.unavailable")}</Text>}
    {providers.map(provider => {
      const label = t("concurrency.cap", { provider });
      const row = status?.providers.find(candidate => candidate.provider === provider);
      return <View key={provider} style={{ gap: 4 }}>
        <Text style={{ color: colors.foreground }}>{label}</Text>
        <Text style={{ color: colors.foregroundMuted }}>{t("concurrency.counts", { running: row?.running ?? 0, queued: row?.queued ?? 0 })}</Text>
        <TextInput accessibilityLabel={label} keyboardType="number-pad" editable={editable} style={field}
          placeholder={t("concurrency.unlimited")} placeholderTextColor={colors.foregroundMuted}
          value={caps[provider] ?? String(saved?.perProvider[provider] ?? "")}
          onChangeText={value => { if (/^\d*$/.test(value)) setCaps(current => ({ ...current, [provider]: value })); }} />
      </View>;
    })}
    <Text style={{ color: colors.foreground }}>{t("concurrency.expiry")}</Text>
    <TextInput accessibilityLabel={t("concurrency.expiry")} keyboardType="number-pad" editable={editable} style={field}
      placeholder={String(DEFAULT_EXPIRY_MINUTES)} placeholderTextColor={colors.foregroundMuted}
      value={expiry ?? String(saved?.expiryMinutes ?? "")} onChangeText={value => { if (/^\d*$/.test(value)) setExpiry(value); }} />
    {(!parsed.success || save.isError) && <Text accessibilityRole="alert" style={{ color: colors.statusDanger }}>
      {!parsed.success ? t("concurrency.invalid") : String(save.error)}
    </Text>}
    <TeamAction label={t("concurrency.save")} icon="Check" colors={colors} onPress={() => save.mutate()}
      disabled={!editable || !parsed.success || (!Object.keys(caps).length && expiry === undefined)} />
  </View>;
}

export const DeliveryTimelineSchema = z.object({
  state: z.enum(["queued", "delivered", "expired", "uncertain"]), seq: z.number(), recipient: z.string(),
});

export function DeliveryTimeline({ item, theme }: PluginTimelineItemProps<z.infer<typeof DeliveryTimelineSchema>>) {
  const { t } = useTranslation(messages);
  const { state, seq, recipient } = item.data;
  return <Text accessibilityRole="text" style={{ color: theme.colors.foregroundMuted }}>
    {t("concurrency.timeline", { seq, recipient, state: t(`concurrency.${state}`) })}
  </Text>;
}
