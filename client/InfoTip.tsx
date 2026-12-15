import { useTranslation } from "@getpaseo/plugin/client";
import { Icon } from "@getpaseo/plugin/client/ui";
import { useContext, useEffect, useId, useRef, useState } from "react";
import { Pressable, useWindowDimensions, View } from "react-native";
import { messages } from "./i18n";
import { InfoTipBubble, InfoTipContext } from "./InfoTipHost";
import type { TeamColors } from "./TeamControls";

export function InfoTip({ label, text, colors }: { label: string; text: string; colors: TeamColors }) {
  const { t } = useTranslation(messages);
  const { width, height } = useWindowDimensions();
  const host = useContext(InfoTipContext);
  const id = useId();
  const ref = useRef<View>(null);
  const hovered = useRef(false);
  const focused = useRef(false);
  const [inline, setInline] = useState<{ tapped: boolean }>();
  const [position, setPosition] = useState<{ x: number; y: number }>();
  const tip = host ? (host.tip?.id === id ? host.tip : undefined) : inline;
  const visible = !!tip;
  const closeHosted = host?.close;

  useEffect(() => () => closeHosted?.(id), [closeHosted, id]);

  useEffect(() => {
    if (host || !visible) return;
    let cancelled = false;
    ref.current?.measureInWindow?.((x, y) => { if (!cancelled) setPosition({ x, y }); });
    return () => { cancelled = true; };
  }, [!!host, visible, width, height]);

  const open = (tapped: boolean) => {
    if (!host) setInline({ tapped });
    else if (ref.current) host.open({ id, text, colors, anchor: ref.current, tapped });
  };
  const close = () => {
    if (host) host.close(id);
    else setInline(undefined);
  };
  const endTransient = () => {
    if (!hovered.current && !focused.current) close();
    else if (tip?.tapped) open(false);
  };
  // The active trigger handles its own toggle. Other presses still reach the host.
  const keepTap = tip?.tapped ? (event: { stopPropagation(): void }) => event.stopPropagation() : undefined;

  const tipWidth = Math.max(120, Math.min(300, width - 24));
  const left = position ? Math.max(12 - position.x, Math.min(0, width - position.x - tipWidth - 12)) : 0;
  const above = position && height - position.y < 180 && position.y > 180;

  return <View ref={ref} collapsable={false} onPointerDown={keepTap} onTouchStart={keepTap}
    style={{ position: "relative", alignSelf: "center", flexShrink: 0, zIndex: !host && visible ? 30 : 0 }}>
    <Pressable accessibilityRole="button" accessibilityLabel={t("info.more", { label })} accessibilityHint={text}
      accessibilityState={{ expanded: visible }} hitSlop={4}
      onHoverIn={() => { hovered.current = true; open(false); }}
      onHoverOut={() => { hovered.current = false; endTransient(); }}
      onFocus={() => { focused.current = true; open(false); }}
      onBlur={() => { focused.current = false; endTransient(); }}
      onPress={() => { if (tip?.tapped) close(); else open(true); }}
      // It takes the room of 24 px, and a finger can hit 32.
      style={{ width: 32, height: 32, margin: -4, alignItems: "center", justifyContent: "center" }}>
      <View style={{ width: 24, height: 24, alignItems: "center", justifyContent: "center", borderRadius: 12,
        backgroundColor: visible ? colors.surface2 : "transparent" }}>
        <Icon name="Info" size={16} color={visible ? colors.accent : colors.foregroundMuted} />
      </View>
    </Pressable>
    {!host && visible && <InfoTipBubble text={text} colors={colors}
      style={{ left, width: tipWidth, ...(above ? { bottom: 28 } : { top: 28 }) }} />}
  </View>;
}
