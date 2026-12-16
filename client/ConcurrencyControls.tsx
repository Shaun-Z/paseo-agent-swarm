import type { PluginTimelineItemProps } from "@getpaseo/plugin/client";
import { useRpc, useTranslation } from "@getpaseo/plugin/client";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { Text } from "react-native";
import { z } from "zod";
import { ConcurrencyPolicySchema, DEFAULT_EXPIRY_MINUTES, type ConcurrencyPolicy, type ConcurrencyStatusSchema } from "../shared/concurrency-policy";
import { researchConcurrencySetRpc } from "../shared/research-rpc";
import { SpawnProviderSchema } from "../shared/spawn-policy";
import { LimitActions } from "./editor/LimitActions";
import { messages } from "./i18n";
import { Card, Notice, Section } from "./kit/layout";
import { CardText, FieldRow } from "./kit/rows";
import { type, useKit } from "./kit/theme";
import { invalidateTeamQueries } from "./team-cache";

export function ConcurrencyControls({ workspaceId, saved, status }: {
  workspaceId: string;
  saved?: ConcurrencyPolicy;
  status?: z.infer<typeof ConcurrencyStatusSchema>;
}) {
  const { t } = useTranslation(messages), { colors } = useKit();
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
  const changed = providers.some(provider => caps[provider] !== undefined && caps[provider] !== String(saved?.perProvider[provider] ?? "")) || expiry !== undefined && expiry !== String(saved?.expiryMinutes ?? "");
  return <Section title={t("concurrency.title")} tip={t("concurrency.hint")}>
    <Card rows>
      <CardText>{(["concurrency.about", "limits.ownSave"] as const).map(key => <Text key={key} style={{ ...type.small, color: colors.muted }}>{t(key)}</Text>)}</CardText>
      {status?.available === false && <CardText><Notice inCard tone="warning" text={t("concurrency.unavailable")} /></CardText>}
      {providers.map(provider => {
        const row = status?.providers.find(candidate => candidate.provider === provider);
        return <FieldRow key={provider} number label={provider} name={t("concurrency.cap", { provider })} detail={t("concurrency.counts", { running: row?.running ?? 0, queued: row?.queued ?? 0 })}
          disabled={!editable} placeholder={t("concurrency.unlimited")} value={caps[provider] ?? String(saved?.perProvider[provider] ?? "")}
          onChange={value => { if (/^\d*$/.test(value)) setCaps(current => ({ ...current, [provider]: value })); }} />;
      })}
      <FieldRow number label={t("concurrency.expiry")} disabled={!editable} placeholder={String(DEFAULT_EXPIRY_MINUTES)} value={expiry ?? String(saved?.expiryMinutes ?? "")} onChange={value => { if (/^\d*$/.test(value)) setExpiry(value); }} />
      {(!parsed.success || save.isError) && <CardText><Notice inCard tone="danger" text={!parsed.success ? t("concurrency.invalid") : String(save.error)} /></CardText>}
    </Card>
    {changed && <LimitActions save={t("concurrency.save")} disabled={!editable || !parsed.success} busy={save.isPending} onSave={() => save.mutate()} onUndo={() => { setCaps({}); setExpiry(undefined); save.reset(); }} />}
  </Section>;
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
