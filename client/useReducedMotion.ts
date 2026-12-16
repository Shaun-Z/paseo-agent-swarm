import { useEffect, useState } from "react";
import { AccessibilityInfo } from "react-native";

/** Whether the user asks for less motion. Undefined until the system has answered, and nothing may move before that. */
export function useReducedMotion(): boolean | undefined {
  const [reduced, setReduced] = useState<boolean>();
  useEffect(() => {
    let active = true;
    const set = (value: boolean) => { if (active) setReduced(value); };
    void AccessibilityInfo.isReduceMotionEnabled().then(set, () => set(false));
    const preference = AccessibilityInfo.addEventListener("reduceMotionChanged", set);
    return () => { active = false; preference?.remove(); };
  }, []);
  return reduced;
}
