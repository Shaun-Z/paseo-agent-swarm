/** Parses hex (#rgb / #rrggbb) or rgb/rgba channels into [r, g, b] in 0..255. */
export function parseRgb(color: string): [number, number, number] | null {
  const hex = /^#([\da-f]{3}|[\da-f]{6})$/i.exec(color.trim());
  if (hex) {
    const value = hex[1]!.length === 3 ? [...hex[1]!].map((digit) => digit + digit).join("") : hex[1]!;
    return [0, 2, 4].map((offset) => parseInt(value.slice(offset, offset + 2), 16)) as [number, number, number];
  }
  const rgb = /^(rgb|rgba)\(\s*(\d+(?:\.\d+)?|\.\d+)\s*,\s*(\d+(?:\.\d+)?|\.\d+)\s*,\s*(\d+(?:\.\d+)?|\.\d+)(?:\s*,\s*(\d+(?:\.\d+)?|\.\d+))?\s*\)$/i.exec(color.trim());
  if (!rgb || (rgb[1]!.toLowerCase() === "rgba") !== (rgb[5] !== undefined)) return null;
  const channels = rgb.slice(2, 5).map(Number) as [number, number, number];
  const opacity = rgb[5] === undefined ? 1 : Number(rgb[5]);
  if (channels.some((channel) => channel > 255) || opacity > 1) return null;
  return channels;
}

/** WCAG 2.1 relative luminance in [0, 1]. */
export function relativeLuminance(color: string): number | null {
  const channels = parseRgb(color);
  if (!channels) return null;
  const [r, g, b] = channels.map((channel) => {
    const srgb = channel / 255;
    return srgb <= 0.03928 ? srgb / 12.92 : ((srgb + 0.055) / 1.055) ** 2.4;
  }) as [number, number, number];
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

/** WCAG 2.1 contrast ratio in [1, 21], or null if either color cannot be parsed. */
export function contrastRatio(a: string, b: string): number | null {
  const la = relativeLuminance(a);
  const lb = relativeLuminance(b);
  if (la === null || lb === null) return null;
  const lighter = Math.max(la, lb);
  const darker = Math.min(la, lb);
  return (lighter + 0.05) / (darker + 0.05);
}

/** Returns true for dark backgrounds; falls back to true when a color format is unrecognized. */
export function isDarkColor(color: string): boolean {
  const luminance = relativeLuminance(color);
  return luminance === null ? true : luminance < 0.35;
}

/** Converts #rgb/#rrggbb or rgb/rgba color strings into HSV hue in [0, 360) and saturation in [0, 1]. */
export function rgbHue(color: string): { hue: number; saturation: number } | null {
  const channels = parseRgb(color);
  if (!channels) return null;
  const [r, g, b] = channels.map((channel) => channel / 255) as [number, number, number];
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const d = max - min;
  if (max === 0 || d === 0) return null;
  const raw = max === r ? ((g - b) / d) % 6 : max === g ? (b - r) / d + 2 : (r - g) / d + 4;
  return { hue: ((raw * 60) + 360) % 360, saturation: d / max };
}

/** Returns shortest circular hue distance in [0, 180] when both colors meet minSaturation. */
export function hueDistance(a: string, b: string, minSaturation = 0.35): number | null {
  const ha = rgbHue(a);
  const hb = rgbHue(b);
  if (!ha || !hb) return null;
  if (ha.saturation < minSaturation || hb.saturation < minSaturation) return null;
  const diff = Math.abs(ha.hue - hb.hue);
  return Math.min(diff, 360 - diff);
}

/** Mixes `share` of black into a color. For a format that cannot be parsed, it gives a black veil over whatever lies below. */
export function darken(color: string, share: number): string {
  return mixColors("#000000", color, share) ?? withAlpha("#000000", share);
}

/** Applies opacity to hex or comma-separated RGB colors; other formats pass through. */
export function withAlpha(color: string, alpha: number): string {
  if (Number.isNaN(alpha)) return color;
  alpha = Math.max(0, Math.min(1, alpha));
  const channels = parseRgb(color);
  if (!channels) return color;
  const rgb = /^(rgb|rgba)\(\s*(?:\d+(?:\.\d+)?|\.\d+)\s*,\s*(?:\d+(?:\.\d+)?|\.\d+)\s*,\s*(?:\d+(?:\.\d+)?|\.\d+)(?:\s*,\s*(\d+(?:\.\d+)?|\.\d+))?\s*\)$/i.exec(color.trim());
  const opacity = rgb?.[2] === undefined ? 1 : Number(rgb[2]);
  return `rgba(${channels.join(", ")}, ${opacity * alpha})`;
}

/** The opacity that a color states itself; 1 when it states none. */
function opacityOf(color: string): number {
  const rgba = /^rgba\(.*,\s*(\d+(?:\.\d+)?|\.\d+)\s*\)$/i.exec(color.trim());
  return rgba ? Number(rgba[1]) : 1;
}

/** Paints `share` (0 to 1) of `top` over `under`. Null when a color cannot be parsed. */
export function mixColors(top: string, under: string, share: number): string | null {
  const a = parseRgb(top), b = parseRgb(under);
  if (!a || !b) return null;
  return `rgb(${a.map((channel, index) => Math.round(channel * share + b[index]! * (1 - share))).join(", ")})`;
}

/** The smallest contrast at which WCAG 2.1 AA calls text of any size readable. */
export const READABLE_CONTRAST = 4.5;

/**
 * `color` as text on every given ground: unchanged when it is readable, otherwise mixed towards `foreground` until it is.
 * A color that cannot be judged gives `foreground`.
 */
export function readableOn(color: string, grounds: string | readonly string[], foreground: string): string {
  const all = typeof grounds === "string" ? [grounds] : grounds;
  const readable = (text: string) => all.every(ground => {
    const painted = mixColors(text, ground, opacityOf(text));
    return painted !== null && (contrastRatio(painted, ground) ?? 0) >= READABLE_CONTRAST;
  });
  if (readable(color)) return color;
  const solid = mixColors(color, all[0]!, opacityOf(color));
  if (solid) for (let share = 0.1; share < 0.95; share += 0.1) {
    const mixed = mixColors(foreground, solid, share);
    if (mixed && readable(mixed)) return mixed;
  }
  return foreground;
}

/** The first color that is readable on a filled control, or else the one with the most contrast. */
export function textOnFill(fill: string, choices: readonly [string, ...string[]]): string {
  const contrast = (color: string) => contrastRatio(color, fill) ?? 0;
  return choices.find(color => contrast(color) >= READABLE_CONTRAST) ?? choices.reduce((best, color) => contrast(color) > contrast(best) ? color : best);
}
