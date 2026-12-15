import type { PluginWorkspacePanelProps } from "@getpaseo/plugin/client";
import { usePaseo, useRpc, useTranslation } from "@getpaseo/plugin/client";
import { useQuery } from "@tanstack/react-query";
import { Pressable, Text, TextInput, View } from "react-native";
import type { DraftMemberBackup } from "../shared/create-draft";
import { BACKUP_DEFAULT_FAILURE, BACKUP_DEFAULT_QUOTA, BACKUP_FAILURE_KEYS, backupAllowsMore, type BackupFailureKey } from "../shared/member-backup";
import type { Member } from "../shared/research-team";
import { researchBackupQuotaRpc } from "../shared/research-rpc";
import { providerCatalogEntries } from "../shared/provider-catalog";
import { messages } from "./i18n";
import { InfoTip } from "./InfoTip";
import { MemberLaunchEditor } from "./MemberLaunchEditor";
import { TeamAction } from "./TeamControls";

type Colors = PluginWorkspacePanelProps["theme"]["colors"];
type Launch = Member["launchSnapshot"];
type When = NonNullable<DraftMemberBackup["when"]>;
/** A validation issue below `members.<i>.backup`, with that prefix removed. */
export type BackupIssue = { path: readonly PropertyKey[]; params?: Record<string, unknown> };

/** A new backup starts with the three failure conditions at their defaults and no quota condition. */
export const newDraftBackup = (): DraftMemberBackup => ({ launch: { provider: "", model: "" }, when: { failure: { ...BACKUP_DEFAULT_FAILURE } } });

function Choice({ label, checked, disabled, change, colors: c }: { label: string; checked: boolean; disabled?: boolean; change(): void; colors: Colors }) {
  return <Pressable accessibilityRole="checkbox" accessibilityLabel={label} accessibilityState={{ checked, disabled }} disabled={disabled} onPress={change}
    style={{ flexDirection: "row", gap: 8, alignItems: "center", flexShrink: 1 }}>
    <View style={{ height: 16, width: 16, borderRadius: 4, borderWidth: 1, borderColor: checked ? c.accent : c.border, backgroundColor: checked ? c.accent : c.surface0 }} />
    <Text style={{ color: c.foreground, fontSize: 13, flexShrink: 1 }}>{label}</Text>
  </Pressable>;
}

function Small({ label, value, onChange, colors: c, placeholder }: { label: string; value: string; onChange(text: string): void; colors: Colors; placeholder?: string }) {
  return <TextInput accessibilityLabel={label} value={value} onChangeText={onChange} placeholder={placeholder} placeholderTextColor={c.foregroundMuted}
    autoCapitalize="none" autoCorrect={false} style={{ width: 72, color: c.foreground, fontSize: 13, padding: 8, borderWidth: 1, borderColor: c.border, borderRadius: 8, backgroundColor: c.surface0 }} />;
}

/** The member's backup launch and when the plugin may switch to it (REQ-1e). The condition for remaining quota does not act yet. */
export function MemberBackupEditor({ value, primary, cwd, colors: c, issues, onChange, disabled, notApplied }: {
  value: DraftMemberBackup | undefined; primary: Launch; cwd: string; colors: Colors; issues: readonly BackupIssue[];
  onChange(next: DraftMemberBackup | undefined): void; disabled?: boolean;
  /** The saved conditions do nothing yet. */
  notApplied?: boolean;
}) {
  const { t } = useTranslation(messages), paseo = usePaseo(), readQuota = useRpc(researchBackupQuotaRpc);
  // The same query as the launch editor's, so the catalog is fetched once.
  const catalog = useQuery({ queryKey: ["research-launch-providers", cwd], queryFn: () => paseo.providers.snapshot({ cwd }), staleTime: 30_000, enabled: !!value });
  const quotaOn = !!value?.when?.quota;
  const quota = useQuery({ queryKey: ["research-backup-quota"], queryFn: () => readQuota({}), staleTime: 120_000, retry: false, enabled: quotaOn });
  if (!value) return <View style={{ flexDirection: "row", alignItems: "center", gap: 4 }}>
    <TeamAction label={t("backup.add")} icon="LifeBuoy" colors={c} disabled={disabled} onPress={() => onChange(newDraftBackup())} />
    <InfoTip label={t("backup.add")} text={t("backup.hint")} colors={c} />
  </View>;
  const backup = value;
  const when = backup.when;
  const setWhen = (next: When | undefined) => {
    const updated: DraftMemberBackup = { ...backup, when: next };
    if (!next) delete updated.when;
    onChange(updated);
  };
  const setFailure = (key: BackupFailureKey, text: string | undefined) => {
    const failure = { ...when?.failure };
    if (text === undefined) delete failure[key]; else failure[key] = text;
    const next: When = { ...when, failure };
    if (!Object.keys(failure).length) delete next.failure;
    setWhen(next);
  };
  const setQuota = (quotaValue: When["quota"]) => {
    const next: When = { ...when, quota: quotaValue };
    if (!quotaValue) delete next.quota;
    setWhen(next);
  };
  const allowsMore = !!backup.launch.provider.trim() && backupAllowsMore(providerCatalogEntries(catalog.data), primary, backup.launch);
  const issueText = (issue: BackupIssue) => {
    const kind = issue.params?.kind, last = issue.path.at(-1);
    if (kind === "backupSameLaunch") return t("backup.error.sameLaunch");
    if (kind === "backupNoCondition") return t("backup.error.noCondition");
    if (kind === "backupDuration") return t("backup.error.duration");
    if (last === "remainingAtMost") return t("backup.error.percent");
    return undefined;
  };
  const errors = [...new Set(issues.flatMap(issue => issueText(issue) ?? []))];
  const quotaUnreadable = quotaOn && quota.data?.available === true && !quota.data.providers.includes(primary.provider.trim());
  return <View style={{ gap: 10, borderTopWidth: 1, borderColor: c.border, paddingTop: 10 }}>
    <View style={{ flexDirection: "row", alignItems: "center", gap: 4 }}>
      <Text style={{ color: c.foreground, fontWeight: "600", flex: 1 }}>{t("backup.title")}</Text>
      <InfoTip label={t("backup.title")} text={t("backup.hint")} colors={c} />
      <TeamAction label={t("backup.remove")} icon="Trash2" iconOnly danger colors={c} disabled={disabled} onPress={() => onChange(undefined)} />
    </View>
    <MemberLaunchEditor value={backup.launch} cwd={cwd} colors={c} description={t("backup.launchHint")} onChange={launch => onChange({ ...backup, launch })} />
    {allowsMore && <Text style={{ color: c.statusWarning, fontSize: 12 }}>{t("backup.allowsMore")}</Text>}
    <Choice label={t("backup.automatic")} checked={!!when} disabled={disabled} colors={c}
      change={() => setWhen(when ? undefined : { failure: { ...BACKUP_DEFAULT_FAILURE } })} />
    {!when && <Text style={{ color: c.foregroundMuted, fontSize: 12 }}>{t("backup.noAutomatic")}</Text>}
    {when && notApplied && <Text style={{ color: c.statusWarning, fontSize: 12 }}>{t("backup.notApplied")}</Text>}
    {when && <View style={{ gap: 8, paddingLeft: 12 }}>
      {BACKUP_FAILURE_KEYS.map(key => {
        const text = when.failure?.[key];
        return <View key={key} style={{ flexDirection: "row", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
          <Choice label={t(`backup.failure.${key}`)} checked={text !== undefined} disabled={disabled} colors={c}
            change={() => setFailure(key, text === undefined ? BACKUP_DEFAULT_FAILURE[key] : undefined)} />
          {text !== undefined && <Small label={t(`backup.failure.${key}`)} value={text} onChange={next => setFailure(key, next)} colors={c} placeholder={BACKUP_DEFAULT_FAILURE[key]} />}
        </View>;
      })}
      <View style={{ flexDirection: "row", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
        <Choice label={t("backup.quota")} checked={quotaOn} disabled={disabled} colors={c}
          change={() => setQuota(quotaOn ? undefined : { remainingAtMost: BACKUP_DEFAULT_QUOTA })} />
        {when.quota && <Small label={t("backup.quota")} value={String(when.quota.remainingAtMost)} colors={c}
          onChange={next => setQuota({ ...when.quota!, remainingAtMost: next })} />}
      </View>
      {when.quota && <View style={{ flexDirection: "row", alignItems: "center", gap: 8, flexWrap: "wrap", paddingLeft: 24 }}>
        <Choice label={t("backup.quotaResets")} checked={when.quota.resetsLaterThan !== undefined} disabled={disabled} colors={c}
          change={() => {
            const { resetsLaterThan, ...rest } = when.quota!;
            setQuota(resetsLaterThan === undefined ? { ...rest, resetsLaterThan: "1h" } : rest);
          }} />
        {when.quota.resetsLaterThan !== undefined && <Small label={t("backup.quotaResets")} value={when.quota.resetsLaterThan} colors={c} placeholder="1h"
          onChange={next => setQuota({ ...when.quota!, resetsLaterThan: next })} />}
      </View>}
      {quotaOn && quota.status === "success" && !quota.data.available && <Text style={{ color: c.statusWarning, fontSize: 12 }}>{t("backup.quotaUnknown")}</Text>}
      {quotaUnreadable && <Text style={{ color: c.statusWarning, fontSize: 12 }}>{t("backup.quotaUnavailable")}</Text>}
      <Text style={{ color: c.foregroundMuted, fontSize: 12 }}>{t("backup.consent")}</Text>
      <Text style={{ color: c.foregroundMuted, fontSize: 12 }}>{t("backup.noReading")}</Text>
    </View>}
    <Text style={{ color: c.foregroundMuted, fontSize: 12 }}>{t("backup.handoff")}</Text>
    {when?.quota && <Text style={{ color: c.foregroundMuted, fontSize: 12 }}>{t("backup.notYet")}</Text>}
    {errors.map(text => <Text key={text} style={{ color: c.statusDanger, fontSize: 12 }}>{text}</Text>)}
  </View>;
}
