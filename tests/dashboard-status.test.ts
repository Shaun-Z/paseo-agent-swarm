import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { contrastRatio } from "../shared/color";
import { dashboardBadgeColors } from "../shared/dashboard-status";

const theme = {
  statusDanger: "#8f1d1d", statusWarning: "#8a5a00", statusSuccess: "#1d6b2f",
  accentForeground: "#ffffff", foreground: "#f2f2f2", surface0: "#101010",
};
const tokensOf = (colors: typeof theme) => new Set(Object.values(colors));

describe("#1 badge colours are theme-derived and readable", () => {
  it("maps each badge to its status token and a theme foreground", () => {
    const expectations = [
      ["attention", theme.statusDanger],
      ["question", theme.statusWarning],
      ["done", theme.statusSuccess],
    ] as const;
    for (const [badge, background] of expectations) {
      const result = dashboardBadgeColors(badge, theme);
      expect(result.background).toBe(background);
      expect(tokensOf(theme).has(result.foreground)).toBe(true);
    }
  });

  it("never lowers contrast against the default foreground", () => {
    for (const badge of ["attention", "question", "done"] as const) {
      const result = dashboardBadgeColors(badge, theme);
      const fallback = badge === "question" ? theme.surface0 : theme.accentForeground;
      const chosen = contrastRatio(result.background, result.foreground) ?? 0;
      expect(chosen).toBeGreaterThanOrEqual(contrastRatio(result.background, fallback) ?? 0);
    }
  });

  it("keeps the fallback foreground when no contrast can be computed and is deterministic", () => {
    const opaque = { ...theme, statusDanger: "var(--danger)", statusWarning: "var(--warn)", statusSuccess: "var(--ok)", foreground: "var(--fg)", surface0: "var(--bg)", accentForeground: "var(--accent-fg)" };
    expect(dashboardBadgeColors("attention", opaque).foreground).toBe("var(--accent-fg)");
    expect(dashboardBadgeColors("question", opaque).foreground).toBe("var(--bg)");
    expect(dashboardBadgeColors("done", theme)).toEqual(dashboardBadgeColors("done", theme));
  });
});

describe("#1 the helper itself hard-codes no colour", () => {
  it("contains no hex literals", () => {
    expect(readFileSync(resolve(__dirname, "../shared/dashboard-status.ts"), "utf8")).not.toMatch(/#[0-9a-fA-F]{3,8}\b/);
  });
});
describe("#1 the helper itself hard-codes no colour", () => {
  it("contains no hex literals", () => {
    expect(readFileSync(resolve(__dirname, "../shared/dashboard-status.ts"), "utf8")).not.toMatch(/#[0-9a-fA-F]{3,8}\b/);
  });
});
