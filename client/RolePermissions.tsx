import { useTranslation } from "@getpaseo/plugin/client";
import { useState } from "react";
import { Pressable, Text, TextInput, View } from "react-native";
import { PASEO_READ_TOOLS, SwarmGrantSchema, type SwarmGrant } from "../shared/swarm-grants";
import { messages } from "./i18n";
import { addRoleGrants, capabilities, defaultRoleGrants, differsFromDefault, permissionGroups, removeRoleRecipient, serializeRoleGrants, type Capability } from "./role-permissions";
import { TeamAction, type TeamColors } from "./TeamControls";

const capabilityKeys = {
  "team.message": "teamMessage", "swarm.propose": "swarmPropose", "swarm.spawn": "swarmSpawn", "paseo.read": "paseoRead",
  "files.read": "filesRead", "files.write": "filesWrite", shell: "shell", "web.search": "webSearch", "web.fetch": "webFetch",
} as const;
const scopeCapabilities: readonly Capability[] = ["team.message", "paseo.read", "files.read", "files.write", "web.fetch"];
const actionRow = { flexDirection: "row", flexWrap: "wrap", gap: 4, alignItems: "center" } as const;

export function RolePermissionSummary({ grants, isOrchestratorRole, colors }: {
  grants: SwarmGrant[] | undefined; isOrchestratorRole: boolean; colors: TeamColors;
}) {
  const { t } = useTranslation(messages);
  const effective = grants ?? defaultRoleGrants(isOrchestratorRole);
  const enabled = capabilities.filter(capability => effective.some(grant => grant.capability === capability))
    .map(capability => t(`permissions.capabilities.${capabilityKeys[capability]}.label`));
  return <Text style={{ color: colors.foregroundMuted, fontSize: 12 }}>
    {t(grants === undefined ? "permissions.default" : "permissions.custom")} · {enabled.join(", ") || t("permissions.none")}
  </Text>;
}

export function SharedRolePermissionWarning({ members, isOrchestratorRole = true, colors }: {
  members: readonly string[]; isOrchestratorRole?: boolean; colors: TeamColors;
}) {
  const { t } = useTranslation(messages);
  if (!members.length) return null;
  return <Text style={{ color: colors.statusWarning }}>
    {t(isOrchestratorRole ? "permissions.sharedRoleWarning" : "permissions.sharedRoleApplies", { members: members.join(", ") })}
  </Text>;
}

function Check({ label, description, checked, onPress, colors }: {
  label: string; description?: string; checked: boolean; onPress(): void; colors: TeamColors;
}) {
  return <Pressable accessibilityRole="checkbox" accessibilityLabel={label} accessibilityHint={description}
    accessibilityState={{ checked }} onPress={onPress} style={{
      flexDirection: "row", alignItems: "flex-start", gap: 9, paddingVertical: 6, minHeight: 32,
    }}>
    <View style={{ width: 18, height: 18, borderWidth: 1, borderRadius: 4, alignItems: "center", justifyContent: "center",
      borderColor: checked ? colors.accent : colors.border, backgroundColor: checked ? colors.accent : colors.surface0 }}>
      {checked && <Text style={{ color: colors.accentForeground, fontSize: 12 }}>✓</Text>}
    </View>
    <View style={{ flex: 1, gap: 2 }}>
      <Text style={{ color: colors.foreground }}>{label}</Text>
      {!!description && <Text style={{ color: colors.foregroundMuted, fontSize: 12 }}>{description}</Text>}
    </View>
  </Pressable>;
}

function GrantScope({ capability, grants, memberIds, onChange, onRemoveRecipient, colors }: {
  capability: Capability; grants: SwarmGrant[]; memberIds: readonly string[]; onChange(grant: SwarmGrant | undefined): void;
  onRemoveRecipient(recipient: string): void; colors: TeamColors;
}) {
  const { t } = useTranslation(messages);
  const scopes = grants.map(grant => "scope" in grant ? grant.scope : undefined);
  const byGrant = scopes.filter(Array.isArray);
  const values: string[] | undefined = byGrant.length !== scopes.length ? undefined
    : byGrant.length === 1 ? byGrant[0] : [...new Set(byGrant.flat())];
  const scopeHint = <Text style={{ color: colors.foregroundMuted, fontSize: 12 }}>{t("permissions.emptyScope")}</Text>;
  if (capability === "team.message" || capability === "paseo.read") {
    // A YAML list may contain both unrestricted and scoped entries for this capability.
    // Keep unknown scoped IDs removable even when an unrestricted entry also exists.
    const unknownRecipients = capability === "team.message" ? byGrant.flat().filter(value => !memberIds.includes(value)) : [];
    const choices = capability === "team.message" ? [...new Set([...memberIds, ...unknownRecipients])] : PASEO_READ_TOOLS;
    const update = (next: string[]) => {
      const grant = SwarmGrantSchema.safeParse(next.length ? { capability, scope: next } : { capability });
      if (grant.success) onChange(grant.data);
    };
    return <View style={{ gap: 4 }}>
      {scopeHint}
      {capability === "paseo.read" && <Text style={{ color: colors.foregroundMuted, fontSize: 12 }}>{t("permissions.paseoScope")}</Text>}
      <Check label={t(capability === "team.message" ? "permissions.allMembers" : "permissions.allTools")} checked={!values?.length}
        onPress={() => update([])} colors={colors} />
      {choices.map(choice => {
        const unknown = unknownRecipients.includes(choice);
        const checked = unknown || (values?.includes(choice) ?? false);
        return <Check key={choice} label={choice} checked={checked} colors={colors}
          description={unknown ? t("permissions.unknownRecipient") : undefined}
          onPress={() => {
            if (!checked) { update([...(values ?? []), choice]); return; }
            if (capability === "team.message") { onRemoveRecipient(choice); return; }
            const remaining = values?.filter(value => value !== choice) ?? [];
            if (remaining.length) update(remaining);
            else onChange(undefined);
          }} />;
      })}
    </View>;
  }
  if (capability !== "files.read" && capability !== "files.write" && capability !== "web.fetch") return null;
  const label = t(capability === "web.fetch" ? "permissions.hosts" : "permissions.globs");
  return <View style={{ gap: 4 }}>
    <Text style={{ color: colors.foreground }}>{label}</Text>
    {scopeHint}
    <TextInput accessibilityLabel={label} value={values?.join("\n") ?? ""} multiline autoCorrect={false} autoCapitalize="none"
      onChangeText={text => onChange({ capability, scope: text.split("\n") })}
      style={{ color: colors.foreground, backgroundColor: colors.surface0, borderColor: colors.border, borderWidth: 1,
        borderRadius: 6, padding: 8, minHeight: 56, textAlignVertical: "top" }} />
  </View>;
}

export function RolePermissions({ grants, isOrchestratorRole, sharedRoleMembers, memberIds, onChange, colors }: {
  grants: SwarmGrant[] | undefined; isOrchestratorRole: boolean; sharedRoleMembers: readonly string[];
  memberIds: readonly string[]; onChange(grants: SwarmGrant[] | undefined): void; colors: TeamColors;
}) {
  const { t } = useTranslation(messages);
  const [confirm, setConfirm] = useState<"default" | "custom">();
  const [expanded, setExpanded] = useState<Capability>();
  const [workspaceOpen, setWorkspaceOpen] = useState<boolean>();
  const defaults = defaultRoleGrants(isOrchestratorRole);
  const mode = grants === undefined ? "default" : "custom";
  const spawnEnabled = grants?.some(grant => grant.capability === "swarm.spawn") ?? false;
  const workspaceExpanded = workspaceOpen ?? spawnEnabled;
  const applyMode = (next: "default" | "custom") => {
    setConfirm(undefined);
    setExpanded(undefined);
    setWorkspaceOpen(undefined);
    onChange(next === "default" ? undefined : defaults);
  };
  const chooseMode = (next: "default" | "custom") => {
    if (next === mode) { setConfirm(undefined); return; }
    if ((sharedRoleMembers.length && (next === "custom" || isOrchestratorRole)) ||
        (grants && differsFromDefault(serializeRoleGrants(grants), defaults))) setConfirm(next);
    else applyMode(next);
  };
  const bulkActions = (set: readonly Capability[], group?: string) => <View style={actionRow}>
    <TeamAction label={group ? t("permissions.selectGroup", { group }) : t("permissions.selectAll")} icon="Check"
      colors={colors} onPress={() => onChange(addRoleGrants(grants ?? [], set))} />
    <TeamAction label={group ? t("permissions.clearGroup", { group }) : t("permissions.clearAll")} icon="X"
      colors={colors} onPress={() => {
        if (expanded && set.includes(expanded)) setExpanded(undefined);
        onChange(grants?.filter(grant => !set.includes(grant.capability)) ?? []);
      }} />
  </View>;
  return <View style={{ gap: 8 }}>
    <Text style={{ color: colors.foreground, fontWeight: "600" }}>{t("permissions.title")}</Text>
    <View style={actionRow}>
      {(["default", "custom"] as const).map(option => <Pressable key={option} accessibilityRole="radio"
        accessibilityState={{ checked: option === mode }} onPress={() => chooseMode(option)}
        style={{ borderWidth: 1, borderColor: option === mode ? colors.accent : colors.border, padding: 8, borderRadius: 6 }}>
        <Text style={{ color: option === mode ? colors.accent : colors.foreground }}>{t(`permissions.${option}`)}</Text>
      </Pressable>)}
    </View>
    <Text style={{ color: colors.foregroundMuted, fontSize: 12 }}>
      {t(mode === "default" ? "permissions.defaultHelp" : "permissions.customHelp")}
    </Text>
    {confirm && <View style={{ gap: 4 }}>
      {confirm === "custom" ? <SharedRolePermissionWarning members={sharedRoleMembers} isOrchestratorRole={isOrchestratorRole} colors={colors} />
        : <Text style={{ color: colors.statusWarning }}>{t("permissions.confirmDefault")}</Text>}
      <View style={actionRow}>
        <TeamAction label={t(confirm === "custom" ? "permissions.useCustom" : "permissions.useDefault")} icon="Check"
          colors={colors} onPress={() => applyMode(confirm)} />
        <TeamAction label={t("review.cancel")} icon="X" colors={colors} onPress={() => setConfirm(undefined)} />
      </View>
    </View>}
    {grants && <>
      {bulkActions(capabilities)}
      {(Object.keys(permissionGroups) as (keyof typeof permissionGroups)[]).map(group => {
        const set = permissionGroups[group] as readonly Capability[];
        const label = t(`permissions.groups.${group}`);
        const expandedGroup = group !== "workspace" || workspaceExpanded;
        return <View key={group} style={{ gap: 4, borderColor: colors.border, borderTopWidth: 1, paddingTop: 8 }}>
          {group === "workspace" ? <>
            <Pressable accessibilityRole="button" accessibilityLabel={label} accessibilityState={{ expanded: workspaceExpanded }}
              onPress={() => setWorkspaceOpen(!workspaceExpanded)}>
              <Text style={{ color: colors.foreground, fontWeight: "600" }}>{label} {workspaceExpanded ? "▾" : "▸"}</Text>
            </Pressable>
            <Text style={{ color: colors.foregroundMuted, fontSize: 12 }}>{t("permissions.workspaceHelp")}</Text>
            {spawnEnabled && !grants.some(grant => set.includes(grant.capability)) &&
              <Text style={{ color: colors.statusWarning }}>{t("permissions.noWorkspaceGrants")}</Text>}
          </> : <Text style={{ color: colors.foreground, fontWeight: "600" }}>{label}</Text>}
          {expandedGroup && bulkActions(set, label)}
          {expandedGroup && set.map(capability => {
            const rows = grants.filter(grant => grant.capability === capability);
            const checked = rows.length > 0;
            const label = t(`permissions.capabilities.${capabilityKeys[capability]}.label`);
            const providerWarning = capability === "shell" || capability === "paseo.read"
              ? t(`permissions.capabilities.${capabilityKeys[capability]}.warning`)
              : capability === "web.fetch" && rows.some(grant =>
                grant.capability === "web.fetch" && grant.scope?.some(host => host.trim()))
                ? t("permissions.capabilities.webFetch.warning") : undefined;
            return <View key={capability} style={{ gap: 3 }}>
              <Check label={label} description={t(`permissions.capabilities.${capabilityKeys[capability]}.help`)}
                checked={checked} colors={colors} onPress={() => {
                  if (checked && expanded === capability) setExpanded(undefined);
                  onChange(checked ? grants.filter(grant => grant.capability !== capability) : addRoleGrants(grants, [capability]));
                }} />
              {checked && providerWarning && <Text style={{ paddingLeft: 27, color: colors.statusWarning, fontSize: 12 }}>{providerWarning}</Text>}
              {checked && scopeCapabilities.includes(capability) && <View style={{ paddingLeft: 27, gap: 4 }}>
                <Pressable accessibilityRole="button" accessibilityLabel={t("permissions.scopeFor", { capability: label })}
                  accessibilityState={{ expanded: expanded === capability }}
                  onPress={() => setExpanded(expanded === capability ? undefined : capability)}>
                  <Text style={{ color: colors.accent }}>{t("permissions.scopeFor", { capability: label })}</Text>
                </Pressable>
                {expanded === capability && <GrantScope capability={capability} grants={rows} memberIds={memberIds} colors={colors}
                  onRemoveRecipient={recipient => {
                    const next = removeRoleRecipient(grants, recipient);
                    if (!next.some(grant => grant.capability === capability)) setExpanded(undefined);
                    onChange(next);
                  }}
                  onChange={next => {
                    if (!next) setExpanded(undefined);
                    onChange(grants.flatMap(grant => grant.capability !== capability ? [grant] : next && grant === rows[0] ? [next] : []));
                  }} />}
              </View>}
            </View>;
          })}
        </View>;
      })}
    </>}
  </View>;
}
