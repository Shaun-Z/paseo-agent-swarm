import { hueDistance, isDarkColor, withAlpha } from "./color";
import { monochromeProviderSvg, providerIcon } from "./provider-icons";
import { USER_PARTICIPANT } from "./team-history";

export const MEMBER_HUE_NAMES = [
  "indigo",
  "orange",
  "violet",
  "cyan",
  "rose",
  "amber",
  "orchid",
  "slate",
] as const;

export type MemberHueName = (typeof MEMBER_HUE_NAMES)[number];

export interface MemberVisual {
  id: string;
  monogram: string;
  iconSvg?: string;
  hueName: MemberHueName | null;
  isUser: boolean;
  isOrchestrator: boolean;
  avatarBg: string;
  avatarFg: string;
  nameColor: string;
  bubbleBg: string;
  bubbleBorder: string;
  citeBar: string;
  citeBg: string;
  badgeBg: string;
}

export interface HuePair {
  name: MemberHueName;
  dark: { avatarBg: string; name: string };
  light: { avatarBg: string; name: string };
}

/**
 * 8 perceptually distinct non-green hues ordered for maximum wheel separation on typical 2-8 member teams
 * while staying clear of Paseo's green User accent.
 * Every avatarBg meets >= 4.5:1 contrast with #FFFFFF; name colors meet >= 5.5:1 on dark/light surfaces.
 */
export const MEMBER_HUES: readonly HuePair[] = [
  { name: "indigo", dark: { avatarBg: "#4361EE", name: "#8CA6FF" }, light: { avatarBg: "#3B5BDB", name: "#2B46B8" } },
  { name: "orange", dark: { avatarBg: "#C94F0E", name: "#FB923C" }, light: { avatarBg: "#C2410C", name: "#B83B0B" } },
  { name: "violet", dark: { avatarBg: "#7C3AED", name: "#C4B5FD" }, light: { avatarBg: "#6D28D9", name: "#6D28D9" } },
  { name: "cyan", dark: { avatarBg: "#0277BD", name: "#38BDF8" }, light: { avatarBg: "#0369A1", name: "#0369A1" } },
  { name: "rose", dark: { avatarBg: "#D92365", name: "#FB7185" }, light: { avatarBg: "#C81E5A", name: "#BE123C" } },
  { name: "amber", dark: { avatarBg: "#9A6200", name: "#FBBF24" }, light: { avatarBg: "#925C00", name: "#854D0E" } },
  { name: "orchid", dark: { avatarBg: "#B326B0", name: "#E879F9" }, light: { avatarBg: "#9E1F9B", name: "#8E1B8B" } },
  { name: "slate", dark: { avatarBg: "#475569", name: "#CBD5E1" }, light: { avatarBg: "#475569", name: "#334155" } },
];

const CJK_CHAR = /^[\u3040-\u30ff\u3400-\u9fff\uac00-\ud7af]/;

/** Generates an unmistakable 1-2 character monogram for avatars. */
export function memberMonogram(label: string): string {
  const trimmed = label.trim();
  if (!trimmed) return "?";
  const first = [...trimmed][0]!;
  if (CJK_CHAR.test(first)) return first;
  const tokens = trimmed
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .split(/[\s_-]+/)
    .filter(Boolean);
  if (tokens.length >= 2) {
    return `${[...tokens[0]!][0]!.toUpperCase()}${[...tokens[1]!][0]!.toUpperCase()}`;
  }
  const chars = [...tokens[0]!];
  if (chars.length === 1) return chars[0]!.toUpperCase();
  return `${chars[0]!.toUpperCase()}${chars[1]!.toLowerCase()}`;
}

export interface ThemePaletteColors {
  surface0: string;
  surface1: string;
  border: string;
  foreground: string;
  foregroundMuted: string;
  accent: string;
  accentForeground: string;
}

function resolveMemberIconSvg(
  member: { provider?: string; launchSnapshot?: { provider?: string } },
  providerIcons?: ReadonlyMap<string, string | undefined>,
): string | undefined {
  const provider = (member.provider ?? member.launchSnapshot?.provider ?? "").trim();
  if (!provider) return undefined;
  const icon = providerIcon(provider, providerIcons?.get(provider) ?? providerIcons?.get(provider.toLowerCase()));
  return icon.kind === "svg" ? monochromeProviderSvg(icon.svg) : undefined;
}

function visualFromSlot(
  id: string,
  monogram: string,
  slot: number,
  isOrchestrator: boolean,
  dark: boolean,
  iconSvg?: string,
): MemberVisual {
  const pair = MEMBER_HUES[((slot % MEMBER_HUES.length) + MEMBER_HUES.length) % MEMBER_HUES.length]!;
  const scheme = dark ? pair.dark : pair.light;
  const bubbleAlpha = dark ? (isOrchestrator ? 0.17 : 0.13) : (isOrchestrator ? 0.10 : 0.07);
  const borderAlpha = dark ? 0.36 : 0.26;
  const citeAlpha = dark ? 0.16 : 0.10;
  const badgeAlpha = dark ? 0.20 : 0.13;
  return {
    id,
    monogram,
    ...(iconSvg ? { iconSvg } : {}),
    hueName: pair.name,
    isUser: false,
    isOrchestrator,
    avatarBg: scheme.avatarBg,
    avatarFg: "#FFFFFF",
    nameColor: scheme.name,
    bubbleBg: withAlpha(scheme.avatarBg, bubbleAlpha),
    bubbleBorder: withAlpha(scheme.avatarBg, borderAlpha),
    citeBar: scheme.avatarBg,
    citeBg: withAlpha(scheme.avatarBg, citeAlpha),
    badgeBg: withAlpha(scheme.avatarBg, badgeAlpha),
  };
}

/** Returns calibrated dark/light colors for a curated member hue. */
export function hueScheme(name: MemberHueName, dark: boolean): { avatarBg: string; name: string } {
  const pair = MEMBER_HUES.find(item => item.name === name) ?? MEMBER_HUES[0]!;
  return dark ? pair.dark : pair.light;
}

function hashSlot(id: string, length: number): number {
  let hash = 0;
  for (let i = 0; i < id.length; i++) hash = (hash * 31 + id.charCodeAt(i)) >>> 0;
  return hash % length;
}

/** Builds collision-free, theme-calibrated visual identities for all team members and the user. */
export function buildMemberVisuals(input: {
  members: readonly { id: string; name?: string; color?: MemberHueName; provider?: string; launchSnapshot?: { provider?: string } }[];
  orchestratorMemberId: string;
  colors: ThemePaletteColors;
  providerIcons?: ReadonlyMap<string, string | undefined>;
}): {
  map: ReadonlyMap<string, MemberVisual>;
  get: (id: string, fallbackName?: string) => MemberVisual;
} {
  const dark = isDarkColor(input.colors.surface0);
  const map = new Map<string, MemberVisual>();

  map.set(USER_PARTICIPANT, {
    id: USER_PARTICIPANT,
    monogram: "U",
    hueName: null,
    isUser: true,
    isOrchestrator: false,
    avatarBg: input.colors.accent,
    avatarFg: input.colors.accentForeground,
    nameColor: input.colors.accent,
    bubbleBg: withAlpha(input.colors.accent, dark ? 0.22 : 0.12),
    bubbleBorder: withAlpha(input.colors.accent, dark ? 0.45 : 0.32),
    citeBar: input.colors.accent,
    citeBg: withAlpha(input.colors.accent, dark ? 0.16 : 0.10),
    badgeBg: withAlpha(input.colors.accent, dark ? 0.22 : 0.14),
  });

  const clashesWithUserAccent = (slot: number): boolean => {
    const pair = MEMBER_HUES[slot]!;
    const scheme = dark ? pair.dark : pair.light;
    const bgDist = hueDistance(scheme.avatarBg, input.colors.accent);
    if (bgDist !== null && bgDist < 26) return true;
    const nameDist = hueDistance(scheme.name, input.colors.accent);
    return nameDist !== null && nameDist < 26;
  };

  const usedSlots = new Set<number>();

  // Pass 1: apply explicit color overrides and reserve their hue slots.
  for (const member of input.members) {
    const slot = member.color ? MEMBER_HUES.findIndex(item => item.name === member.color) : -1;
    if (slot < 0) continue;
    usedSlots.add(slot);
    map.set(
      member.id,
      visualFromSlot(
        member.id,
        memberMonogram(member.name ?? member.id),
        slot,
        member.id === input.orchestratorMemberId,
        dark,
        resolveMemberIconSvg(member, input.providerIcons),
      ),
    );
  }

  let overflow = 0;
  const claimUnusedSlot = (preferred?: number): number => {
    if (preferred !== undefined && !usedSlots.has(preferred) && !clashesWithUserAccent(preferred)) {
      usedSlots.add(preferred);
      return preferred;
    }
    for (let slot = 0; slot < MEMBER_HUES.length; slot++) {
      if (!usedSlots.has(slot) && !clashesWithUserAccent(slot)) {
        usedSlots.add(slot);
        return slot;
      }
    }
    for (let slot = 0; slot < MEMBER_HUES.length; slot++) {
      if (!usedSlots.has(slot)) {
        usedSlots.add(slot);
        return slot;
      }
    }
    return overflow++ % MEMBER_HUES.length;
  };

  // Pass 2: assign auto members from remaining unused hues, prioritizing the orchestrator.
  const lead = input.members.find(member => member.id === input.orchestratorMemberId);
  if (lead && !map.has(lead.id)) {
    const slot = claimUnusedSlot(0);
    map.set(
      lead.id,
      visualFromSlot(
        lead.id,
        memberMonogram(lead.name ?? lead.id),
        slot,
        true,
        dark,
        resolveMemberIconSvg(lead, input.providerIcons),
      ),
    );
  }

  for (const member of input.members) {
    if (member.id === input.orchestratorMemberId || map.has(member.id)) continue;
    const slot = claimUnusedSlot();
    map.set(
      member.id,
      visualFromSlot(
        member.id,
        memberMonogram(member.name ?? member.id),
        slot,
        false,
        dark,
        resolveMemberIconSvg(member, input.providerIcons),
      ),
    );
  }

  const nonClashingSlots = MEMBER_HUES
    .map((_, index) => index)
    .filter(slot => !clashesWithUserAccent(slot));
  const fallbackPool = nonClashingSlots.length > 0 ? nonClashingSlots : MEMBER_HUES.map((_, index) => index);

  return {
    map,
    get: (id: string, fallbackName?: string) => {
      const existing = map.get(id);
      if (existing) return existing;
      const slot = fallbackPool[hashSlot(id, fallbackPool.length)]!;
      return visualFromSlot(id, memberMonogram(fallbackName ?? id), slot, id === input.orchestratorMemberId, dark);
    },
  };
}
