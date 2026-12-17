import { useTranslation } from "@getpaseo/plugin/client";
import { useState } from "react";
import { Text, View } from "react-native";
import { PASEO_READ_TOOLS, SwarmGrantSchema, type SwarmGrant } from "../shared/swarm-grants";
import { messages } from "./i18n";
import { InfoTip } from "./InfoTip";
import { Button, MenuIconButton, Segmented } from "./kit/controls";
import { Card, Notice, Section, SwitchRow } from "./kit/layout";
import { CardText, CheckRow, ExpandRow, Field } from "./kit/rows";
import { space, type, useKit } from "./kit/theme";
import { addRoleGrants, capabilities, defaultRoleGrants, differsFromDefault, permissionGroups, removeRoleRecipient, serializeRoleGrants, type Capability } from "./role-permissions";

const capabilityKeys = {
  "team.message": "teamMessage", "swarm.propose": "swarmPropose", "swarm.spawn": "swarmSpawn", "paseo.read": "paseoRead",
  "files.read": "filesRead", "files.write": "filesWrite", shell: "shell", "web.search": "webSearch", "web.fetch": "webFetch",
} as const;
const scopeCapabilities: readonly Capability[] = ["team.message", "paseo.read", "files.read", "files.write", "web.fetch"];

/** The permissions of a Role in one line. */
export function usePermissionSummary() {
  const { t } = useTranslation(messages);
  return (grants: SwarmGrant[] | undefined, isOrchestratorRole: boolean) => {
    const effective = grants ?? defaultRoleGrants(isOrchestratorRole);
    const enabled = capabilities.filter(capability => effective.some(grant => grant.capability === capability))
      .map(capability => t(`permissions.capabilities.${capabilityKeys[capability]}.label`));
    return `${t(grants === undefined ? "permissions.default" : "permissions.custom")} · ${enabled.join(", ") || t("permissions.none")}`;
  };
}

function GrantScope({ capability, name, grants, memberIds, memberNames, open, onOpen, onChange, onRemoveRecipient }: {
  capability: Capability; name: string; grants: SwarmGrant[]; memberIds: readonly string[]; memberNames?: ReadonlyMap<string, string>; open: boolean; onOpen(): void;
  onChange(grant: SwarmGrant | undefined): void; onRemoveRecipient(recipient: string): void;
}) {
  const { t } = useTranslation(messages), { colors } = useKit();
  const scopes = grants.map(grant => "scope" in grant ? grant.scope : undefined);
  const byGrant = scopes.filter(Array.isArray);
  const values: string[] | undefined = byGrant.length !== scopes.length ? undefined
    : byGrant.length === 1 ? byGrant[0] : [...new Set(byGrant.flat())];
  const chosen = values?.filter(value => value.trim()) ?? [];
  // A YAML list may contain both unrestricted and scoped entries for this capability.
  // Keep unknown scoped IDs removable even when an unrestricted entry also exists.
  const unknown = capability === "team.message" ? [...new Set(byGrant.flat().filter(value => !memberIds.includes(value)))] : [];
  const everything = t(capability === "team.message" ? "permissions.allMembers" : capability === "paseo.read" ? "permissions.allTools" : capability === "web.fetch" ? "permissions.allHosts" : "permissions.allPaths");
  // The grant holds IDs. People know the members by name.
  const nameOf = (value: string) => capability === "team.message" && memberNames?.get(value) || value;
  const list = () => {
    const choices = capability === "team.message" ? [...new Set([...memberIds, ...unknown])] : PASEO_READ_TOOLS;
    const update = (next: string[]) => {
      const grant = SwarmGrantSchema.safeParse(next.length ? { capability, scope: next } : { capability });
      if (grant.success) onChange(grant.data);
    };
    return <>
      <CheckRow label={everything} checked={!values?.length} detail={[t("permissions.emptyScope"), ...(capability === "paseo.read" ? [t("permissions.paseoScope")] : [])].join(" ")} onPress={() => update([])} />
      {choices.map(choice => {
        const gone = unknown.includes(choice), shown = nameOf(choice), id = shown === choice ? undefined : choice, checked = gone || (values?.includes(choice) ?? false);
        return <CheckRow key={choice} label={shown} detail={id} name={id && `${shown}, ${id}`} checked={checked} warning={gone ? t("permissions.unknownRecipient") : undefined} onPress={() => {
          if (!checked) { update([...(values ?? []), choice]); return; }
          if (capability === "team.message") { onRemoveRecipient(choice); return; }
          const remaining = values?.filter(value => value !== choice) ?? [];
          if (remaining.length) update(remaining);
          else onChange(undefined);
        }} />;
      })}
    </>;
  };
  const lines = () => {
    if (capability !== "files.read" && capability !== "files.write" && capability !== "web.fetch") return null;
    const label = t(capability === "web.fetch" ? "permissions.hosts" : "permissions.globs");
    return <CardText>
      <Text style={{ ...type.small, color: colors.muted }}>{label}. {t("permissions.emptyScope")}</Text>
      <Field plain label={label} value={values?.join("\n") ?? ""} lines={3} onChange={text => onChange({ capability, scope: text.split("\n") })} />
    </CardText>;
  };
  return <View style={{ paddingLeft: space.lg }}>
    <ExpandRow label={t("permissions.appliesTo")} name={t("permissions.scopeFor", { capability: name })} value={chosen.length ? chosen.map(nameOf).join(", ") : everything}
      warning={unknown.length ? t("permissions.unknownIds", { ids: unknown.join(", ") }) : undefined} open={open} onPress={onOpen}>
      {capability === "team.message" || capability === "paseo.read" ? list() : lines()}
    </ExpandRow>
  </View>;
}

export function RolePermissions({ grants, isOrchestratorRole, sharedRoleMembers, memberIds, memberNames, onChange }: {
  grants: SwarmGrant[] | undefined; isOrchestratorRole: boolean; sharedRoleMembers: readonly string[];
  memberIds: readonly string[]; memberNames?: ReadonlyMap<string, string>; onChange(grants: SwarmGrant[] | undefined): void;
}) {
  const { t } = useTranslation(messages), { colors } = useKit();
  const [confirm, setConfirm] = useState<"default" | "custom">();
  const [expanded, setExpanded] = useState<Capability>();
  const defaults = defaultRoleGrants(isOrchestratorRole);
  const mode = grants === undefined ? "default" : "custom";
  const spawnEnabled = grants?.some(grant => grant.capability === "swarm.spawn") ?? false;
  const applyMode = (next: "default" | "custom") => {
    setConfirm(undefined);
    setExpanded(undefined);
    onChange(next === "default" ? undefined : defaults);
  };
  const chooseMode = (next: "default" | "custom") => {
    if (next === mode) { setConfirm(undefined); return; }
    if ((sharedRoleMembers.length && (next === "custom" || isOrchestratorRole)) ||
        (grants && differsFromDefault(serializeRoleGrants(grants), defaults))) setConfirm(next);
    else applyMode(next);
  };
  /** For the whole Role, or for one group. */
  const bulk = (set: readonly Capability[], group?: string) => <MenuIconButton label={t("editor.more", { name: group ?? t("permissions.title") })} entries={[
    { id: "all", icon: "CheckCheck", label: group ? t("permissions.selectGroup", { group }) : t("permissions.selectAll"), onPress: () => onChange(addRoleGrants(grants ?? [], set)) },
    { id: "none", icon: "X", label: group ? t("permissions.clearGroup", { group }) : t("permissions.clearAll"), onPress: () => {
      if (expanded && set.includes(expanded)) setExpanded(undefined);
      onChange(grants?.filter(grant => !set.includes(grant.capability)) ?? []);
    } },
  ]} />;
  const row = (capability: Capability) => {
    const rows = grants!.filter(grant => grant.capability === capability), checked = rows.length > 0, key = capabilityKeys[capability];
    const label = t(`permissions.capabilities.${key}.label`);
    const warning = !checked ? undefined : capability === "shell" || capability === "paseo.read" ? t(`permissions.capabilities.${capabilityKeys[capability]}.warning`)
      : capability === "web.fetch" && rows.some(grant => grant.capability === "web.fetch" && grant.scope?.some(host => host.trim())) ? t("permissions.capabilities.webFetch.warning") : undefined;
    return <View key={capability}>
      <SwitchRow label={label} hint={t(`permissions.short.${key}`)} warning={warning} value={checked} beside={<InfoTip label={label} text={t(`permissions.capabilities.${key}.help`)} colors={colors.raw} />} onValueChange={on => {
        if (!on && expanded === capability) setExpanded(undefined);
        onChange(on ? addRoleGrants(grants!, [capability]) : grants!.filter(grant => grant.capability !== capability));
      }} />
      {checked && scopeCapabilities.includes(capability) && <GrantScope capability={capability} name={label} grants={rows} memberIds={memberIds} memberNames={memberNames} open={expanded === capability} onOpen={() => setExpanded(expanded === capability ? undefined : capability)}
        onRemoveRecipient={recipient => {
          const next = removeRoleRecipient(grants!, recipient);
          if (!next.some(grant => grant.capability === capability)) setExpanded(undefined);
          onChange(next);
        }}
        onChange={next => {
          if (!next) setExpanded(undefined);
          onChange(grants!.flatMap(grant => grant.capability !== capability ? [grant] : next && grant === rows[0] ? [next] : []));
        }} />}
    </View>;
  };
  return <>
    <Section title={t("permissions.title")} action={grants && bulk(capabilities)}>
      <Card>
        <Segmented label={t("permissions.title")} value={mode} onChange={chooseMode} options={(["default", "custom"] as const).map(value => ({ value, label: t(`permissions.${value}`) }))} />
        <Text style={{ ...type.small, color: colors.muted }}>{t(mode === "default" ? "permissions.defaultHelp" : "permissions.customHelp")}</Text>
        {confirm && <Notice inCard tone="warning" action={<View style={{ flexDirection: "row", flexWrap: "wrap", gap: space.sm }}>
          <Button label={t("review.cancel")} onPress={() => setConfirm(undefined)} />
          <Button label={t(confirm === "custom" ? "permissions.useCustom" : "permissions.useDefault")} onPress={() => applyMode(confirm)} />
        </View>} text={confirm === "default" ? t("permissions.confirmDefault") : t(isOrchestratorRole ? "permissions.sharedRoleWarning" : "permissions.sharedRoleApplies", { members: sharedRoleMembers.join(", ") })} />}
      </Card>
    </Section>
    {grants && (Object.keys(permissionGroups) as (keyof typeof permissionGroups)[]).map(group => {
      const set = permissionGroups[group] as readonly Capability[], label = t(`permissions.groups.${group}`);
      return <Section part key={group} title={label} tip={group === "workspace" ? t("permissions.workspaceHelp") : undefined} action={bulk(set, label)}>
        <Card rows>
          {group === "workspace" && spawnEnabled && !grants.some(grant => set.includes(grant.capability)) && <CardText><Notice inCard standing tone="warning" text={t("permissions.noWorkspaceGrants")} /></CardText>}
          {set.map(row)}
        </Card>
      </Section>;
    })}
  </>;
}
