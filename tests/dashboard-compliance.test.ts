import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { contrastRatio } from "../shared/color";
import { dashboardBadgeColors } from "../shared/dashboard-status";

const source = (path: string) => readFileSync(resolve(__dirname, path), "utf8");
const dashboard = () => source("../client/AgentDashboard.tsx");

const theme = {
  statusDanger: "#8f1d1d", statusWarning: "#8a5a00", statusSuccess: "#1d6b2f",
  accentForeground: "#ffffff", foreground: "#f2f2f2", surface0: "#101010",
};
const tokensOf = (colors: typeof theme) => new Set(Object.values(colors));

describe("#1 AgentDashboard colours derive from theme.colors", () => {
  it("does not use the retired hard-coded colour constants", () => {
    const text = dashboard();
    for (const retired of ["RED", "GLOW", "AMBER"]) expect(text).not.toMatch(new RegExp(`\\b${retired}\\b`));
  });

  it("contains no hard-coded hex colours", () => {
    expect(dashboard()).not.toMatch(/#[0-9a-fA-F]{3,8}\b/);
  });

  it("derives badge colours through the shared theme helper", () => {
    expect(dashboard()).toMatch(/from "\.\.\/shared\/dashboard-status"/);
    expect(dashboard()).toContain("dashboardBadgeColors(");
  });
});

describe("#2 every dashboard animation is guarded for web", () => {
  it("uses Platform.OS !== web for each useNativeDriver", () => {
    const values = [...dashboard().matchAll(/useNativeDriver:\s*([^,\n}]+)/g)].map(match => match[1]!.trim());
    expect(values.length).toBeGreaterThan(0);
    expect(values.filter(value => value !== 'Platform.OS !== "web"')).toEqual([]);
  });
});

describe("#3 the Git import sheet uses SDK scroll and text inputs", () => {
  const gitImport = () => readFileSync(resolve(__dirname, "../client/GitTeamImport.tsx"), "utf8");

  it("gets ScrollView and TextInput from the plugin SDK through the dialog and its fields", () => {
    expect(gitImport()).toMatch(/import \{ Dialog \} from "\.\/kit\/Dialog"/);
    expect(gitImport()).toMatch(/import \{[^}]*\bField\b[^}]*\} from "\.\/kit\/rows"/);
    expect(source("../client/kit/Dialog.tsx")).toMatch(/import \{[^}]*\bScrollView\b[^}]*\} from "@getpaseo\/plugin\/client\/ui"/);
    expect(source("../client/kit/rows.tsx")).toMatch(/import \{[^}]*\bTextInput as DialogInput\b[^}]*\} from "@getpaseo\/plugin\/client\/ui"/);
    expect(source("../client/kit/rows.tsx")).toContain("dialog ? DialogInput : TextInput");
  });

  it("does not fall back to raw react-native scroll or text inputs", () => {
    const reactNative = /import \{([^}]*)\} from "react-native"/.exec(gitImport())?.[1] ?? "";
    for (const primitive of ["ScrollView", "TextInput", "Modal", "KeyboardAvoidingView"]) expect(reactNative).not.toContain(primitive);
  });
});
