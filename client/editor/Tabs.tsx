import { useTranslation } from "@getpaseo/plugin/client";
import { messages } from "../i18n";
import { Segmented } from "../kit/controls";
import { Card } from "../kit/layout";
import { MenuRow } from "../kit/rows";
import { useKit } from "../kit/theme";

export type EditorTab<Id extends string> = { id: Id; label: string; count?: number; /** Something waits there, in words. */ waiting?: string };

/** The parts of the editor. Five of them do not fit beside each other on a phone, so there they are a menu. */
export function EditorTabs<Id extends string>({ tabs, current, onSelect }: { tabs: readonly EditorTab<Id>[]; current: Id; onSelect(id: Id): void }) {
  const { t } = useTranslation(messages), { compact } = useKit(), shown = tabs.find(tab => tab.id === current) ?? tabs[0]!;
  if (!compact) return <Segmented label={t("editor.parts")} value={current} onChange={onSelect} options={tabs.map(tab => ({ value: tab.id, label: tab.count === undefined ? tab.label : `${tab.label} ${tab.count}`, waiting: tab.waiting }))} />;
  const name = (tab: EditorTab<Id>) => tab.count === undefined ? tab.label : `${tab.label} (${tab.count})`;
  // What waits in another part must be seen without opening the menu.
  const elsewhere = tabs.filter(tab => tab !== shown && tab.waiting).map(tab => tab.waiting).join(" · ");
  return <Card flush><MenuRow label={t("editor.part")} value={name(shown)} detail={elsewhere || undefined} entries={tabs.map(tab => ({ id: tab.id, label: name(tab), detail: tab.waiting, checked: tab === shown, onPress: () => onSelect(tab.id) }))} /></Card>;
}
