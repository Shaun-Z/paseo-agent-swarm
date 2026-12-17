import type { PluginTheme } from "@getpaseo/plugin";
import { createContext, type ReactNode, useContext, useMemo } from "react";
import { StyleSheet, type TextStyle } from "react-native";
import { darken, isDarkColor, mixColors, readableOn, relativeLuminance, textOnFill, withAlpha } from "../../shared/color";

export type KitColors = PluginTheme["colors"];
export type Tone = "neutral" | "good" | "warning" | "danger";

// SDK 0.19 gives plugins colors but no text sizes, so the sizes are constants.
export const type = {
  page: { fontSize: 20, lineHeight: 26, fontWeight: "600" },
  card: { fontSize: 16, lineHeight: 22, fontWeight: "600" },
  body: { fontSize: 14, lineHeight: 20, fontWeight: "400" },
  strong: { fontSize: 14, lineHeight: 20, fontWeight: "600" },
  small: { fontSize: 12, lineHeight: 16, fontWeight: "400" },
  smallStrong: { fontSize: 12, lineHeight: 16, fontWeight: "600" },
  /** The lines of a file. */
  mono: { fontSize: 12, lineHeight: 18, fontWeight: "400", fontFamily: "monospace" },
} satisfies Record<string, TextStyle>;
/** `line` is only for a title and its own second line. */
export const space = { line: 2, xs: 4, sm: 8, md: 12, lg: 16, xl: 20, xxl: 24 } as const;
export const radius = { card: 14, control: 10, menuRow: 8, round: 999 } as const;
export const hairline = StyleSheet.hairlineWidth;

const FILL_HOVER = 0.1;
/** Every color that the components use. All of them come from the theme, and every text is readable on every ground it can stand on. */
export function kitPalette(c: KitColors) {
  const dark = isDarkColor(c.surface0);
  const page = dark ? c.surface0 : c.surface2, card = dark ? c.surface1 : c.surface0;
  // Darker than the card in every theme, and a little below the page too: at the page's own color it would look like a hole in the card.
  const below = darken(card, dark ? 0.3 : 0.07);
  const sunken = !dark && (relativeLuminance(below) ?? 0) > (relativeLuminance(page) ?? 1) ? darken(page, 0.03) : below;
  const plain = [page, card, sunken, c.surface0, c.surface1, c.surface2];
  // Controls lay a quiet fill over these grounds, and text must stay readable on that too.
  const grounds = [...plain, ...plain.map(ground => mixColors(c.foreground, ground, FILL_HOVER) ?? ground)];
  const ink = (color: string) => readableOn(color, grounds, c.foreground);
  const toneOf: Record<Tone, string> = { neutral: c.foregroundMuted, good: c.statusSuccess, warning: c.statusWarning, danger: c.statusDanger };
  /** The soft ground of a badge and a text that is readable on it. */
  const soft = (tone: Tone) => {
    const color = toneOf[tone], share = 0.12;
    return { ground: withAlpha(color, share), text: readableOn(color, [page, card, sunken, c.surface2].map(under => mixColors(color, under, share) ?? under), c.foreground) };
  };
  return {
    dark, page, card, border: c.border, text: c.foreground, muted: ink(c.foregroundMuted),
    accent: ink(c.accent), good: ink(c.statusSuccess), warning: ink(c.statusWarning), danger: ink(c.statusDanger),
    primary: { ground: c.accent, text: textOnFill(c.accent, [c.accentForeground, c.foreground, c.surface0]) },
    destructive: { ground: c.statusDanger, text: textOnFill(c.statusDanger, [c.surface0, c.foreground]) },
    /** A quiet fill for controls, and the same while the pointer is on them or presses them. */
    fill: withAlpha(c.foreground, 0.06), fillHover: withAlpha(c.foreground, FILL_HOVER), fillPress: withAlpha(c.foreground, 0.14),
    /** The ground of what opens inside a card, so that it lies below the closed rows. */
    sunken,
    soft, focus: ink(c.accent), raw: c,
  };
}
export type KitPalette = ReturnType<typeof kitPalette>;
export type Kit = { colors: KitPalette; compact: boolean; /** Inside a dialog, where text fields and scroll areas have to work with the sheet of a phone. */ dialog?: boolean;
  /** Below the name of an entry that is open in a list (`OpenEntry`): right there, or in one of its sections. */ inside?: "entry" | "section" };

const KitContext = createContext<Kit | null>(null);
export function KitProvider({ colors, compact, children }: { colors: KitColors; compact: boolean; children: ReactNode }) {
  const kit = useMemo(() => ({ colors: kitPalette(colors), compact }), [colors, compact]);
  return <KitContext.Provider value={kit}>{children}</KitContext.Provider>;
}
/** For a surface that has its kit already, for example the content of a dialog. */
export const KitValue = KitContext.Provider;
export function useKit(): Kit {
  const kit = useContext(KitContext);
  if (!kit) throw new Error("A kit component needs a KitProvider around it.");
  return kit;
}
