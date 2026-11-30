import { findSvgIconProblem } from "@getpaseo/plugin";
import { describe, expect, it } from "vitest";
import { contrastRatio, rgbHue } from "../shared/color";
import { buildMemberVisuals, hueScheme, MEMBER_HUES, memberMonogram, type ThemePaletteColors } from "../shared/member-identity";
import { monochromeProviderSvg, PROVIDER_LOGOS } from "../shared/provider-icons";
import { USER_PARTICIPANT } from "../shared/team-history";

const DARK_COLORS: ThemePaletteColors = {
  surface0: "#18181B",
  surface1: "#22232B",
  border: "#343642",
  foreground: "#F4F4F5",
  foregroundMuted: "#A1A1AA",
  accent: "#10B981",
  accentForeground: "#FFFFFF",
};

const LIGHT_COLORS: ThemePaletteColors = {
  surface0: "#FFFFFF",
  surface1: "#F6F7F9",
  border: "#E2E8F0",
  foreground: "#0F172A",
  foregroundMuted: "#64748B",
  accent: "#059669",
  accentForeground: "#FFFFFF",
};

describe("member monogram generation", () => {
  it("builds distinct 1-2 character monograms for hyphenated, camelCase, single-word and CJK names", () => {
    expect(memberMonogram("programmer-codex")).toBe("PC");
    expect(memberMonogram("programmer-pi")).toBe("PP");
    expect(memberMonogram("Code Review")).toBe("CR");
    expect(memberMonogram("codeReviewer")).toBe("CR");
    expect(memberMonogram("Mathematician")).toBe("Ma");
    expect(memberMonogram("Anchor")).toBe("An");
    expect(memberMonogram("研究员")).toBe("研");
    expect(memberMonogram("   ")).toBe("?");
  });
});

describe("member visual palette and contrast", () => {
  const members = Array.from({ length: 8 }, (_, index) => ({
    id: index === 3 ? "lead" : `member-${index}`,
    name: index === 3 ? "Anchor" : `Member ${index}`,
  }));

  it("assigns orchestrator to slot 0 and 8 unique hues with zero collisions", () => {
    const visuals = buildMemberVisuals({
      members,
      orchestratorMemberId: "lead",
      colors: DARK_COLORS,
    });

    const lead = visuals.get("lead");
    expect(lead.isOrchestrator).toBe(true);
    expect(lead.avatarBg).toBe(MEMBER_HUES[0]!.dark.avatarBg);
    expect(lead.monogram).toBe("An");

    const avatarColors = new Set(members.map(member => visuals.get(member.id).avatarBg));
    const nameColors = new Set(members.map(member => visuals.get(member.id).nameColor));
    expect(avatarColors.size).toBe(8);
    expect(nameColors.size).toBe(8);

    const user = visuals.get(USER_PARTICIPANT);
    expect(user.isUser).toBe(true);
    expect(user.avatarBg).toBe(DARK_COLORS.accent);
  });

  it("calibrates separate high-contrast colors for dark and light themes", () => {
    const darkVisuals = buildMemberVisuals({ members, orchestratorMemberId: "lead", colors: DARK_COLORS });
    const lightVisuals = buildMemberVisuals({ members, orchestratorMemberId: "lead", colors: LIGHT_COLORS });

    expect(darkVisuals.get("lead").nameColor).not.toBe(lightVisuals.get("lead").nameColor);

    for (const hue of MEMBER_HUES) {
      expect(contrastRatio("#FFFFFF", hue.dark.avatarBg)!).toBeGreaterThanOrEqual(4.5);
      expect(contrastRatio("#FFFFFF", hue.light.avatarBg)!).toBeGreaterThanOrEqual(4.5);
      expect(contrastRatio(hue.dark.name, DARK_COLORS.surface0)!).toBeGreaterThanOrEqual(4.5);
      expect(contrastRatio(hue.light.name, LIGHT_COLORS.surface0)!).toBeGreaterThanOrEqual(4.5);

      for (const value of [hue.dark.avatarBg, hue.dark.name, hue.light.avatarBg, hue.light.name]) {
        const parsed = rgbHue(value);
        if (parsed && parsed.saturation >= 0.35) {
          expect(parsed.hue < 70 || parsed.hue > 180).toBe(true);
        }
      }
    }
  });

  it("honors explicit member colors and avoids collisions for auto-assigned teammates", () => {
    const peerClaimed = buildMemberVisuals({
      members: [
        { id: "lead", name: "Anchor" },
        { id: "coder", name: "Coder", color: "indigo" },
        { id: "reviewer", name: "Reviewer" },
      ],
      orchestratorMemberId: "lead",
      colors: DARK_COLORS,
    });
    expect(peerClaimed.get("coder").hueName).toBe("indigo");
    expect(peerClaimed.get("lead").hueName).toBe("orange");
    expect(peerClaimed.get("reviewer").hueName).toBe("violet");

    const leadClaimed = buildMemberVisuals({
      members: [
        { id: "lead", name: "Anchor", color: "rose" },
        { id: "coder", name: "Coder" },
        { id: "reviewer", name: "Reviewer" },
      ],
      orchestratorMemberId: "lead",
      colors: LIGHT_COLORS,
    });
    expect(leadClaimed.get("lead").hueName).toBe("rose");
    expect(leadClaimed.get("coder").hueName).toBe("indigo");
    expect(leadClaimed.get("reviewer").hueName).toBe("orange");
    expect(hueScheme("rose", true)).toEqual(MEMBER_HUES[4]!.dark);
    expect(hueScheme("rose", false)).toEqual(MEMBER_HUES[4]!.light);
  });

  it("skips palette hues close to a non-green user accent during auto-assignment while honoring explicit overrides", () => {
    const blueAccent = buildMemberVisuals({
      members: [
        { id: "lead", name: "Anchor" },
        { id: "coder", name: "Coder" },
        { id: "explicit", name: "Pinned", color: "indigo" },
      ],
      orchestratorMemberId: "lead",
      colors: { ...LIGHT_COLORS, accent: "#2563EB" },
    });
    expect(blueAccent.get("explicit").hueName).toBe("indigo");
    expect(blueAccent.get("lead").hueName).toBe("orange");
    expect(blueAccent.get("coder").hueName).toBe("violet");
    expect(blueAccent.get("unknown-ext", "Ext").hueName).not.toBe("indigo");

    const orangeAccent = buildMemberVisuals({
      members: [
        { id: "lead", name: "Anchor" },
        { id: "coder", name: "Coder" },
      ],
      orchestratorMemberId: "lead",
      colors: { ...LIGHT_COLORS, accent: "#EA580C" },
    });
    expect(orangeAccent.get("lead").hueName).toBe("indigo");
    expect(orangeAccent.get("coder").hueName).toBe("violet");
  });

  it("normalizes provider SVGs to monochrome currentColor and preserves monogram fallback", () => {
    const claudeMono = monochromeProviderSvg(PROVIDER_LOGOS.claude!);
    expect(claudeMono).toContain('fill="currentColor"');
    expect(claudeMono).not.toContain("#D97757");

    const strokeOnly = monochromeProviderSvg('<svg viewBox="0 0 24 24" fill="none"><path stroke="#00FF00" d="M0 0L24 24"/><path fill="url(#grad)" stroke="none" d="M1 1"/></svg>');
    expect(strokeOnly).toContain('fill="none"');
    expect(strokeOnly).toContain('stroke="currentColor"');
    expect(strokeOnly).toContain('stroke="none"');
    expect(strokeOnly).not.toContain("#00FF00");
    expect(strokeOnly).not.toContain("url(#grad)");

    const visuals = buildMemberVisuals({
      members: [
        { id: "lead", name: "Anchor", launchSnapshot: { provider: "claude" } },
        { id: "coder", name: "Codex", provider: "codex" },
        { id: "pi-coder", name: "programmer-pi", launchSnapshot: { provider: "pi" } },
        { id: "plugin", name: "Gemini", provider: "antigravity-cli" },
        { id: "custom", name: "Custom", provider: "unknown-provider" },
      ],
      orchestratorMemberId: "lead",
      colors: DARK_COLORS,
      providerIcons: new Map([
        ["antigravity-cli", '<svg viewBox="0 0 24 24"><path fill="#4285F4" d="M12 2L2 22h20z"/></svg>'],
      ]),
    });

    expect(visuals.get("lead").iconSvg).toContain('fill="currentColor"');
    expect(visuals.get("lead").iconSvg).not.toContain("#D97757");
    expect(visuals.get("coder").iconSvg).toContain('fill="currentColor"');
    expect(visuals.get("pi-coder").iconSvg).toContain('fill="currentColor"');
    expect(visuals.get("pi-coder").iconSvg).toContain('fill-rule="evenodd"');
    expect(findSvgIconProblem(visuals.get("pi-coder").iconSvg!)).toBeNull();
    expect(visuals.get("plugin").iconSvg).toContain('fill="currentColor"');
    expect(visuals.get("plugin").iconSvg).not.toContain("#4285F4");
    expect(visuals.get("custom").iconSvg).toBeUndefined();
    expect(visuals.get("custom").monogram).toBe("Cu");
    expect(visuals.get(USER_PARTICIPANT).iconSvg).toBeUndefined();
  });
});
