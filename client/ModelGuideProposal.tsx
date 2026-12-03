import type { PluginWorkspacePanelProps } from "@getpaseo/plugin/client";
import { useRpc, useTranslation } from "@getpaseo/plugin/client";
import { useMutation } from "@tanstack/react-query";
import { Linking, Pressable, Text, View } from "react-native";
import type { z } from "zod";
import type { ModelGuideEntrySchema, ModelGuideViewSchema } from "../shared/model-guide";
import { modelGuideConfidence, modelGuideKey } from "../shared/model-guide";
import { researchModelGuideReviewRpc } from "../shared/research-rpc";
import { messages } from "./i18n";

type Colors = PluginWorkspacePanelProps["theme"]["colors"];

function GuideEntry({ entry, colors }: { entry: z.infer<typeof ModelGuideEntrySchema>; colors: Colors }) {
  const { t } = useTranslation(messages);
  const evidence = ({ basis, sourceIndexes }: typeof entry.costTier) => {
    const label = t(basis === "cited" ? "modelGuide.cited" : "modelGuide.inferred");
    return sourceIndexes?.length ? `${label} [${sourceIndexes.map(index => index + 1).join(", ")}]` : label;
  };
  return <View style={{ gap: 4 }}>
    <Text selectable style={{ color: colors.foreground }}>{entry.displayName ?? entry.model} · {entry.vendor}</Text>
    <Text selectable style={{ color: colors.foregroundMuted }}>
      {t("modelGuide.reviewed", { date: entry.verifiedAt })} · {t(modelGuideConfidence(entry) === "verified" ? "modelGuide.verified" : "modelGuide.inferred")}
    </Text>
    <Text selectable style={{ color: colors.foregroundMuted }}>{t("modelGuide.costTier", { value: entry.costTier.value })} · {evidence(entry.costTier)}</Text>
    <Text selectable style={{ color: colors.foregroundMuted }}>{t("modelGuide.speedTier", { value: entry.speedTier.value })} · {evidence(entry.speedTier)}</Text>
    {entry.contextWindowTokens && <Text selectable style={{ color: colors.foregroundMuted }}>
      {t("modelGuide.context", { count: entry.contextWindowTokens.value })} · {evidence(entry.contextWindowTokens)}
    </Text>}
    {!!entry.strengths.length && <Text selectable style={{ color: colors.foregroundMuted }}>{t("modelGuide.strengths", { tags: entry.strengths.join(", ") })}</Text>}
    {!!entry.weaknesses.length && <Text selectable style={{ color: colors.foregroundMuted }}>{t("modelGuide.weaknesses", { tags: entry.weaknesses.join(", ") })}</Text>}
    {!!entry.thinkingNotes && <Text selectable style={{ color: colors.foregroundMuted }}>{t("modelGuide.thinking", { notes: entry.thinkingNotes })}</Text>}
    {!!entry.notes && <Text selectable style={{ color: colors.foregroundMuted }}>{entry.notes}</Text>}
    {!!entry.sources.length && <Text style={{ color: colors.foregroundMuted, fontWeight: "600" }}>{t("modelGuide.sources")}</Text>}
    {entry.sources.map((source, index) => <Pressable key={index} accessibilityRole="link" onPress={() => { void Linking.openURL(source.url).catch(() => {}); }}>
      <Text style={{ color: colors.accent }}>[{index + 1}] {source.title}{source.publishedAt ? ` · ${source.publishedAt}` : ""}</Text>
    </Pressable>)}
  </View>;
}

export function ModelGuideProposal({ record, workspaceId, colors, refresh }: {
  record: z.infer<typeof ModelGuideViewSchema>; workspaceId: string; colors: Colors; refresh: () => void;
}) {
  const { t } = useTranslation(messages);
  const review = useRpc(researchModelGuideReviewRpc);
  const mutation = useMutation({
    mutationFn: (decision: "approve" | "reject") => review({ workspaceId, proposalId: record.id, decision }),
    onSettled: refresh,
  });
  const status = mutation.data?.status ?? record.status;
  const note = status === "pending" ? "modelGuide.pending" : status === "approved" ? "modelGuide.approved"
    : status === "rejected" ? "modelGuide.rejected" : status === "stale" ? "modelGuide.stale"
    : status === "needs-resubmission" ? "modelGuide.legacy" : "modelGuide.unavailable";
  return <View style={{ gap: 10, borderWidth: 1, borderColor: colors.border, borderRadius: 10, padding: 12 }}>
    <Text style={{ color: colors.foreground, fontSize: 16, fontWeight: "600" }}>{t("modelGuide.title")}</Text>
    <Text style={{ color: status === "approved" ? colors.statusSuccess : status === "stale" ? colors.statusWarning : colors.foregroundMuted }}>{t(note)}</Text>
    {record.changes.map(change => {
      const model = change.kind === "removed" ? change.before : change.after;
      const label = change.kind === "added" ? "modelGuide.added" : change.kind === "changed" ? "modelGuide.changed" : "modelGuide.removed";
      return <View key={modelGuideKey(model)} style={{ gap: 6, borderTopWidth: 1, borderColor: colors.border, paddingTop: 8 }}>
        <Text selectable style={{ color: colors.foreground, fontWeight: "600" }}>{t(label)} · {model.provider}/{model.model}</Text>
        {change.kind !== "added" && <>
          {change.kind === "changed" && <Text style={{ color: colors.foregroundMuted }}>{t("modelGuide.before")}</Text>}
          <GuideEntry entry={change.before} colors={colors} />
        </>}
        {change.kind !== "removed" && <>
          {change.kind === "changed" && <Text style={{ color: colors.foregroundMuted }}>{t("modelGuide.after")}</Text>}
          <GuideEntry entry={change.after} colors={colors} />
        </>}
      </View>;
    })}
    {mutation.isError && <Text accessibilityRole="alert" style={{ color: colors.statusDanger }}>
      {t(mutation.error instanceof Error && mutation.error.message.includes("changed since proposal") ? "modelGuide.stale" : "modelGuide.reviewError")}
    </Text>}
    {(status === "pending" || status === "stale" || status === "needs-resubmission") && <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 10 }}>
      {status === "pending" && <Pressable accessibilityRole="button" disabled={mutation.isPending} accessibilityState={{ disabled: mutation.isPending }} onPress={() => mutation.mutate("approve")} style={{ borderWidth: 1, borderColor: colors.border, borderRadius: 6, padding: 8 }}>
        <Text style={{ color: colors.accent }}>{t("modelGuide.approve")}</Text>
      </Pressable>}
      <Pressable accessibilityRole="button" disabled={mutation.isPending} accessibilityState={{ disabled: mutation.isPending }} onPress={() => mutation.mutate("reject")} style={{ borderWidth: 1, borderColor: colors.border, borderRadius: 6, padding: 8 }}>
        <Text style={{ color: colors.statusDanger }}>{t("modelGuide.reject")}</Text>
      </Pressable>
    </View>}
  </View>;
}
