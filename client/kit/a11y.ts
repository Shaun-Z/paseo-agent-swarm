import { Platform, type AccessibilityState } from "react-native";

type States = { checked?: boolean; expanded?: boolean; selected?: boolean; disabled?: boolean; busy?: boolean };

/** React Native Web drops `accessibilityState`, so a state is given in both ways. */
export function a11yState(states: States) {
  const given = Object.fromEntries(Object.entries(states).filter(([, value]) => value !== undefined));
  return { accessibilityState: given as AccessibilityState, ...Object.fromEntries(Object.entries(given).map(([name, value]) => [`aria-${name}`, value])) };
}

/** More than the label says. React Native Web drops `accessibilityHint`, so a browser gets it as the description, which the pointer shows too. */
export const hint = (text: string) => ({
  accessibilityHint: text,
  ref: (element: unknown) => { if (Platform.OS === "web") (element as { setAttribute?(name: string, value: string): void } | null)?.setAttribute?.("title", text); },
});

/** Props that only a browser knows. Native views must not get them. */
export const webOnly = (props: Record<string, unknown>): object => Platform.OS === "web" ? props : {};

/** Whether a focus came from the keyboard. A press focuses too, and must not leave a ring. */
export function focusIsVisible(event: unknown): boolean {
  const target = (event as { target?: { matches?(selector: string): boolean } } | undefined)?.target;
  if (typeof target?.matches !== "function") return true;
  try { return target.matches(":focus-visible"); } catch { return true; }
}

type Focusable = { focus?(options?: { preventScroll: boolean }): void };
/** Moves the keyboard focus on the web without moving the page. */
export function focusElement(element: unknown): void {
  if (Platform.OS === "web") (element as Focusable | null | undefined)?.focus?.({ preventScroll: true });
}
