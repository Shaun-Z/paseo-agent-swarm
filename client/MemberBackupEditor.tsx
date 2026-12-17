import { usePaseo, useRpc, useTranslation } from "@getpaseo/plugin/client";
import { useQuery } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { Text, View } from "react-native";
import type { DraftMemberBackup } from "../shared/create-draft";
import { BACKUP_DEFAULT_FAILURE, BACKUP_DEFAULT_QUOTA, BACKUP_FAILURE_KEYS, backupAllowsMore, type BackupFailureKey } from "../shared/member-backup";
import type { Member } from "../shared/research-team";
import { researchBackupQuotaRpc } from "../shared/research-rpc";
import { providerCatalogEntries } from "../shared/provider-catalog";
import { messages } from "./i18n";
import { Button } from "./kit/controls";
import { Card, Notice, Section, SectionActions, SwitchRow } from "./kit/layout";
import { CardText, Field } from "./kit/rows";
import { space, type, useKit } from "./kit/theme";
import { MemberLaunchEditor } from "./MemberLaunchEditor";

type Launch = Member["launchSnapshot"];
type When = NonNullable<DraftMemberBackup["when"]>;
/** A validation issue below `members.<i>.backup`, with that prefix removed. */
export type BackupIssue = { path: readonly PropertyKey[]; params?: Record<string, unknown> };

/** A new backup starts with the three failure conditions at their defaults and no quota condition. */
export const newDraftBackup = (): DraftMemberBackup => ({ launch: { provider: "", model: "" }, when: { failure: { ...BACKUP_DEFAULT_FAILURE } } });

/** One condition: a switch, its value beside it or on a phone below it, and what is wrong with the value. */
function Condition({ label, value, placeholder, error, disabled, onSwitch, onChange, inset, children }: {
  label: string; value: string | undefined; placeholder?: string; error?: string; disabled?: boolean; onSwitch(on: boolean): void; onChange(text: string): void; /** It belongs to the condition above it. */ inset?: boolean; children?: ReactNode;
}) {
  const { compact } = useKit(), field = value !== undefined && <View style={{ width: compact ? 120 : 96 }}><Field plain label={label} value={value} placeholder={placeholder} disabled={disabled} onChange={onChange} /></View>;
  return <View style={{ paddingLeft: inset ? space.lg : 0 }}>
    <SwitchRow label={label} value={value !== undefined} disabled={disabled} onValueChange={onSwitch} beside={!compact && field} />
    {(compact && field || !!error || children) && <View style={{ gap: space.sm, paddingHorizontal: space.lg, paddingBottom: space.md }}>
      {compact && field}
      {!!error && <Notice inCard tone="danger" text={error} />}
      {children}
    </View>}
  </View>;
}

/** The member's backup launch and when the plugin may switch to it (REQ-1e). The condition for remaining quota does not act yet. */
export function MemberBackupEditor({ value, primary, cwd, issues, onChange, disabled, notApplied }: {
  value: DraftMemberBackup | undefined; primary: Launch; cwd: string; issues: readonly BackupIssue[];
  onChange(next: DraftMemberBackup | undefined): void; disabled?: boolean;
  /** The saved conditions do nothing yet. */
  notApplied?: boolean;
}) {
  const { t } = useTranslation(messages), { colors } = useKit(), paseo = usePaseo(), readQuota = useRpc(researchBackupQuotaRpc);
  // The same query as the launch editor's, so the catalog is fetched once.
  const catalog = useQuery({ queryKey: ["research-launch-providers", cwd], queryFn: () => paseo.providers.snapshot({ cwd }), staleTime: 30_000, enabled: !!value });
  const quotaOn = !!value?.when?.quota;
  const quota = useQuery({ queryKey: ["research-backup-quota"], queryFn: () => readQuota({}), staleTime: 120_000, retry: false, enabled: quotaOn });
  const small = (text: string) => <Text style={{ ...type.small, color: colors.muted }}>{text}</Text>;
  if (!value) return <Section title={t("backup.title")}><Card>
    {small(t("backup.hint"))}
    <View style={{ flexDirection: "row" }}><Button label={t("backup.add")} icon="LifeBuoy" disabled={disabled} onPress={() => onChange(newDraftBackup())} /></View>
  </Card></Section>;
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
  const about = (row: BackupIssue["path"][number]) => issues.filter(issue => issue.path.at(-1) === row).map(issueText).find(Boolean);
  const named = (kind: string) => issues.filter(issue => issue.params?.kind === kind).map(issueText).find(Boolean);
  const sameLaunch = named("backupSameLaunch"), noCondition = named("backupNoCondition");
  const quotaUnreadable = quotaOn && quota.data?.available === true && !quota.data.providers.includes(primary.provider.trim());
  const quotaNote = quotaOn && quota.status === "success" && !quota.data.available ? t("backup.quotaUnknown") : quotaOn && quota.data?.byHand?.includes(primary.provider.trim()) ? t("backup.quotaByHand") : quotaUnreadable ? t("backup.quotaUnavailable") : undefined;
  return <Section title={t("backup.title")} tip={`${t("backup.hint")}\n\n${t("backup.launchHint")}`}>
    <MemberLaunchEditor value={backup.launch} cwd={cwd} onChange={launch => onChange({ ...backup, launch })} after={(allowsMore || sameLaunch) && <CardText>
      {sameLaunch && <Notice inCard tone="danger" text={sameLaunch} />}
      {allowsMore && <Notice inCard tone="warning" text={t("backup.allowsMore")} />}
    </CardText>} />
    <Card rows more>
      <View>
        <SwitchRow label={t("backup.automatic")} hint={when ? undefined : t("backup.noAutomatic")} value={!!when} disabled={disabled} onValueChange={on => setWhen(on ? { failure: { ...BACKUP_DEFAULT_FAILURE } } : undefined)} />
        {when && (notApplied || noCondition) && <View style={{ gap: space.sm, paddingHorizontal: space.lg, paddingBottom: space.md }}>
          {noCondition && <Notice inCard tone="danger" text={noCondition} />}
          {notApplied && <Notice inCard tone="warning" text={t("backup.notApplied")} />}
        </View>}
      </View>
      {when && BACKUP_FAILURE_KEYS.map(key => <Condition key={key} label={t(`backup.failure.${key}`)} value={when.failure?.[key]} placeholder={BACKUP_DEFAULT_FAILURE[key]} error={about(key)} disabled={disabled}
        onSwitch={on => setFailure(key, on ? BACKUP_DEFAULT_FAILURE[key] : undefined)} onChange={text => setFailure(key, text)} />)}
      {when && <Condition label={t("backup.quota")} value={when.quota && String(when.quota.remainingAtMost)} error={about("remainingAtMost")} disabled={disabled}
        onSwitch={on => setQuota(on ? { remainingAtMost: BACKUP_DEFAULT_QUOTA } : undefined)} onChange={text => setQuota({ ...when.quota!, remainingAtMost: text })}>
        {quotaNote && <Notice inCard tone="warning" text={quotaNote} />}
      </Condition>}
      {when?.quota && <Condition inset label={t("backup.quotaResets")} value={when.quota.resetsLaterThan} placeholder="1h" error={about("resetsLaterThan")} disabled={disabled}
        onSwitch={on => {
          const { resetsLaterThan: _, ...rest } = when.quota!;
          setQuota(on ? { ...rest, resetsLaterThan: "1h" } : rest);
        }} onChange={text => setQuota({ ...when.quota!, resetsLaterThan: text })} />}
      <CardText>
        {when && small(t("backup.consent"))}
        {when && small(t("backup.noReading"))}
        {small(t("backup.handoff"))}
      </CardText>
    </Card>
    <SectionActions><Button warns label={t("backup.remove")} icon="Trash2" disabled={disabled} onPress={() => onChange(undefined)} /></SectionActions>
  </Section>;
}
