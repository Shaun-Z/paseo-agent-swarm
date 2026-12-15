import { useContext, useEffect, useId, useRef } from "react";
import type { View } from "react-native";
import { InfoTipContext } from "../InfoTipHost";
import { webOnly } from "./a11y";
import type { MenuEntry, MenuExtra } from "./MenuLayer";
import { useKit } from "./theme";

export type { MenuEntry, MenuExtra } from "./MenuLayer";

/** Makes a control open a menu. The overlay host of the surface (`InfoTipHost`) draws it. Spread `control` on the pressable. */
export function useMenu(label: string, entries: readonly MenuEntry[], extra?: MenuExtra) {
  const host = useContext(InfoTipContext);
  if (!host) throw new Error("A menu needs an InfoTipHost around it.");
  const kit = useKit(), id = useId(), anchor = useRef<View>(null), latest = useRef(entries), byKey = useRef(false);
  const latestExtra = useRef(extra), watchers = useRef(new Set<() => void>());
  latest.current = entries;
  latestExtra.current = extra;
  useEffect(() => { for (const changed of watchers.current) changed(); });
  const open = host.menuId === id, { closeMenu, openMenu } = host;
  useEffect(() => () => closeMenu(id, false), [closeMenu, id]);
  const show = () => {
    if (anchor.current) openMenu({ id, label, kit, anchor: anchor.current, entries: () => latest.current, byKey: byKey.current,
      ...(extra && { extra: () => latestExtra.current, subscribe: changed => { watchers.current.add(changed); return () => { watchers.current.delete(changed); }; } }) });
    byKey.current = false;
  };
  return {
    open,
    control: {
      ref: anchor, onPress: show, accessibilityState: { expanded: open }, "aria-expanded": open,
      ...webOnly({ "aria-haspopup": "menu", onKeyDown: (event: { key: string; preventDefault(): void }) => {
        byKey.current = ["Enter", " ", "ArrowDown"].includes(event.key);
        if (event.key === "ArrowDown") { event.preventDefault(); show(); }
      } }),
    },
  };
}
