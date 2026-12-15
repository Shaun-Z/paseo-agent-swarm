import { createContext, type ReactNode, type RefObject, useCallback, useContext, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState } from "react";
import { type StyleProp, Text, useWindowDimensions, View, type ViewProps, type ViewStyle } from "react-native";
import { focusElement } from "./kit/a11y";
import { MenuLayer, type OpenMenu } from "./kit/MenuLayer";
import type { TeamColors } from "./TeamControls";

type Tip = {
  id: string;
  text: string;
  colors: TeamColors;
  anchor: View;
  tapped: boolean;
  controlAlign?: "start" | "end";
};

type Placement = {
  anchorRect: { x: number; y: number; width: number; height: number };
  width: number;
  height: number;
};

export const InfoTipContext = createContext<{
  tip: Tip | undefined;
  open(tip: Tip): void;
  close(id: string): void;
  /** Closes whatever is open. */
  dismiss(): void;
  menuId: string | undefined;
  openMenu(menu: OpenMenu): void;
  closeMenu(id: string, focusControl: boolean): void;
} | null>(null);

export function useDismissInfoTipOnScroll() {
  return useContext(InfoTipContext)?.dismiss;
}

export function InfoTipBubble({ text, colors, style, onLayout, control }: {
  text: string;
  colors: TeamColors;
  style: ViewStyle;
  onLayout?: ViewProps["onLayout"];
  control?: boolean;
}) {
  return <View pointerEvents="none" onLayout={onLayout}
    style={{ position: "absolute", ...(control ? { paddingHorizontal: 9, paddingVertical: 6 } : { padding: 8 }),
      borderRadius: 6, borderWidth: 1, borderColor: colors.border,
      backgroundColor: colors.surface2, ...style }}>
    <Text style={{ color: colors.foreground, fontSize: control ? 11 : 12 }}>{text}</Text>
  </View>;
}

function PositionedTip({ tip, host }: { tip: Tip; host: RefObject<View | null> }) {
  const [placement, setPlacement] = useState<Placement>();
  const [size, setSize] = useState<{ width: number; height: number }>();
  const { width: windowWidth, height: windowHeight } = useWindowDimensions();

  useLayoutEffect(() => {
    let cancelled = false;
    host.current?.measureInWindow((x, y, width, height) => {
      if (cancelled) return;
      tip.anchor.measureInWindow((anchorX, anchorY, anchorWidth, anchorHeight) => {
        if (!cancelled) setPlacement({
          width, height,
          anchorRect: { x: anchorX - x, y: anchorY - y, width: anchorWidth, height: anchorHeight },
        });
      });
    });
    return () => { cancelled = true; };
  }, [host, tip.anchor, windowWidth, windowHeight]);

  if (!placement) return null;
  const { anchorRect, width, height } = placement;
  const control = tip.controlAlign !== undefined;
  const maxWidth = Math.min(control ? 250 : 300, Math.max(control ? 90 : 120, width - 24), width);
  const tipWidth = control ? Math.min(size?.width ?? maxWidth, maxWidth) : maxWidth;
  const tipHeight = size?.height ?? (control ? 40 : 180);
  const margin = Math.min(12, (width - tipWidth) / 2);
  const alignedX = tip.controlAlign === "end" ? anchorRect.x + anchorRect.width - tipWidth : anchorRect.x;
  const left = Math.max(margin, Math.min(alignedX, width - tipWidth - margin));
  const below = anchorRect.y + anchorRect.height + 4;
  const above = anchorRect.y - 4 - tipHeight;
  const fitsBelow = below + tipHeight <= height;
  const preferAbove = !fitsBelow && anchorRect.y > height - below;
  const top = Math.max(0, Math.min(height - tipHeight, preferAbove ? above : below));

  // Keep the control's available layout width independent of its measured position.
  const horizontalStyle = control
    ? { left: 0, transform: [{ translateX: left }], minWidth: Math.min(90, maxWidth), maxWidth }
    : { left, width: tipWidth };
  return <InfoTipBubble text={tip.text} colors={tip.colors} control={control}
    style={{ zIndex: 1000, top, ...horizontalStyle }}
    onLayout={({ nativeEvent: { layout } }) => setSize({ width: layout.width, height: layout.height })} />;
}

/** The one layer of a surface above its content. It shows a tip or a menu, never both. */
export function InfoTipHost({ children, style, closeOpenMenu }: {
  children: ReactNode; style?: StyleProp<ViewStyle>;
  /** Filled with a function that closes an open menu and says whether there was one. A dialog asks it before it closes itself. */
  closeOpenMenu?: RefObject<() => boolean>;
}) {
  const host = useRef<View>(null);
  const [tip, setTip] = useState<Tip>();
  const [menu, setMenu] = useState<OpenMenu>();
  const shown = useRef<OpenMenu | undefined>(undefined), quiet = useRef(false);

  const open = useCallback((next: Tip) => { if (!shown.current && !quiet.current) setTip(next); }, []);
  const close = useCallback((id: string) => setTip(current => current?.id === id ? undefined : current), []);
  const openMenu = useCallback((next: OpenMenu) => { shown.current = next; setTip(undefined); setMenu(next); }, []);
  const closeMenu = useCallback((id: string, focusControl: boolean) => {
    const last = shown.current;
    if (last?.id !== id) return;
    shown.current = undefined;
    setMenu(undefined);
    // The control gets the focus back, but its tip must not open because of that.
    quiet.current = true;
    if (focusControl) focusElement(last.anchor);
    quiet.current = false;
  }, []);
  const dismiss = useCallback(() => { setTip(undefined); if (shown.current) closeMenu(shown.current.id, false); }, [closeMenu]);
  const dismissTapped = useCallback(() => setTip(current => current?.tapped ? undefined : current), []);
  const context = useMemo(() => ({ tip, open, close, dismiss, menuId: menu?.id, openMenu, closeMenu }), [tip, open, close, dismiss, menu, openMenu, closeMenu]);
  useImperativeHandle(closeOpenMenu, () => () => {
    if (!shown.current) return false;
    closeMenu(shown.current.id, true);
    return true;
  }, [closeMenu]);

  return <InfoTipContext.Provider value={context}>
    <View ref={host} collapsable={false} onPointerDown={dismissTapped} onTouchStart={dismissTapped}
      style={[{ flex: 1, minHeight: 0, position: "relative" }, style]}>
      {children}
      {tip && <PositionedTip key={tip.id} tip={tip} host={host} />}
      {menu && <MenuLayer key={menu.id} menu={menu} host={host} close={closeMenu} />}
    </View>
  </InfoTipContext.Provider>;
}
