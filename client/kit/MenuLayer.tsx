import { useTranslation } from "@getpaseo/plugin/client";
import { Icon, ScrollView, TextInput } from "@getpaseo/plugin/client/ui";
import { type RefObject, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { BackHandler, Platform, Pressable, Text, type TextInput as NativeInput, useWindowDimensions, View } from "react-native";
import { withAlpha } from "../../shared/color";
import { messages } from "../i18n";
import { a11yState, focusElement, webOnly } from "./a11y";
import { type MenuPlace, menuRowHeight, placeMenu } from "./menu-place";
import { Press } from "./Press";
import { hairline, type Kit, KitValue, radius, space, type } from "./theme";

export type MenuEntry = {
  id: string; label: string; icon?: string; detail?: string;
  /** For a choice: whether this is the current one. */
  checked?: boolean;
  /** The reason why the entry cannot be used now. It is shown instead of `detail`. */
  disabled?: string;
  /** Shown last, after a separator. The action itself must ask before it destroys anything. */
  danger?: boolean;
  /** Begins a new group. */
  separated?: boolean;
  onPress(): void;
};
export type OpenMenu = {
  id: string; label: string; kit: Kit; anchor: View;
  /** Read again when an entry is chosen, so that an entry that has gone meanwhile does nothing. */
  entries(): readonly MenuEntry[];
  /** The keyboard opened it, so the first entry gets the focus. */
  byKey: boolean;
};
type KeyEvent = { key?: string; nativeEvent?: { key?: string }; ctrlKey?: boolean; metaKey?: boolean; altKey?: boolean; preventDefault(): void; stopPropagation(): void };
type Dom = { contains(other: unknown): boolean };

export const MENU_SEARCH_FROM = 10;
const SEARCH_HEIGHT = 48;

export function MenuLayer({ menu, host, close }: { menu: OpenMenu; host: RefObject<View | null>; close(id: string, focusControl: boolean): void }) {
  const { t } = useTranslation(messages);
  const { colors, compact } = menu.kit;
  const all = useMemo(() => {
    const entries = menu.entries();
    return [...entries.filter(entry => !entry.danger), ...entries.filter(entry => entry.danger)];
  }, [menu]);
  const choice = all.some(entry => entry.checked !== undefined), icons = all.some(entry => entry.icon), search = all.length >= MENU_SEARCH_FROM;
  const [query, setQuery] = useState("");
  const wantedText = query.trim().toLocaleLowerCase();
  const shown = wantedText ? all.filter(entry => `${entry.label}\n${entry.detail ?? ""}`.toLocaleLowerCase().includes(wantedText)) : all;

  const layer = useRef<View>(null), panel = useRef<View>(null), input = useRef<NativeInput>(null);
  const rows = useRef<Array<View | null>>([]), current = useRef(-1), done = useRef(false);
  const leave = (focusControl: boolean) => { if (!done.current) { done.current = true; close(menu.id, focusControl); } };
  const choose = (entry: MenuEntry) => {
    const now = menu.entries().find(({ id }) => id === entry.id);
    if (done.current || entry.disabled !== undefined) return;
    leave(true);
    if (now && now.disabled === undefined) now.onPress();
  };

  const [place, setPlace] = useState<MenuPlace>();
  const rowHeight = menuRowHeight(compact);
  // An estimate is enough: it only decides between below and above. The list scrolls when it is longer.
  const wanted = 2 * space.xs + (search ? SEARCH_HEIGHT : 0) + all.reduce((sum, entry) => sum + rowHeight + (entry.detail || entry.disabled ? 16 : 0) + (entry.separated || entry.danger ? 9 : 0), 0);
  useLayoutEffect(() => {
    let cancelled = false;
    host.current?.measureInWindow((x, y, width, height) => {
      if (!cancelled) menu.anchor.measureInWindow((anchorX, anchorY, anchorWidth, anchorHeight) => {
        if (!cancelled) setPlace(placeMenu({ x: anchorX - x, y: anchorY - y, width: anchorWidth, height: anchorHeight }, { width, height }, wanted));
      });
    });
    return () => { cancelled = true; };
  }, [host, menu, wanted]);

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
    const key = event.key ?? event.nativeEvent?.key, typing = current.current < 0 && search;
    const take = () => { event.preventDefault(); event.stopPropagation(); };
    const last = shown.length - 1, at = current.current;
    if (key === "Escape" || key === "Tab") { take(); leave(true); }
    else if (key === "ArrowDown") { take(); focusRow(at >= last ? 0 : at + 1); }
    else if (key === "ArrowUp") { take(); focusRow(at <= 0 ? last : at - 1); }
    else if (key === "Home" && !typing) { take(); focusRow(0); }
    else if (key === "End" && !typing) { take(); focusRow(last); }
    else if ((key === "Enter" || key === " " && !typing) && shown[at]) { take(); choose(shown[at]); }
    // Letters belong to the search, also while an entry has the focus. The browser then writes this one into the field.
    else if (search && !typing && key && ([...key].length === 1 || key === "Backspace") && !event.ctrlKey && !event.metaKey && !event.altKey) focusElement(input.current);
  };
  // The focus went somewhere else, for example into Paseo's own sidebar.
  const onBlur = () => setTimeout(() => {
    const now = (globalThis as { document?: { activeElement: unknown } }).document?.activeElement;
    if (!done.current && layer.current && now && !(layer.current as unknown as Dom).contains(now)) leave(false);
  }, 0);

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
          <TextInput ref={input} accessibilityLabel={t("kit.search")} placeholder={t("kit.search")} placeholderTextColor={colors.muted} value={query} onChangeText={setQuery} onFocus={() => { current.current = -1; }}
            autoCapitalize="none" autoCorrect={false} style={{ ...type.body, flex: 1, minWidth: 0, height: "100%", padding: 0, color: colors.text, outlineWidth: 0 }} />
        </View>}
        <ScrollView style={{ flexGrow: 0, flexShrink: 1 }} contentContainerStyle={{ padding: space.xs }} keyboardShouldPersistTaps="handled">
          {shown.map((entry, index) => {
            const off = entry.disabled !== undefined, ink = off ? colors.muted : entry.danger ? colors.danger : colors.text, detail = entry.disabled ?? entry.detail;
            return <View key={entry.id} accessible={false}>
              {index > 0 && (entry.separated || entry.danger && !shown[index - 1]!.danger) && <View style={{ height: hairline, marginVertical: space.xs, marginHorizontal: space.sm, backgroundColor: withAlpha(colors.text, 0.12) }} />}
              <Press ref={node => { rows.current[index] = node; }} accessibilityRole={(choice && Platform.OS === "web" ? "menuitemradio" : "menuitem") as "menuitem"} accessibilityLabel={detail ? `${entry.label}, ${detail}` : entry.label}
                {...a11yState({ ...(choice && { checked: !!entry.checked }), disabled: off })} disabled={off} tabIndex={off ? 0 : -1} onPress={() => choose(entry)}
                onHover={inside => { if (inside && !search) focusRow(index); }}
                style={({ hovered, pressed, focused }) => ({ minHeight: rowHeight, flexDirection: "row", alignItems: "center", gap: space.sm, paddingHorizontal: space.sm, paddingVertical: space.xs, borderRadius: radius.menuRow,
                  backgroundColor: pressed ? colors.fillPress : hovered || focused ? colors.fill : "transparent" })}>
                {icons && <View style={{ width: 20, alignItems: "center" }}>{entry.icon && <Icon name={entry.icon} size={16} color={ink} />}</View>}
                <View style={{ flex: 1, minWidth: 0 }}>
                  <Text style={{ ...type.body, color: ink }}>{entry.label}</Text>
                  {!!detail && <Text style={{ ...type.small, color: colors.muted }}>{detail}</Text>}
                </View>
                {choice && <View style={{ width: 16 }}>{entry.checked && <Icon name="Check" size={16} color={colors.accent} />}</View>}
              </Press>
            </View>;
          })}
          {!shown.length && <Text accessibilityLiveRegion="polite" style={{ ...type.body, color: colors.muted, padding: space.sm }}>{t("kit.noMatch", { query: query.trim() })}</Text>}
        </ScrollView>
      </View>}
    </View>
  </KitValue>;
}
