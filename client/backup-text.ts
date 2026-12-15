import { useTranslation } from "@getpaseo/plugin/client";
import { BACKUP_FAILURE_KEYS, type BackupWhen } from "../shared/member-backup";
import { messages } from "./i18n";

const useTexts = () => useTranslation(messages);
type Translate = ReturnType<typeof useTexts>["t"];

/** One line naming when a backup is used, for reviews (Steward proposals) where the editor is not shown. */
export function backupConditionText(backup: { when?: BackupWhen }, t: Translate): string {
  const when = backup.when;
  if (!when) return t("backup.noAutomatic");
  const parts = BACKUP_FAILURE_KEYS.flatMap(key => when.failure?.[key] ? [`${t(`backup.failure.${key}`)} ${when.failure[key]}`] : []);
  if (when.quota) parts.push(t("backup.quotaLine", { percent: when.quota.remainingAtMost })
    + (when.quota.resetsLaterThan ? `, ${t("backup.quotaResets")} ${when.quota.resetsLaterThan}` : ""));
  return parts.join("; ");
}
