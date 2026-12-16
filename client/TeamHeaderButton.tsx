import type {
  PluginButtonContentProps,
  PluginButtonIconProps,
  PluginClientContext,
} from "@getpaseo/plugin/client";
import { useComposers, useTranslation } from "@getpaseo/plugin/client";
import { Icon } from "@getpaseo/plugin/client/ui";
import { useEffect, useMemo } from "react";
import { ScrollView, Text, View } from "react-native";
import { buildMemberVisuals } from "../shared/member-identity";
import { memberStatusLabel, memberStatusTone } from "../shared/member-status";
import { messages } from "./i18n";
import { a11yState } from "./kit/a11y";
import { Notice } from "./kit/layout";
import { Press } from "./kit/Press";
import { hairline, KitProvider, radius, space, type, useKit } from "./kit/theme";
import { MemberAvatar, useProviderIcons } from "./MemberAvatar";
import { useResearch } from "./ResearchTeam";

type ResearchData = ReturnType<typeof useResearch>["data"];

function resolveActiveMemberId(
  props: { context: "workspace"; workspaceId: string } | { context: "agent"; workspaceId: string; agentId: string },
  data: ResearchData,
  focusedComposer: ReturnType<typeof useComposers>[number] | undefined,
  client: PluginClientContext,
): string | null {
  if (!data?.team) return null;
  if (props.context === "agent") {
    return data.members.find(member => member.agentId === props.agentId)?.id ?? null;
  }
  if (!focusedComposer) return null;
  for (const state of data.members) {
    if (!state.agentId) continue;
    if (client.composers({ agentId: state.agentId })[0] === focusedComposer) {
      return state.id;
    }
  }
  return null;
}

/** The members of the swarm, the Orchestrator first, and the one whose conversation is open. */
function useMembers(props: Parameters<typeof resolveActiveMemberId>[0] & Pick<PluginButtonIconProps, "theme">, client: PluginClientContext) {
  const query = useResearch({ workspaceId: props.workspaceId }), data = query.data, { colors } = props.theme;
  const [focused] = useComposers({ focused: true });
  const providerIcons = useProviderIcons();
  const team = data?.team, spawned = data?.generatedMembers, states = data?.members;
  const { members, visuals } = useMemo(() => {
    const all = team ? [...team.members, ...spawned ?? []] : [], first = all.filter(member => member.id === team?.orchestratorMemberId);
    const providers = new Map((states ?? []).map(state => [state.id, state.sessionSettings?.provider]));
    return {
      members: [...first, ...all.filter(member => member.id !== team?.orchestratorMemberId)],
      visuals: buildMemberVisuals({
        members: all.map(member => ({ ...member, provider: providers.get(member.id) || member.launchSnapshot.provider })),
        orchestratorMemberId: team?.orchestratorMemberId ?? "", colors, providerIcons,
      }),
    };
  }, [team, spawned, states, colors, providerIcons]);
  return { query, data, members, visuals, activeId: resolveActiveMemberId(props, data, focused, client) };
}

/** Header button icon showing the active member's colored avatar, or a cluster of team color dots. */
export function TeamHeaderIcon({ client, onLabelChange, ...props }: PluginButtonIconProps & {
  client: PluginClientContext;
  onLabelChange: (label: string | undefined) => void;
}) {
  const { members, visuals, activeId } = useMembers(props, client);
  const active = members.find(member => member.id === activeId), label = active && (active.name ?? active.id);
  useEffect(() => {
    onLabelChange(label);
  }, [label, onLabelChange]);

  const box = Math.max(18, props.size);
  if (active) return <MemberAvatar visual={visuals.get(active.id, active.name ?? active.id)} size={box} />;
  if (!members.length) return <Icon name="Users" size={props.size} color={props.color} />;
  const dot = members.length <= 2 ? Math.max(7, Math.floor(box * 0.42)) : Math.max(6, Math.floor((box - 4) / 2));
  return <View style={{ width: box, height: box, flexDirection: "row", flexWrap: "wrap", alignItems: "center", justifyContent: "center", alignContent: "center", gap: space.line }}>
    {members.slice(0, 4).map(member => <View key={member.id} style={{ width: dot, height: dot, borderRadius: radius.round, backgroundColor: visuals.get(member.id, member.name ?? member.id).avatarBg }} />)}
  </View>;
}

const ROW = 52;
/** The app cuts this popover at 440, its border included. The list gives way, so the two rows below it stay in sight. */
const MAX_HEIGHT = 438;
const row = { minHeight: ROW, flexDirection: "row", alignItems: "center", gap: space.md, paddingVertical: space.sm, paddingHorizontal: space.sm, borderRadius: radius.menuRow } as const;

/** Popover listing all team members with colored avatars for 1-click session switching. */
export function TeamHeaderPopover(props: PluginButtonContentProps & { client: PluginClientContext }) {
  return <KitProvider colors={props.theme.colors} compact={props.layout.compact}><Members {...props} /></KitProvider>;
}
function Members({ client, close, ...props }: PluginButtonContentProps & { client: PluginClientContext }) {
  const { t } = useTranslation(messages), { colors, compact } = useKit();
  const { query, data, members, visuals, activeId } = useMembers(props, client), team = data?.team;
  const roles = new Map((team?.roles ?? []).map(role => [role.id, role.name || role.id]));
  const states = new Map((data?.members ?? []).map(state => [state.id, state]));
  const ink = { statusDanger: colors.danger, statusWarning: colors.warning, foregroundMuted: colors.muted };
  return <View style={{ /* On a phone it is a sheet. */ width: compact ? "100%" : 320, maxHeight: compact ? undefined : MAX_HEIGHT, padding: space.sm, backgroundColor: colors.raw.surface0, gap: space.sm }}>
    <View style={{ flexDirection: "row", alignItems: "baseline", gap: space.sm, paddingHorizontal: space.sm }}>
      <Text accessibilityRole="header" numberOfLines={2} style={{ ...type.card, flex: 1, color: colors.text }}>{team ? data?.workspace ?? team.workspace : t("research.header.title")}</Text>
      {team && <Text style={{ ...type.small, color: colors.muted }}>{t("research.ui.memberCount", { count: members.length })}</Text>}
    </View>
    {!team ? query.isError ? <View style={{ padding: space.sm }}><Notice inCard tone="danger" text={String(query.error)} /></View>
      : <Text style={{ ...type.body, padding: space.sm, color: colors.muted }}>{t(query.isLoading ? "loading" : "research.noTeam")}</Text>
      /* Half of a row at the end shows that the list goes on. */
      : <ScrollView style={{ flexGrow: 0, flexShrink: 1, maxHeight: ROW * 5.5 }}>
        {members.map(member => {
          const visual = visuals.get(member.id, member.name ?? member.id), state = states.get(member.id), current = activeId === member.id;
          const status = state?.error ? "error" : state?.status ?? "missing", off = !state?.agentId, tone = memberStatusTone(status);
          const name = member.name ?? member.id, role = member.id === team.orchestratorMemberId ? t("orchestrator") : roles.get(member.roleId) ?? member.roleId;
          return <Press key={member.id} disabled={off} {...a11yState({ selected: current, disabled: off })}
            accessibilityLabel={[name, role, t(memberStatusLabel(status)), current && t("research.header.active")].filter(Boolean).join(", ")}
            onPress={() => {
              close();
              if (state?.agentId) void client.composers({ agentId: state.agentId })[0]?.focus().catch(() => {});
            }}
            style={({ hovered, pressed }) => ({ ...row, backgroundColor: pressed ? colors.fillHover : hovered || current ? colors.fill : "transparent" })}>
            <MemberAvatar visual={visual} size={32} />
            <View style={{ flex: 1, minWidth: 0 }}>
              <View style={{ flexDirection: "row", alignItems: "center", gap: space.xs }}>
                <Text numberOfLines={1} style={{ ...type.strong, flexShrink: 1, color: off ? colors.muted : colors.text }}>{name}</Text>
                {visual.isOrchestrator && <View style={{ flexShrink: 0 }}><Icon name="Crown" size={14} color={colors.muted} /></View>}
              </View>
              <Text numberOfLines={2} style={{ ...type.small, color: colors.muted }}>{role} · <Text style={{ color: tone ? ink[tone] : colors.muted }}>{t(memberStatusLabel(status))}</Text></Text>
            </View>
            {current && <View style={{ flexShrink: 0, flexDirection: "row", alignItems: "center", gap: space.xs }}>
              <Icon name="Check" size={16} color={colors.accent} /><Text style={{ ...type.smallStrong, color: colors.text }}>{t("research.header.active")}</Text>
            </View>}
          </Press>;
        })}
      </ScrollView>}
    <View style={{ borderTopWidth: hairline, borderColor: colors.border, paddingTop: space.sm }}>
      {([["agent-dashboard", "Network", t("dashboardTitle")], ["team", "Settings", t("research.ui.openConfiguration")]] as const).map(([id, icon, label]) => <Press key={id}
        accessibilityLabel={label} onPress={() => { close(); client.openPanel(id, { workspaceId: props.workspaceId }); }}
        style={({ hovered, pressed }) => ({ ...row, minHeight: compact ? 44 : 36, backgroundColor: pressed ? colors.fillHover : hovered ? colors.fill : "transparent" })}>
        <Icon name={icon} size={16} color={colors.muted} />
        <Text style={{ ...type.body, flex: 1, minWidth: 0, color: colors.text }}>{label}</Text>
        <Icon name="ChevronRight" size={16} color={colors.muted} />
      </Press>)}
    </View>
  </View>;
}
