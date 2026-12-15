import { type ReactNode, type Ref, useState } from "react";
import { Pressable, type PressableProps, type StyleProp, type View, type ViewStyle } from "react-native";
import { focusIsVisible } from "./a11y";
import { useKit } from "./theme";

export type PressState = { hovered: boolean; pressed: boolean; focused: boolean };
export type PressProps = Omit<PressableProps, "style" | "children" | "onHoverIn" | "onHoverOut" | "onFocus" | "onBlur"> & {
  ref?: Ref<View>; style(state: PressState): StyleProp<ViewStyle>; children: ReactNode;
  onHover?(inside: boolean): void; onFocusVisible?(focused: boolean): void;
};

/** A pressable that shows hover, press and keyboard focus. */
export function Press({ style, children, onHover, onFocusVisible, ...props }: PressProps) {
  const { colors } = useKit();
  const [hovered, setHovered] = useState(false), [focused, setFocused] = useState(false);
  return <Pressable accessibilityRole="button" {...props}
    onHoverIn={() => { setHovered(true); onHover?.(true); }} onHoverOut={() => { setHovered(false); onHover?.(false); }}
    onFocus={event => { if (focusIsVisible(event)) { setFocused(true); onFocusVisible?.(true); } }}
    onBlur={() => { setFocused(false); onFocusVisible?.(false); }}
    style={({ pressed }) => [style({ hovered: hovered && !props.disabled, pressed, focused }), { outlineWidth: focused ? 2 : 0, outlineStyle: "solid", outlineOffset: -2, outlineColor: colors.focus }]}>
    {children}
  </Pressable>;
}
