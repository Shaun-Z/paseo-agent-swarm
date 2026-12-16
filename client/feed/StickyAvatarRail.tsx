import { Animated, Platform, View, type ViewStyle } from "react-native";
import { STICKY_AVATAR_BOTTOM_INSET, stickyAvatarRange } from "../../shared/feed-layout";
import type { MemberVisual } from "../../shared/member-identity";
import { space } from "../kit/theme";
import { MemberAvatar } from "../MemberAvatar";

export const AVATAR = 28;
/**
 * Full-height left rail for an Agent message/group: rests at bottom-left, rides upward along
 * the viewport bottom edge on scroll up, and stops at the top-left of the bubble group.
 */
export function StickyAvatarRail({ visual, scrollY, viewportHeight, groupTop, groupHeight, pointerEvents }: {
  visual: MemberVisual; scrollY: Animated.Value; viewportHeight: number; groupTop: number; groupHeight: number; pointerEvents?: "none";
}) {
  const rail: ViewStyle = { position: "relative", zIndex: 1, width: AVATAR, marginRight: space.sm, flexShrink: 0, alignItems: "center", justifyContent: "flex-end" };
  const avatar = <MemberAvatar visual={visual} size={AVATAR} showOrchestratorRing={false} />;
  if (Platform.OS === "web") return <View pointerEvents={pointerEvents} style={rail}>
    <View style={[{ alignItems: "center" }, { position: "sticky", bottom: STICKY_AVATAR_BOTTOM_INSET } as unknown as ViewStyle]}>{avatar}</View>
  </View>;
  const range = stickyAvatarRange({ groupTop, groupHeight, avatarSize: AVATAR, viewportHeight, bottomInset: STICKY_AVATAR_BOTTOM_INSET });
  return <View pointerEvents={pointerEvents} style={rail}>
    {range ? <Animated.View style={{ transform: [{ translateY: scrollY.interpolate({ inputRange: range.inputRange, outputRange: range.outputRange, extrapolate: "clamp" }) }] }}>{avatar}</Animated.View> : avatar}
  </View>;
}
