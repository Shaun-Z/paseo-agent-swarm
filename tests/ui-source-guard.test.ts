import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { describe, expect, it } from "vitest";

const client = join(__dirname, "../client");
const files = (folder: string): string[] => readdirSync(folder, { withFileTypes: true }).flatMap(entry =>
  entry.isDirectory() ? entry.name === "kit" && folder === client ? [] : files(join(folder, entry.name)) : /\.tsx?$/.test(entry.name) ? [join(folder, entry.name)] : []);

/** Sizes that follow from something else. Everything else comes from `client/kit/theme.tsx`. */
const computed: Record<string, { value: string; because: string }[]> = {
  "AgentDashboard.tsx": [
    { value: "borderRadius: size / 3", because: "The logo of a provider has another size in every level of the agent tree." },
    { value: "borderRadius: layout.borderRadius", because: "shared/dashboard-density.ts holds the sizes of the agent tree." },
    { value: "borderRadius: layout.borderRadius + by", because: "The light around a card of the agent tree follows its corner." },
    { value: "borderTopLeftRadius: corner", because: "A line of the agent tree bends less when the way is short." },
    { value: "borderBottomLeftRadius: corner", because: "The same for a line that goes down." },
  ],
  "MemberAvatar.tsx": [{ value: "fontSize", because: "The letters of an avatar grow with it. They are a picture of the name, which stands beside it." }],
};
const size = /\b(fontSize|lineHeight|border(?:TopLeft|TopRight|BottomLeft|BottomRight)?Radius)\b(?:: ([^,}\n]+))?(?=[,}\s])/g;
const fromKit = /^(?:radius|space|type|text|textStyle)\.\w+(?:\.\w+)?$/;

/** What a file sets by itself although the kit has it. */
function own(source: string): string[] {
  const code = source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
  return [
    ...[...code.matchAll(size)].filter(match => !/[.\w]/.test(code[match.index - 1] ?? "") && !fromKit.test(match[2]?.trim() ?? "")).map(match => match[2] ? `${match[1]}: ${match[2].trim()}` : match[1]!),
    ...[...code.matchAll(/\bzIndex\b/g)].map(() => "zIndex"),
    ...[...code.matchAll(/["'`](?:#[0-9a-fA-F]{3,8}|rgba?\([^"'`]*|hsla?\([^"'`]*|white|black|red|green|blue|gray|grey|orange|yellow)["'`]/g)].map(match => match[0]),
  ];
}

describe("sizes, layers and colors come from the kit", () => {
  it.each(files(client).map(file => relative(client, file)))("%s", file => {
    const allowed = (computed[file] ?? []).map(entry => entry.value);
    expect([...new Set(own(readFileSync(join(client, file), "utf8")))].sort()).toEqual([...allowed].sort());
  });

  it("finds a size, a layer and a color that stand in a file", () => {
    expect(own("style={{ fontSize: 11, lineHeight: 14, borderRadius: 6, zIndex: 3, color: \"#fff\", backgroundColor: 'rgba(0, 0, 0, 0.2)' }}"))
      .toEqual(["fontSize: 11", "lineHeight: 14", "borderRadius: 6", "zIndex", "\"#fff\"", "'rgba(0, 0, 0, 0.2)'"]);
    expect(own("style={{ ...type.body, borderRadius: radius.card, color: colors.text }} // fontSize")).toEqual([]);
  });

  it("has no old building blocks any more", () => {
    expect(readdirSync(client)).not.toContain("ui.tsx");
    for (const file of files(client)) expect(readFileSync(file, "utf8"), file).not.toMatch(/\bTeamAction\b|from "\.{1,2}\/ui"/);
  });
});
