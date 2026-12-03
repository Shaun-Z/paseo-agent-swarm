import type {
  PluginButtonContentProps,
  PluginButtonIconProps,
  PluginClientContext,
} from "@getpaseo/plugin/client";
import { useComposers, useTranslation } from "@getpaseo/plugin/client";
import { Icon } from "@getpaseo/plugin/client/ui";
import { useEffect, useMemo } from "react";
import { Pressable, ScrollView, Text, View } from "react-native";
import { withAlpha } from "../shared/color";
import { buildMemberVisuals } from "../shared/member-identity";
import { messages } from "./i18n";
import { MemberAvatar, useProviderIcons } from "./MemberAvatar";
import { useResearch } from "./ResearchTeam";

const STATUS_KEYS = {
  missing: "research.status.missing",
  initializing: "research.status.initializing",
  idle: "research.status.idle",
  running: "research.status.running",
  closed: "research.status.closed",
  error: "research.status.error",
  attention: "research.status.attention",
} as const;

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

/** Header button icon showing the active member's colored avatar, or a cluster of team color dots. */
export function TeamHeaderIcon({
  client,
  onLabelChange,
  ...props
}: PluginButtonIconProps & {
  client: PluginClientContext;
  onLabelChange: (label: string | undefined) => void;
}) {
  const c = props.theme.colors;
  const query = useResearch({ workspaceId: props.workspaceId });
  const data = query.data;
  const team = useMemo(() => data?.team ? { ...data.team, members: [...data.team.members, ...data.generatedMembers ?? []] } : null,
    [data?.team, data?.generatedMembers]);
  const [focused] = useComposers({ focused: true });
  const providerIcons = useProviderIcons();

  const activeMemberId = resolveActiveMemberId(props, data, focused, client);
  const liveProviders = useMemo(() => {
    const map = new Map<string, string>();
    for (const state of data?.members ?? []) {
      if (state.sessionSettings?.provider) map.set(state.id, state.sessionSettings.provider);
    }
    return map;
  }, [data?.members]);
  const visuals = useMemo(
    () => buildMemberVisuals({
      members: (team?.members ?? []).map(member => ({
        ...member,
        provider: liveProviders.get(member.id) ?? member.launchSnapshot.provider,
      })),
      orchestratorMemberId: team?.orchestratorMemberId ?? "",
      colors: c,
      providerIcons,
    }),
    [team?.members, team?.orchestratorMemberId, c, liveProviders, providerIcons],
  );
  const orderedMembers = useMemo(() => {
    if (!team) return [];
    const lead = team.members.find(member => member.id === team.orchestratorMemberId);
    const others = team.members.filter(member => member.id !== team.orchestratorMemberId);
    return lead ? [lead, ...others] : others;
  }, [team]);

  const activeMember = activeMemberId
    ? team?.members.find(member => member.id === activeMemberId) ?? null
    : null;
  const nextLabel = activeMember ? (activeMember.name ?? activeMember.id) : undefined;

  useEffect(() => {
    onLabelChange(nextLabel);
  }, [nextLabel, onLabelChange]);

  const boxSize = Math.max(18, props.size);

  if (activeMember) {
    const mv = visuals.get(activeMember.id, activeMember.name ?? activeMember.id);
    return <MemberAvatar visual={mv} size={boxSize} />;
  }

  if (orderedMembers.length > 0) {
    const dotSize = orderedMembers.length <= 2 ? Math.max(7, Math.floor(boxSize * 0.42)) : Math.max(6, Math.floor((boxSize - 4) / 2));
    return (
      <View
        style={{
          width: boxSize,
          height: boxSize,
          flexDirection: "row",
          flexWrap: "wrap",
          alignItems: "center",
          justifyContent: "center",
          alignContent: "center",
          gap: 2,
        }}
      >
        {orderedMembers.slice(0, 4).map(member => {
          const mv = visuals.get(member.id, member.name ?? member.id);
          return (
            <View
              key={member.id}
              style={{
                width: dotSize,
                height: dotSize,
                borderRadius: dotSize / 2,
                backgroundColor: mv.avatarBg,
              }}
            />
          );
        })}
      </View>
    );
  }

  return <Icon name="Users" size={props.size} color={props.color} />;
}

/** Popover listing all team members with colored avatars for 1-click session switching. */
export function TeamHeaderPopover({
  client,
  close,
  ...props
}: PluginButtonContentProps & {
  client: PluginClientContext;
}) {
  const { t } = useTranslation(messages);
  const c = props.theme.colors;
  const query = useResearch({ workspaceId: props.workspaceId });
  const data = query.data;
  const team = useMemo(() => data?.team ? { ...data.team, members: [...data.team.members, ...data.generatedMembers ?? []] } : null,
    [data?.team, data?.generatedMembers]);
  const [focused] = useComposers({ focused: true });
  const providerIcons = useProviderIcons();

  const activeMemberId = resolveActiveMemberId(props, data, focused, client);
  const liveProviders = useMemo(() => {
    const map = new Map<string, string>();
    for (const state of data?.members ?? []) {
      if (state.sessionSettings?.provider) map.set(state.id, state.sessionSettings.provider);
    }
    return map;
  }, [data?.members]);
  const visuals = useMemo(
    () => buildMemberVisuals({
      members: (team?.members ?? []).map(member => ({
        ...member,
        provider: liveProviders.get(member.id) ?? member.launchSnapshot.provider,
      })),
      orchestratorMemberId: team?.orchestratorMemberId ?? "",
      colors: c,
      providerIcons,
    }),
    [team?.members, team?.orchestratorMemberId, c, liveProviders, providerIcons],
  );
  const orderedMembers = useMemo(() => {
    if (!team) return [];
    const lead = team.members.find(member => member.id === team.orchestratorMemberId);
    const others = team.members.filter(member => member.id !== team.orchestratorMemberId);
    return lead ? [lead, ...others] : others;
  }, [team]);

  const roleNames = useMemo(
    () => new Map((team?.roles ?? []).map(role => [role.id, role.name || role.id] as const)),
    [team?.roles],
  );
  const memberStates = useMemo(
    () => new Map((data?.members ?? []).map(state => [state.id, state] as const)),
    [data?.members],
  );

  const quickLinks = [
    { id: "agent-dashboard", icon: "Network", label: t("dashboardTitle") },
    { id: "team", icon: "Users", label: t("panelTitle") },
  ] as const;

  return (
    <View
      style={{
        width: props.layout.compact ? 286 : 320,
        maxWidth: "100%",
        backgroundColor: c.surface0,
        gap: 8,
      }}
    >
      <View style={{ gap: 2 }}>
        <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
          <Text numberOfLines={1} style={{ color: c.foreground, fontSize: 13.5, fontWeight: "700", flex: 1 }}>
            {team ? (data?.workspace ?? team.workspace) : t("research.header.title")}
          </Text>
          {team ? (
            <Text style={{ color: c.foregroundMuted, fontSize: 11 }}>
              {t("research.ui.memberCount", { count: team.members.length })}
            </Text>
          ) : null}
        </View>
        <Text style={{ color: c.foregroundMuted, fontSize: 11 }}>{t("research.header.switchHint")}</Text>
      </View>

      {query.isLoading && !data ? (
        <Text style={{ color: c.foregroundMuted, fontSize: 12, paddingVertical: 8 }}>{t("loading")}</Text>
      ) : !team ? (
        <Text style={{ color: c.foregroundMuted, fontSize: 12, paddingVertical: 8 }}>{t("research.noTeam")}</Text>
      ) : (
        <ScrollView style={{ maxHeight: 320 }} contentContainerStyle={{ gap: 6 }}>
          {orderedMembers.map(member => {
            const mv = visuals.get(member.id, member.name ?? member.id);
            const state = memberStates.get(member.id);
            const isCurrent = activeMemberId === member.id;
            const roleLabel = member.id === team.orchestratorMemberId
              ? t("orchestrator")
              : (roleNames.get(member.roleId) ?? member.roleId);
            const statusKey = STATUS_KEYS[(state?.status ?? "missing") as keyof typeof STATUS_KEYS] ?? STATUS_KEYS.error;
            const canFocus = Boolean(state?.agentId);

            return (
              <Pressable
                key={member.id}
                accessibilityRole="button"
                accessibilityState={{ selected: isCurrent, disabled: !canFocus }}
                disabled={!canFocus}
                onPress={() => {
                  close();
                  if (state?.agentId) {
                    void client.composers({ agentId: state.agentId })[0]?.focus().catch(() => {});
                  }
                }}
                style={({ pressed }) => ({
                  flexDirection: "row",
                  alignItems: "center",
                  gap: 9,
                  paddingHorizontal: 10,
                  paddingVertical: 8,
                  borderRadius: 9,
                  borderWidth: isCurrent ? 1.5 : 1,
                  borderColor: isCurrent ? mv.avatarBg : mv.bubbleBorder,
                  borderLeftWidth: mv.isOrchestrator ? 4 : 3,
                  borderLeftColor: mv.avatarBg,
                  backgroundColor: isCurrent
                    ? mv.badgeBg
                    : (pressed ? withAlpha(mv.avatarBg, 0.16) : mv.bubbleBg),
                  opacity: canFocus ? 1 : 0.6,
                })}
              >
                <MemberAvatar visual={mv} size={26} />
                <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
                  <View style={{ flexDirection: "row", alignItems: "center", gap: 4 }}>
                    {mv.isOrchestrator ? <Icon name="Crown" size={11} color={mv.nameColor} /> : null}
                    <Text numberOfLines={1} style={{ color: mv.nameColor, fontSize: 13, fontWeight: "700", flexShrink: 1 }}>
                      {member.name ?? member.id}
                    </Text>
                    {isCurrent ? (
                      <View style={{ paddingHorizontal: 5, paddingVertical: 1, borderRadius: 4, backgroundColor: withAlpha(mv.avatarBg, 0.22) }}>
                        <Text style={{ color: mv.nameColor, fontSize: 9.5, fontWeight: "700" }}>
                          {t("research.header.active")}
                        </Text>
                      </View>
                    ) : null}
                  </View>
                  <Text numberOfLines={1} style={{ color: c.foregroundMuted, fontSize: 11 }}>
                    {roleLabel} · {t(statusKey)}
                  </Text>
                </View>
                {canFocus ? (
                  <Icon name="ChevronRight" size={14} color={isCurrent ? mv.nameColor : c.foregroundMuted} />
                ) : null}
              </Pressable>
            );
          })}
        </ScrollView>
      )}

      <View
        style={{
          flexDirection: "row",
          flexWrap: "wrap",
          gap: 6,
          borderTopWidth: 1,
          borderColor: c.border,
          paddingTop: 8,
        }}
      >
        {quickLinks.map(link => (
          <Pressable
            key={link.id}
            accessibilityRole="button"
            onPress={() => {
              close();
              client.openPanel(link.id, { workspaceId: props.workspaceId });
            }}
            style={({ pressed }) => ({
              flexDirection: "row",
              alignItems: "center",
              gap: 4,
              paddingHorizontal: 8,
              paddingVertical: 5,
              borderRadius: 6,
              borderWidth: 1,
              borderColor: c.border,
              backgroundColor: pressed ? c.surface2 : c.surface1,
            })}
          >
            <Icon name={link.icon} size={12} color={c.foregroundMuted} />
            <Text style={{ color: c.foreground, fontSize: 11, fontWeight: "600" }}>{link.label}</Text>
          </Pressable>
        ))}
      </View>
    </View>
  );
}
