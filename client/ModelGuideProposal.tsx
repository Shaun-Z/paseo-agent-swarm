import { useRpc, useTranslation } from "@getpaseo/plugin/client";
import { Icon } from "@getpaseo/plugin/client/ui";
import { useMutation } from "@tanstack/react-query";
import { type ReactNode, useState } from "react";
import { Linking, Text, View } from "react-native";
import type { z } from "zod";
import type { ModelGuideEntrySchema, ModelGuideMigrationConflictsSchema, ModelGuideViewSchema } from "../shared/model-guide";
import { modelGuideConfidence, modelGuideKey, modelGuideRouteMetrics } from "../shared/model-guide";
import { researchModelGuideReviewRpc } from "../shared/research-rpc";
import { messages } from "./i18n";
import { Badge, Button } from "./kit/controls";
import { Card, Notice } from "./kit/layout";
import { Press } from "./kit/Press";
import { CardText } from "./kit/rows";
import { radius, space, type, type Tone, useKit } from "./kit/theme";

type Entry = z.infer<typeof ModelGuideEntrySchema>;
type Settings = NonNullable<z.infer<typeof ModelGuideViewSchema>["settingsChange"]>["before"];
/** One value with its name. `same` compares it, when the shown value is not a text. */
type Fact = { id: string; label: string; value: ReactNode; same: string };
type Block = { id: string; title?: string; facts: Fact[] };
/** The same thing once, or before and after. */
type Pair<Value> = { before?: Value; after?: Value; both: boolean };

const useTexts = () => useTranslation(messages);
/** The texts of the guide say "name · value". Here the name and the value have places of their own. */
function fact(id: string, text: string, more = ""): Fact {
  const at = text.indexOf(" · "), value = (at < 0 ? text : text.slice(at + 3)) + more;
  return { id, label: at < 0 ? "" : text.slice(0, at), value, same: value };
}

function blocksOf(entry: Entry, t: ReturnType<typeof useTexts>["t"]): Block[] {
  const evidence = ({ basis, sourceIndexes }: Entry["costTier"]) => {
    const label = t(basis === "cited" ? "modelGuide.cited" : "modelGuide.inferred");
    return ` · ${sourceIndexes?.length ? `${label} [${sourceIndexes.map(index => index + 1).join(", ")}]` : label}`;
  };
  const own = (id: string, label: string, value: string): Fact => ({ id, label, value, same: value });
  const metrics = (from: Partial<Pick<Entry, "costTier" | "speedTier" | "contextWindowTokens" | "maxOutputTokens">>) => [
    ...(from.costTier ? [fact("cost", t("modelGuide.costTier", { value: from.costTier.value }), evidence(from.costTier))] : []),
    ...(from.speedTier ? [fact("speed", t("modelGuide.speedTier", { value: from.speedTier.value }), evidence(from.speedTier))] : []),
    ...(from.contextWindowTokens ? [fact("context", t("modelGuide.context", { count: from.contextWindowTokens.value }), evidence(from.contextWindowTokens))] : []),
    ...(from.maxOutputTokens ? [fact("output", t("modelGuide.maxOutput", { count: from.maxOutputTokens.value }), evidence(from.maxOutputTokens))] : []),
  ];
  const trust = (confidence: string) => own("trust", t("modelGuide.evidence"), t(confidence === "verified" ? "modelGuide.verified" : "modelGuide.inferred"));
  const one = (id: string, shown: Fact): Block => ({ id, title: shown.label, facts: [{ ...shown, label: "" }] });
  return [
    { id: "facts", facts: [
      own("name", t("modelGuide.name"), entry.displayName ?? entry.modelId), own("vendor", t("modelGuide.vendor"), entry.vendor),
      fact("reviewed", t("modelGuide.reviewed", { date: entry.verifiedAt })), trust(modelGuideConfidence(entry)), ...metrics(entry),
    ] },
    ...entry.routes.map((route): Block => {
      const { confidence } = modelGuideRouteMetrics(entry, route);
      const hasOverrides = route.costTier || route.speedTier || route.contextWindowTokens || route.maxOutputTokens;
      return { id: `route:${modelGuideKey(route)}`, title: `${t("modelGuide.route")} ${route.provider}/${route.model}`, facts: [trust(confidence),
        ...(hasOverrides ? [own("overrides", t("modelGuide.routeOverrides"), metrics(route).map(({ label }) => label).join(", ")), ...metrics(route)] : [])] };
    }),
    ...(entry.strengths.length ? [one("strengths", fact("strengths", t("modelGuide.strengths", { tags: entry.strengths.join(", ") })))] : []),
    ...(entry.weaknesses.length ? [one("weaknesses", fact("weaknesses", t("modelGuide.weaknesses", { tags: entry.weaknesses.join(", ") })))] : []),
    ...(entry.thinkingNotes ? [one("thinking", fact("thinking", t("modelGuide.thinking", { notes: entry.thinkingNotes })))] : []),
    ...(entry.notes ? [one("notes", own("notes", t("modelGuide.notes"), entry.notes))] : []),
    ...(entry.sources.length ? [{ id: "sources", title: t("modelGuide.sources"), facts: [{ id: "sources", label: "", value: <Sources sources={entry.sources} />, same: JSON.stringify(entry.sources) }] }] : []),
  ];
}

function Sources({ sources }: { sources: Entry["sources"] }) {
  const { colors, compact } = useKit();
  return <View style={{ alignItems: "flex-start" }}>{sources.map((source, index) => <Press key={index} accessibilityRole="link" onPress={() => { void Linking.openURL(source.url).catch(() => {}); }}
    style={({ hovered, pressed }) => ({ maxWidth: "100%", minHeight: compact ? 44 : 28, flexDirection: "row", alignItems: "center", gap: space.xs, borderRadius: radius.menuRow, backgroundColor: pressed ? colors.fillHover : hovered ? colors.fill : "transparent" })}>
    <Text style={{ ...type.body, flexShrink: 1, color: colors.accent, textDecorationLine: "underline" }}>[{index + 1}] {source.title}{source.publishedAt ? ` · ${source.publishedAt}` : ""}</Text>
    <Icon name="ExternalLink" size={14} color={colors.muted} />
  </Press>)}</View>;
}

/** The parts of two lists that belong together. What is new stands behind the part that comes before it in its own list, so a new route is with the other routes. */
function pairs<Item extends { id: string }>({ before = [], after = [], both }: Pair<readonly Item[]>): (Pair<Item> & { id: string })[] {
  const ids = before.map(({ id }) => id), find = (list: readonly Item[], id: string) => list.find(item => item.id === id);
  after.forEach(({ id }, index) => { if (!ids.includes(id)) ids.splice(ids.indexOf(after[index - 1]?.id ?? "") + 1, 0, id); });
  return ids.map(id => ({ id, before: find(before, id), after: find(after, id), both }));
}

function Value({ shown }: { shown?: Fact }) {
  const { t } = useTexts(), { colors } = useKit();
  return !shown || typeof shown.value === "string" ? <Text selectable style={{ ...type.body, color: shown ? colors.text : colors.muted }}>{shown ? shown.value as string : t("modelGuide.none")}</Text> : <>{shown.value}</>;
}

function FactLine({ pair: { before, after, both }, wide }: { pair: Pair<Fact>; wide: boolean }) {
  const { t } = useTexts(), { colors } = useKit(), label = (after ?? before)!.label, differs = both && before?.same !== after?.same;
  const name = !!label && <Text style={{ ...type.body, flexShrink: 1, color: colors.muted }}>{label}</Text>, mark = differs && <Badge dot={false} tone="warning" label={t("modelGuide.changed")} />;
  // On a narrow page an equal value stands once.
  if (!both || !wide && !differs) return <View style={{ flexDirection: "row", flexWrap: "wrap", columnGap: space.md }}>
    {name && <View style={{ flexGrow: 1, flexShrink: 1 }}>{name}</View>}<View style={{ flexShrink: 1 }}><Value shown={after ?? before} /></View>
  </View>;
  const side = (key: "before" | "after", shown?: Fact) => <View key={key} style={wide ? { flex: 1, minWidth: 0 } : { gap: 0 }}>
    <Text style={{ ...type.small, color: colors.muted }}>{t(`modelGuide.${key}`)}</Text><Value shown={shown} />
  </View>;
  return <View style={{ gap: space.xs, ...(differs && { marginHorizontal: -space.sm, paddingHorizontal: space.sm, paddingVertical: space.sm, borderRadius: radius.control, backgroundColor: colors.fill }) }}>
    {(name || mark) && <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: space.sm }}>{name}{mark}</View>}
    <View style={wide ? { flexDirection: "row", gap: space.lg } : { gap: space.xs }}>{side("before", before)}{side("after", after)}</View>
  </View>;
}

function Blocks({ shown, wide }: { shown: Pair<Block[]>; wide: boolean }) {
  const { colors } = useKit();
  return <>{pairs(shown).map(({ id, before, after, both }) => <View key={id} style={{ gap: space.sm, ...(id !== "facts" && { paddingTop: space.xs }) }}>
    {!!(after ?? before)!.title && <Text selectable style={{ ...type.smallStrong, color: colors.muted }}>{(after ?? before)!.title}</Text>}
    {pairs({ before: before?.facts, after: after?.facts, both }).map(pair => <FactLine key={pair.id} pair={pair} wide={wide} />)}
  </View>)}</>;
}

export function ModelGuideConflicts({ conflicts, resolving = false }: { conflicts: z.infer<typeof ModelGuideMigrationConflictsSchema>; /** Inside the card of a proposal. */ resolving?: boolean }) {
  const { t } = useTexts(), { colors } = useKit();
  if (!conflicts.length) return null;
  const rows = [
    <CardText key="text"><Notice inCard standing tone="warning" text={t(resolving ? "modelGuide.resolvingConflicts" : "modelGuide.migrationConflicts")} /></CardText>,
    ...conflicts.map(({ modelId, rows: entries }) => <CardText key={modelId}>
      <Text selectable style={{ ...type.strong, color: colors.text }}>{modelId}</Text>
      {entries.map((entry, index) => <View key={index} style={{ gap: space.sm, paddingLeft: space.md, borderLeftWidth: space.line, borderLeftColor: colors.fillPress }}><Blocks shown={{ after: blocksOf(entry, t), both: false }} wide={false} /></View>)}
    </CardText>),
  ];
  return resolving ? <>{rows}</> : <Card rows>{rows}</Card>;
}

export function ModelGuideProposal({ record, workspaceId, refresh }: { record: z.infer<typeof ModelGuideViewSchema>; workspaceId: string; refresh: () => void }) {
  const { t } = useTexts(), { colors, compact } = useKit(), [width, setWidth] = useState(0), wide = width ? width >= 600 : !compact;
  const review = useRpc(researchModelGuideReviewRpc);
  const mutation = useMutation({
    mutationFn: (decision: "approve" | "reject") => review({ workspaceId, proposalId: record.id, decision }),
    onSettled: refresh,
  });
  const status = mutation.data?.status ?? record.status;
  const settingsChange = record.settingsChange;
  const note = status === "pending" ? "modelGuide.pending" : status === "approved" ? "modelGuide.approved"
    : status === "rejected" ? "modelGuide.rejected" : status === "stale" ? "modelGuide.outdated"
    : status === "needs-resubmission" ? "modelGuide.legacy" : "modelGuide.unavailable";
  const tone: Tone = status === "approved" ? "good" : status === "stale" || status === "needs-resubmission" ? "warning" : "neutral";
  const settings = (side: Settings): Block[] => [{ id: "facts", facts: [
    { id: "days", label: t("modelGuide.oldEntries"), value: t("modelGuide.staleAfterDays", { count: side.staleAfterDays }), same: String(side.staleAfterDays) },
    { id: "ignored", label: t("modelGuide.ignoredRoutes", { count: side.ignoredRoutes.length }), value: side.ignoredRoutes.length ? side.ignoredRoutes.map(route => `${route.provider}/${route.model} · ${route.reason}`).join("\n") : "0", same: JSON.stringify(side.ignoredRoutes) },
  ] }];
  return <View onLayout={event => setWidth(event.nativeEvent.layout.width)}><Card rows>
    <CardText>
      <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: space.sm }}>
        <Text accessibilityRole="header" style={{ ...type.card, flexShrink: 1, color: colors.text }}>{t("modelGuide.title")}</Text><Badge label={t(note)} tone={tone} />
      </View>
      {status === "stale" && <Notice inCard standing tone="warning" text={t("modelGuide.stale")} />}
    </CardText>
    {record.changes.map((change, index) => {
      const model = change.kind === "removed" ? change.before : change.after;
      const label = change.kind === "added" ? "modelGuide.added" : change.kind === "changed" ? "modelGuide.changed" : "modelGuide.removed";
      return <CardText key={`${model.modelId}:${index}`}>
        <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: space.sm }}>
          <Badge dot={false} label={t(label)} tone={change.kind === "added" ? "good" : change.kind === "removed" ? "danger" : "warning"} />
          <Text selectable style={{ ...type.strong, flexShrink: 1, color: colors.text }}>{model.modelId}</Text>
        </View>
        <Blocks wide={wide} shown={{ both: change.kind === "changed", ...(change.kind !== "added" && { before: blocksOf(change.before, t) }), ...(change.kind !== "removed" && { after: blocksOf(change.after, t) }) }} />
      </CardText>;
    })}
    {!!record.resolvedConflicts?.length && <ModelGuideConflicts conflicts={record.resolvedConflicts} resolving />}
    {settingsChange && <CardText>
      <Text style={{ ...type.strong, color: colors.text }}>{t("modelGuide.settings")}</Text>
      <Blocks wide={wide} shown={{ both: true, before: settings(settingsChange.before), after: settings(settingsChange.after) }} />
    </CardText>}
    {(mutation.isError || status === "pending" || status === "stale" || status === "needs-resubmission") && <CardText>
      {mutation.isError && <Notice inCard tone="danger" text={t(mutation.error instanceof Error && mutation.error.message.includes("changed since proposal") ? "modelGuide.stale" : "modelGuide.reviewError")} />}
      {(status === "pending" || status === "stale" || status === "needs-resubmission") && <View style={{ flexDirection: "row", flexWrap: "wrap", gap: space.sm }}>
        {status === "pending" && <Button label={t("modelGuide.approve")} icon="Check" disabled={mutation.isPending} onPress={() => mutation.mutate("approve")} />}
        <Button warns label={t("modelGuide.reject")} icon="X" disabled={mutation.isPending} onPress={() => mutation.mutate("reject")} />
      </View>}
    </CardText>}
  </Card></View>;
}
