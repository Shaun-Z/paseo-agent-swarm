import { useTranslation } from "@getpaseo/plugin/client";
import { Icon } from "@getpaseo/plugin/client/ui";
import { useState } from "react";
import { Text, TextInput, View } from "react-native";
import type { MemberVisual } from "../../shared/member-identity";
import { messages } from "../i18n";
import { IconButton, MenuButton, MenuIconButton, Segmented } from "../kit/controls";
import type { MenuEntry } from "../kit/Menu";
import { Press } from "../kit/Press";
import { radius, space, type, useKit } from "../kit/theme";
import { MemberAvatar } from "../MemberAvatar";
import type { FeedTabState } from "../TeamFeedPanel";

/** A filter that came from the dashboard. A press takes it away. */
export type ActiveFilter = { id: string; label: string; name: string; clear(): void };

export function FeedToolbar({ state, setState, mode, setMode, threads, all, search, setSearch, members, member, setMember, active, wide }: {
  state: FeedTabState; setState(next: FeedTabState): void; /** None while a thread takes the place of the list. */ mode: FeedTabState["mode"] | undefined; setMode(mode: FeedTabState["mode"]): void;
  threads: number; all: number; search: string; setSearch(text: string): void;
  members: readonly { id: string; name: string; visual: MemberVisual }[]; member: string | null; setMember(id: string | null): void;
  active: readonly ActiveFilter[]; wide: boolean;
}) {
  const { t } = useTranslation(messages), { colors, compact } = useKit(), chosen = members.find(({ id }) => id === member);
  const everyone = t("research.feed.allParticipants"), shown = member === null ? everyone : chosen?.name ?? member;
  const views = <Segmented label={t("research.feed.views")} value={mode} onChange={setMode} options={[
    { value: "channel", label: t("research.feed.modeChannel") }, { value: "threads", label: `${t("research.feed.modeThreads")} ${threads}` }, { value: "all", label: `${t("research.feed.modeAll")} ${all}` },
  ]} />;
  const filter = <View style={{ flexShrink: 1, maxWidth: wide ? 220 : "50%" }}>
    <MenuButton label={shown} menuLabel={t("research.feed.member")} accessibilityLabel={`${t("research.feed.member")}: ${shown}`} entries={[
      { id: "everyone", label: everyone, checked: member === null && !active.length, onPress: () => setMember(null) },
      ...members.map(({ id, name, visual }): MenuEntry => ({ id, label: name, checked: id === member, leading: <MemberAvatar visual={visual} size={20} showOrchestratorRing={false} />,
        ...(visual.isOrchestrator && { mark: { icon: "Crown", label: t("orchestrator") } }), onPress: () => setMember(id === member ? null : id) })),
    ]} />
  </View>;
  const toggle = (id: "showOrchestratorReplies" | "showAllReplies" | "showEvents"): MenuEntry => ({ id, label: t(`research.feed.${id}`), checked: state[id], toggle: true, onPress: () => setState({ ...state, [id]: !state[id] }) });
  const view = <MenuIconButton label={t("research.feed.view")} icon="SlidersHorizontal" entries={[
    ...(["normal", "compact"] as const).map((density): MenuEntry => ({ id: density, label: t(density === "compact" ? "research.feed.densityCompact" : "research.feed.densityNormal"), checked: state.density === density, onPress: () => setState({ ...state, density }) })),
    { ...toggle("showOrchestratorReplies"), separated: true }, toggle("showAllReplies"), toggle("showEvents"),
  ]} />;
  const row = { flexDirection: "row", alignItems: "center", gap: space.sm } as const;
  return <View style={{ gap: space.sm, paddingHorizontal: compact ? space.lg : space.xl, paddingBottom: space.md }}>
    {wide ? <View style={row}>{views}<View style={{ flex: 1, minWidth: 0, maxWidth: 420, flexDirection: "row" }}><SearchField value={search} onChange={setSearch} /></View>{filter}<View style={{ marginLeft: "auto" }}>{view}</View></View> : <>
      <View style={row}><View style={{ flex: 1, minWidth: 0 }}>{views}</View>{view}</View>
      <View style={row}><SearchField value={search} onChange={setSearch} />{filter}</View>
    </>}
    {active.length > 0 && <View style={{ ...row, flexWrap: "wrap" }}>
      {active.map(({ id, label, name, clear }) => <Press key={id} accessibilityLabel={name} onPress={clear}
        style={({ hovered, pressed }) => ({ flexDirection: "row", alignItems: "center", gap: space.xs, maxWidth: "100%", minHeight: compact ? 36 : 28, paddingHorizontal: space.md, borderRadius: radius.round, backgroundColor: pressed ? colors.fillPress : hovered ? colors.fillHover : colors.fill })}>
        <Text style={{ ...type.smallStrong, flexShrink: 1, color: colors.text }}>{label}</Text>
        <Icon name="X" size={14} color={colors.muted} />
      </Press>)}
    </View>}
  </View>;
}

function SearchField({ value, onChange }: { value: string; onChange(text: string): void }) {
  const { t } = useTranslation(messages), { colors, compact } = useKit(), [focused, setFocused] = useState(false);
  return <View style={{ flex: 1, minWidth: 0, flexDirection: "row", alignItems: "center", gap: space.sm, height: compact ? 44 : 36, paddingLeft: space.md, paddingRight: value ? 0 : space.md, borderRadius: radius.control, backgroundColor: colors.fill,
    borderWidth: 1, borderColor: focused ? colors.focus : "transparent" }}>
    <Icon name="Search" size={16} color={colors.muted} />
    <TextInput accessibilityLabel={t("research.feed.searchPlaceholder")} placeholder={t("research.feed.search")} placeholderTextColor={colors.muted} value={value} onChangeText={onChange}
      onFocus={() => setFocused(true)} onBlur={() => setFocused(false)} autoCapitalize="none" autoCorrect={false} style={{ ...type.body, flex: 1, minWidth: 0, height: "100%", padding: 0, color: colors.text, outlineWidth: 0 }} />
    {!!value && <IconButton label={t("research.feed.clearSearch")} icon="X" onPress={() => onChange("")} />}
  </View>;
}
