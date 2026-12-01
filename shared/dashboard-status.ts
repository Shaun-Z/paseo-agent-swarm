import { contrastRatio } from "./color";

type BadgeTheme = {
  statusDanger: string;
  statusWarning: string;
  statusSuccess: string;
  accentForeground: string;
  foreground: string;
  surface0: string;
};

export function dashboardBadgeColors(badge: "attention" | "question" | "done", colors: BadgeTheme) {
  const background = badge === "attention" ? colors.statusDanger : badge === "question" ? colors.statusWarning : colors.statusSuccess;
  const fallback = badge === "question" ? colors.surface0 : colors.accentForeground;
  let foreground = fallback;
  for (const candidate of [colors.foreground, colors.surface0, colors.accentForeground]) {
    if ((contrastRatio(background, candidate) ?? 0) > (contrastRatio(background, foreground) ?? 0)) foreground = candidate;
  }
  return { background, foreground };
}
