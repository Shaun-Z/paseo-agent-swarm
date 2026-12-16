import { useTranslation } from "@getpaseo/plugin/client";
import { Icon } from "@getpaseo/plugin/client/ui";
import type { ReactNode } from "react";
import { Text, View } from "react-native";
import { messages } from "../i18n";
import { a11yState } from "../kit/a11y";
import { Button, IconButton } from "../kit/controls";
import { Card, Notice } from "../kit/layout";
import { Press } from "../kit/Press";
import { CardText, Field } from "../kit/rows";
import { space, type, useKit } from "../kit/theme";

type Entry = { name: string; path: string; kind: string };
type Listing = { data?: { parent: string | null; entries: readonly Entry[]; truncated: boolean }; error: unknown; isFetching: boolean; refetch(): unknown };

/** Where the browser is and how to get elsewhere: the path, then the ways, then the filter. */
export function BrowserHead({ path, listing, home, filter, onFilter, onNavigate, disabled }: {
  path: ReactNode; listing: Listing; /** Files outside the Project can be reached too. */ home?: boolean; filter: string; onFilter(text: string): void; onNavigate(directory: string): void; disabled?: boolean;
}) {
  const { t } = useTranslation(messages), { compact } = useKit(), Way = compact ? IconButton : Button;
  return <View style={{ gap: space.sm }}>
    {path}
    <View style={{ flexDirection: "row", flexWrap: "wrap", gap: space.sm }}>
      <Way label={t("research.picker.up")} icon="ArrowUp" disabled={disabled || listing.data?.parent == null} onPress={() => onNavigate(listing.data!.parent!)} />
      <Way label={t("research.hostBrowser.project")} icon="Folder" disabled={disabled} onPress={() => onNavigate("")} />
      {home && <Way label={t("research.hostBrowser.home")} icon="Home" disabled={disabled} onPress={() => onNavigate("~")} />}
      <Way label={t("research.picker.refresh")} icon="RotateCw" disabled={disabled || listing.isFetching} onPress={() => { void listing.refetch(); }} />
    </View>
    <Field plain label={t("research.picker.filter")} placeholder={t("research.picker.filter")} value={filter} disabled={disabled} onChange={onFilter} />
  </View>;
}

/** The entries of one folder. `many` is for files that are chosen together. */
export function BrowserList({ listing, filter, many, chosen, onFolder, onFile, disabled }: {
  listing: Listing; filter: string; many?: boolean; chosen(entry: Entry): boolean; onFolder(path: string): void; onFile(entry: Entry): void; disabled?: boolean;
}) {
  const { t } = useTranslation(messages), { colors } = useKit(), quiet = (text: string) => <CardText><Text style={{ ...type.body, color: colors.muted }}>{text}</Text></CardText>;
  const entries = listing.data?.entries.filter(entry => entry.name.toLowerCase().includes(filter.toLowerCase())) ?? [];
  return <Card rows>
    {listing.isFetching && !listing.data && quiet(t("loading"))}
    {!!listing.error && <CardText><Notice inCard tone="danger" text={String(listing.error)} /></CardText>}
    {entries.map(entry => {
      const folder = entry.kind === "directory", marked = !folder && chosen(entry);
      return <Press key={entry.path} accessibilityRole={many && !folder ? "checkbox" : "button"} accessibilityLabel={entry.name} {...a11yState(folder ? { disabled: !!disabled } : many ? { checked: marked, disabled: !!disabled } : { selected: marked, disabled: !!disabled })}
        disabled={disabled} onPress={() => folder ? onFolder(entry.path) : onFile(entry)}
        style={({ hovered, pressed }) => ({ minHeight: 44, flexDirection: "row", alignItems: "center", gap: space.md, paddingVertical: space.sm, paddingHorizontal: space.lg, backgroundColor: pressed ? colors.fillHover : hovered || marked ? colors.fill : "transparent" })}>
        <Icon name={folder ? "Folder" : "FileText"} size={16} color={colors.muted} />
        <Text style={{ ...(marked ? type.strong : type.body), flex: 1, minWidth: 0, color: disabled ? colors.muted : colors.text }}>{entry.name}</Text>
        {(folder || marked) && <Icon name={folder ? "ChevronRight" : "Check"} size={16} color={folder ? colors.muted : colors.text} />}
      </Press>;
    })}
    {listing.data && !entries.length && quiet(t("research.picker.empty"))}
    {listing.data?.truncated && quiet(t("research.picker.truncated"))}
  </Card>;
}
