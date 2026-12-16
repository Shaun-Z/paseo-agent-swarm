import { useTranslation } from "@getpaseo/plugin/client";
import { Icon, ScrollView, TextInput } from "@getpaseo/plugin/client/ui";
import { type ReactNode, type RefObject, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { BackHandler, Platform, Pressable, Text, type TextInput as NativeInput, useWindowDimensions, View } from "react-native";
import { withAlpha } from "../../shared/color";
import { messages } from "../i18n";
import { a11yState, focusElement, webOnly } from "./a11y";
import { type MenuPlace, menuRowHeight, placeMenu } from "./menu-place";
import { Press } from "./Press";
import { hairline, type Kit, KitValue, radius, space, type } from "./theme";

export type MenuEntry = {
  id: string; label: string; icon?: string; detail?: string;
  /** A dot of this color before the label. */
  swatch?: string;
  /** A small picture before the label, for example an avatar of 20. */
  leading?: ReactNode;
  /** A sign after the label, with the word that a screen reader says for it. */
  mark?: { icon: string; label: string };
  /** `checked` is on or off by itself, and not one of several values. */
  toggle?: boolean;
  /** For a choice: whether this is the current one. */
  checked?: boolean;
  /** The reason why the entry cannot be used now. It is shown instead of `detail`. */
  disabled?: string;
  /** Shown last, after a separator. The action itself must ask before it destroys anything. */
  danger?: boolean;
  /** It does something and is not one of the values, in a menu of values. */
  action?: boolean;
  /** Begins a new group. */
  separated?: boolean;
  onPress(): void;
};
/** What a menu of values needs beyond its entries. Such a menu follows its control while it is open, for example when a list arrives. */
export type MenuExtra = {
  /** Shows the field also for a short list. This is its name. */
  field?: string;
  /** Takes any typed text as a value. The menu offers it when no entry has exactly this ID. */
  use?(text: string): void;
  /** The control is a row across the page, and its value stands at the right. */
  atEnd?: boolean;
  /** A line above the entries: that they are loading, or why there are none. */
  note?: { text: string; danger?: boolean; action?: { label: string; onPress(): void } };
};
export type OpenMenu = {
  id: string; label: string; kit: Kit; anchor: View;
  extra?(): MenuExtra | undefined;
  subscribe?(changed: () => void): () => void;
  /** Read again when an entry is chosen, so that an entry that has gone meanwhile does nothing. */
  entries(): readonly MenuEntry[];
  /** The keyboard opened it, so the first entry gets the focus. */
  byKey: boolean;
};
type KeyEvent = { key?: string; keyCode?: number; nativeEvent?: { key?: string; isComposing?: boolean }; ctrlKey?: boolean; metaKey?: boolean; altKey?: boolean; preventDefault(): void; stopPropagation(): void };
type Dom = { contains(other: unknown): boolean };

export const MENU_SEARCH_FROM = 10;
const SEARCH_HEIGHT = 48;
const never = () => () => {}, nothing = () => undefined;

export function MenuLayer({ menu, host, close }: { menu: OpenMenu; host: RefObject<View | null>; close(id: string, focusControl: boolean): void }) {
  const { t } = useTranslation(messages);
  const { colors, compact } = menu.kit;
  const atOpening = useMemo(() => menu.entries(), [menu]);
  const entries = useSyncExternalStore(menu.subscribe ?? never, menu.subscribe ? menu.entries : () => atOpening);
  const extra = useSyncExternalStore(menu.subscribe ?? never, menu.extra ?? nothing);
  const all = useMemo(() => [...entries.filter(entry => !entry.danger), ...entries.filter(entry => entry.danger)], [entries]);
  const choice = all.some(entry => entry.checked !== undefined), icons = all.some(entry => entry.icon), search = !!extra?.field || all.length >= MENU_SEARCH_FROM, searchLabel = extra?.field ?? t("kit.search");
  const [query, setQuery] = useState("");
  const wantedText = query.trim().toLocaleLowerCase();
  const typed = query.trim(), exact = extra?.use && typed ? all.find(entry => entry.id === typed) : undefined;
  const found = wantedText ? all.filter(entry => `${entry.label}\n${entry.detail ?? ""}`.toLocaleLowerCase().includes(wantedText)) : all;
  const again: MenuEntry | undefined = extra?.note?.action && { action: true, id: "menu-again", label: extra.note.action.label, icon: "RotateCw", onPress: extra.note.action.onPress };
  const use: MenuEntry | undefined = extra?.use && typed && !exact ? { action: true, id: "menu-use", label: t("kit.use", { text: typed }), onPress: () => extra.use!(typed) } : undefined;
  const shown: MenuEntry[] = [...(again ? [again] : []), ...found, ...(use ? [use] : [])];

  const layer = useRef<View>(null), panel = useRef<View>(null), input = useRef<NativeInput>(null);
  const rows = useRef<Array<View | null>>([]), current = useRef(-1), done = useRef(false);
  const leave = (focusControl: boolean) => { if (!done.current) { done.current = true; close(menu.id, focusControl); } };
  const choose = (entry: MenuEntry) => {
    if (entry === again) { focusElement(search && !compact ? input.current : panel.current); entry.onPress(); return; } // The menu waits for the new list.
    if (entry === use) { if (!done.current) { leave(true); entry.onPress(); } return; }
    const now = menu.entries().find(({ id }) => id === entry.id);
    if (done.current || entry.disabled !== undefined) return;
    leave(true);
    if (now && now.disabled === undefined) now.onPress();
  };

  const [place, setPlace] = useState<MenuPlace>();
  const rowHeight = menuRowHeight(compact);
  // An estimate is enough: it only decides between below and above. The list scrolls when it is longer.
  const wanted = 2 * space.xs + (search ? SEARCH_HEIGHT : 0) + (extra?.note ? 2 * rowHeight : 0) + (extra?.use ? rowHeight + 9 : 0) + all.reduce((sum, entry) => sum + rowHeight + (entry.detail || entry.disabled ? 16 : 0) + (entry.separated || entry.danger ? 9 : 0), 0);
  useLayoutEffect(() => {
    let cancelled = false;
    host.current?.measureInWindow((x, y, width, height) => {
      if (!cancelled) menu.anchor.measureInWindow((anchorX, anchorY, anchorWidth, anchorHeight) => {
        if (!cancelled) setPlace(placeMenu({ x: anchorX - x, y: anchorY - y, width: anchorWidth, height: anchorHeight }, { width, height }, wanted, extra?.atEnd));
      });
    });
    return () => { cancelled = true; };
  }, [host, menu, wanted, extra?.atEnd]);

  const window = useWindowDimensions(), opened = useRef(window);
  useEffect(() => { if (window.width !== opened.current.width || window.height !== opened.current.height) leave(false); }, [window.width, window.height]);
  useEffect(() => {
    if (Platform.OS !== "android") return;
    const back = BackHandler.addEventListener("hardwareBackPress", () => { leave(false); return true; });
    return () => back.remove();
  }, []);

  const focusRow = (index: number) => {
    if (!rows.current[index]) return;
    current.current = index;
    focusElement(rows.current[index]);
  };
  // The current value of a long list is in view from the start.
  const list = useRef<{ scrollTo?(to: { y: number; animated: boolean }): void } | null>(null), listHeight = useRef(0), checkedRow = useRef<{ y: number; height: number } | undefined>(undefined), moved = useRef(false);
  const showChecked = () => {
    const row = checkedRow.current, height = listHeight.current;
    if (moved.current || !row || !height) return;
    moved.current = true;
    if (row.y + row.height > height) list.current?.scrollTo?.({ y: row.y - (height - row.height) / 2, animated: false });
  };
  const ready = !!place;
  useEffect(() => {
    if (!ready) return;
    const at = Math.max(0, all.findIndex(entry => entry.checked));
    if (search && !compact) focusElement(input.current);
    else if (menu.byKey) focusRow(at);
    else focusElement(panel.current);
  }, [ready]);

  // It listens before the field and the entries do, because react-native-web ends key events there.
  const onKeyDown = (event: KeyEvent) => {
    // An input method (Japanese, Chinese, Korean) is still at work on the text, and this key is for it.
    if (event.nativeEvent?.isComposing || event.keyCode === 229) return;
    const key = event.key ?? event.nativeEvent?.key, typing = current.current < 0 && search;
    const take = () => { event.preventDefault(); event.stopPropagation(); };
    const last = shown.length - 1, at = current.current;
    if (key === "Escape" || key === "Tab") { take(); leave(true); }
    else if (key === "ArrowDown") { take(); focusRow(at >= last ? 0 : at + 1); }
    else if (key === "ArrowUp") { take(); focusRow(at <= 0 ? last : at - 1); }
    else if (key === "Home" && !typing) { take(); focusRow(0); }
    else if (key === "End" && !typing) { take(); focusRow(last); }
    else if (key === "Enter" && typing && typed) {
      // What was typed may only be the beginning of an entry. So Enter first marks the match, and the next one chooses it.
      take();
      const match = exact ?? found.find(entry => entry.disabled === undefined);
      if (match) focusRow(shown.indexOf(match)); else if (use) choose(use);
    }
    else if ((key === "Enter" || key === " " && !typing) && shown[at]) { take(); choose(shown[at]); }
    // Letters belong to the search, also while an entry has the focus. The browser then writes this one into the field.
    else if (search && !typing && key && ([...key].length === 1 || key === "Backspace") && !event.ctrlKey && !event.metaKey && !event.altKey) focusElement(input.current);
  };
  // The focus went somewhere else, for example into Paseo's own sidebar.
  const onBlur = () => setTimeout(() => {
    const now = (globalThis as { document?: { activeElement: unknown } }).document?.activeElement;
    if (!done.current && layer.current && now && !(layer.current as unknown as Dom).contains(now)) leave(false);
  }, 0);

  const drawRow = (entry: MenuEntry, index: number) => {
    const off = entry.disabled !== undefined, ink = off ? colors.muted : entry.danger ? colors.danger : colors.text, detail = entry.disabled ?? entry.detail;
    return <View key={entry.id} accessible={false} onLayout={entry.checked ? ({ nativeEvent: { layout } }) => { checkedRow.current = layout; showChecked(); } : undefined}>
      {index > 0 && (entry.separated || shown[index - 1] === again || entry.danger && !shown[index - 1]!.danger) && <View style={{ height: hairline, marginVertical: space.xs, marginHorizontal: space.sm, backgroundColor: withAlpha(colors.text, 0.12) }} />}
      <Press ref={node => { rows.current[index] = node; }} accessibilityRole={(choice && !entry.action && Platform.OS === "web" ? entry.toggle ? "menuitemcheckbox" : "menuitemradio" : "menuitem") as "menuitem"} accessibilityLabel={[entry.label, entry.mark?.label, detail].filter(Boolean).join(", ")}
        {...a11yState({ ...(choice && !entry.action && { checked: !!entry.checked }), disabled: off })} disabled={off} tabIndex={off ? 0 : -1} onPress={() => choose(entry)}
        onHover={inside => { if (inside && !search) focusRow(index); }}
        style={({ hovered, pressed, focused }) => ({ minHeight: rowHeight, flexDirection: "row", alignItems: "center", gap: space.sm, paddingHorizontal: space.sm, paddingVertical: space.xs, borderRadius: radius.menuRow,
          backgroundColor: pressed ? colors.fillPress : hovered || focused ? colors.fill : "transparent" })}>
        {(icons || entry === again) && <View style={{ width: 20, alignItems: "center" }}>{entry.icon && <Icon name={entry.icon} size={16} color={ink} />}</View>}
        {entry.swatch && <View style={{ width: 16, height: 16, borderRadius: radius.round, backgroundColor: entry.swatch }} />}
        {entry.leading}
        <View style={{ flex: 1, minWidth: 0 }}>
          {entry.mark ? <View style={{ flexDirection: "row", alignItems: "center", gap: space.xs }}>
            <Text style={{ ...type.body, flexShrink: 1, color: ink }}>{entry.label}</Text><Icon name={entry.mark.icon} size={14} color={colors.muted} />
          </View> : <Text style={{ ...type.body, color: ink }}>{entry.label}</Text>}
          {!!detail && <Text style={{ ...type.small, color: colors.muted }}>{detail}</Text>}
        </View>
        {choice && <View style={{ width: 16 }}>{entry.checked && <Icon name="Check" size={16} color={colors.accent} />}</View>}
      </Press>
    </View>;
  };

  return <KitValue value={menu.kit}>
    <View ref={layer} collapsable={false} style={{ position: "absolute", left: 0, top: 0, right: 0, bottom: 0, zIndex: 1000 }} {...webOnly({ onKeyDownCapture: onKeyDown, onBlur, onWheel: (event: { target: unknown }) => {
      if (!(panel.current as unknown as Dom | null)?.contains(event.target)) leave(false);
    } })}>
      {/* It takes the press, so that nothing below is pressed too. */}
      <Pressable testID="menu-outside" accessible={false} tabIndex={-1} aria-hidden onPress={() => leave(true)} style={{ position: "absolute", left: 0, top: 0, right: 0, bottom: 0, ...webOnly({ cursor: "auto" }) }} />
      {place && <View ref={panel} collapsable={false} tabIndex={-1} accessibilityRole="menu" accessibilityLabel={menu.label} accessibilityViewIsModal onAccessibilityEscape={() => leave(true)}
        style={[place, { position: "absolute", overflow: "hidden", borderRadius: radius.control, borderWidth: 1, borderColor: colors.dark ? withAlpha(colors.text, 0.12) : colors.border, backgroundColor: colors.dark ? colors.raw.surface2 : colors.raw.surface0,
          boxShadow: `0px 8px 24px ${withAlpha(colors.dark ? colors.raw.surface0 : colors.text, colors.dark ? 0.6 : 0.16)}`, outlineWidth: 0 }]}>
        {search && <View style={{ height: SEARCH_HEIGHT, flexDirection: "row", alignItems: "center", gap: space.sm, paddingHorizontal: space.md, borderBottomWidth: hairline, borderColor: colors.border }}>
          <Icon name="Search" size={16} color={colors.muted} />
          <TextInput ref={input} accessibilityLabel={searchLabel} placeholder={searchLabel} placeholderTextColor={colors.muted} value={query} onChangeText={text => { setQuery(text); list.current?.scrollTo?.({ y: 0, animated: false }); }} onFocus={() => { current.current = -1; }}
            autoCapitalize="none" autoCorrect={false} style={{ ...type.body, flex: 1, minWidth: 0, height: "100%", padding: 0, color: colors.text, outlineWidth: 0 }} />
        </View>}
        <ScrollView ref={node => { list.current = node as typeof list.current; }} onLayout={({ nativeEvent: { layout } }) => { listHeight.current = layout.height; showChecked(); }} style={{ flexGrow: 0, flexShrink: 1 }} contentContainerStyle={{ padding: space.xs }} keyboardShouldPersistTaps="handled">
          {extra?.note && <Text accessibilityLiveRegion="polite" style={{ ...type.small, color: extra.note.danger ? colors.danger : colors.muted, padding: space.sm }}>{extra.note.text}</Text>}
          {shown.filter(entry => entry !== use).map(drawRow)}
          {!found.length && !!typed && <Text accessibilityLiveRegion="polite" style={{ ...type.body, color: colors.muted, padding: space.sm }}>{t("kit.noMatch", { query: typed })}</Text>}
        </ScrollView>
        {/* Below the list and not in it, so that it is there without scrolling. */}
        {use && <View style={{ padding: space.xs, borderTopWidth: hairline, borderColor: colors.border }}>{drawRow(use, shown.length - 1)}</View>}
      </View>}
    </View>
  </KitValue>;
}
