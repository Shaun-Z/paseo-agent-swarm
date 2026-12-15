import type { PluginWorkspacePanelProps } from "@getpaseo/plugin/client";
import { usePaseo } from "@getpaseo/plugin/client";
import { Icon } from "@getpaseo/plugin/client/ui";
import { useQuery } from "@tanstack/react-query";
import { useMemo } from "react";
import { Animated, Platform, Text, View, type ViewStyle } from "react-native";
import { withAlpha } from "../shared/color";
import { STICKY_AVATAR_BOTTOM_INSET, stickyAvatarRange } from "../shared/feed-layout";
import { type MemberVisual } from "../shared/member-identity";
import { providerCatalogEntries } from "../shared/provider-catalog";

type Colors = PluginWorkspacePanelProps["theme"]["colors"];

/** Shared provider snapshot icons map (reuses Dashboard's ["dashboard", "providers"] query cache). */
export function useProviderIcons(): ReadonlyMap<string, string | undefined> {
  const paseo = usePaseo();
  const providers = useQuery({
    queryKey: ["dashboard", "providers"],
    queryFn: () => paseo.providers.snapshot(),
    staleTime: 60_000,
  });
  return useMemo(
    () => new Map(providerCatalogEntries(providers.data).map(entry => [entry.provider, entry.iconSvg] as const)),
    [providers.data],
  );
}

/** Circular member avatar showing provider SVG icon (when available) or monogram over our colored badge. */
export function MemberAvatar({
  visual,
  size = 26,
  showOrchestratorRing = true,
}: {
  visual: MemberVisual;
  size?: number;
  showOrchestratorRing?: boolean;
}) {
  const iconSize = Math.max(10, Math.round(size * 0.54));
  const svgSize = Math.max(10, Math.round(size * 0.62));
  const fontSize = visual.monogram.length > 1
    ? Math.max(8, Math.round(size * 0.4))
    : Math.max(9, Math.round(size * 0.48));
  const ringed = showOrchestratorRing && visual.isOrchestrator;

  return (
    <View
      style={{
        width: size,
        height: size,
        borderRadius: size / 2,
        backgroundColor: visual.avatarBg,
        borderWidth: ringed ? (size >= 22 ? 1.5 : 1) : 0,
        borderColor: ringed ? visual.nameColor : "transparent",
        alignItems: "center",
        justifyContent: "center",
        flexShrink: 0,
      }}
    >
      {visual.isUser ? (
        <Icon name="User" size={iconSize} color={visual.avatarFg} />
      ) : visual.iconSvg ? (
        <Icon icon={{ svg: visual.iconSvg }} size={svgSize} color={visual.avatarFg} />
      ) : (
        <Text
          style={{
            color: visual.avatarFg,
            fontSize,
            fontWeight: "800",
          }}
        >
          {visual.monogram}
        </Text>
      )}
    </View>
  );
}

/**
 * Full-height left rail for an Agent message/group: rests at bottom-left, rides upward along
 * the viewport bottom edge on scroll up, and stops at the top-left of the bubble group.
 */
export function StickyAvatarRail({
  visual,
  size,
  scrollY,
  viewportHeight,
  groupTop,
  groupHeight,
  bottomInset = STICKY_AVATAR_BOTTOM_INSET,
  pointerEvents,
}: {
  visual: MemberVisual;
  size: number;
  scrollY: Animated.Value;
  viewportHeight: number;
  groupTop: number;
  groupHeight: number;
  bottomInset?: number;
  pointerEvents?: "auto" | "none" | "box-none" | "box-only";
}) {
  const railStyle: ViewStyle = {
    position: "relative",
    zIndex: 1,
    width: size,
    marginRight: 6,
    flexShrink: 0,
    alignItems: "center",
    justifyContent: "flex-end",
  };

  if (Platform.OS === "web") {
    return (
      <View pointerEvents={pointerEvents} style={railStyle}>
        <View style={[{ alignItems: "center" }, { position: "sticky", bottom: bottomInset } as unknown as ViewStyle]}>
          <MemberAvatar visual={visual} size={size} />
        </View>
      </View>
    );
  }

  const range = stickyAvatarRange({
    groupTop,
    groupHeight,
    avatarSize: size,
    viewportHeight,
    bottomInset,
  });

  if (!range) {
    return (
      <View pointerEvents={pointerEvents} style={railStyle}>
        <MemberAvatar visual={visual} size={size} />
      </View>
    );
  }

  const translateY = scrollY.interpolate({
    inputRange: range.inputRange,
    outputRange: range.outputRange,
    extrapolate: "clamp",
  });

  return (
    <View pointerEvents={pointerEvents} style={railStyle}>
      <Animated.View style={{ transform: [{ translateY }] }}>
        <MemberAvatar visual={visual} size={size} />
      </Animated.View>
    </View>
  );
}
