// @vitest-environment jsdom
// Verifier tests for UI-F5 (#4294, #4297, #4299, #4301, #4302, #4307):
// sunken palette values and contrast, one card with an in-place open entry, header/group hierarchy,
// full-width entry lines, weaker inner lines, all contents inside the card, real dialogs, and guided prompt text.
import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { Text, View } from "react-native";
import { beforeEach, describe, expect, it, vi } from "vitest";
// The helper registers the plugin/client mocks; import it before product components.
import { mockPaseo, mockRpc, renderClient, translate } from "./helpers/render-client";
import { renderEditor } from "./helpers/editor";
import { teamFixture } from "./fixtures/research";
import { ResearchTeamEditor } from "../client/ResearchTeam";
import { InfoTipHost } from "../client/InfoTipHost";
import { PromptDraft } from "../client/editor/PromptFiles";
import { Diff } from "../client/kit/Diff";
import { Card, OpenEntry } from "../client/kit/layout";
import { KitProvider, kitPalette, radius, type KitColors } from "../client/kit/theme";
import { contrastRatio, mixColors, parseRgb, relativeLuminance } from "../shared/color";

const theme = (changes: Partial<KitColors> = {}): KitColors => ({
  surface0: "#ffffff", surface1: "#fafafa", surface2: "#f4f4f5", border: "#e4e4e7", foreground: "#18181b", foregroundMuted: "#71717a",
  accent: "#1f6b45", accentForeground: "#ffffff", statusSuccess: "#1f6b45", statusWarning: "#a05a00", statusDanger: "#b00020", ...changes,
} as KitColors);
const dark = theme({
  surface0: "#181b1a", surface1: "#1e2120", surface2: "#272a29", border: "#333333", foreground: "#fafafa", foregroundMuted: "#a1a1aa",
  accent: "#3366ff", accentForeground: "#ffffff", statusSuccess: "#00aa00", statusWarning: "#ccaa00", statusDanger: "#cc0000",
});
const light = theme();
const sepia = theme({ surface0: "#f4ecd8", surface1: "#efe5cc", surface2: "#e6dabc", foreground: "#433422", foregroundMuted: "#9c8a6d", accent: "#c98a2b", statusWarning: "rgba(200, 120, 0, 0.6)" });
const oled = theme({ ...dark, surface0: "#000000", surface1: "#0a0a0a", surface2: "#181818" });
const slate = theme({ ...dark, surface0: "#282c34", surface1: "#2f333d", surface2: "#383c48" });

const css = (el: Element) => getComputedStyle(el as never);
const sameColor = (a: string, b: string) => {
  const left = parseRgb(a), right = parseRgb(b);
  return !!left && !!right && left.every((channel, index) => channel === right[index]);
};
const alphaOf = (el: Element) => {
  const match = /rgba\([^)]*,\s*([\d.]+)\)/.exec(css(el).backgroundColor);
  return match ? Number(match[1]) : 1;
};
const lineOf = (el: Element) => ({ height: parseFloat(css(el).height), left: parseFloat(css(el).marginLeft) || 0, right: parseFloat(css(el).marginRight) || 0, alpha: alphaOf(el) });
const framed = (el: Element) => css(el).borderTopLeftRadius === `${radius.card}px`;
const cards = (el: unknown) => { const found: Element[] = []; for (let at = (el as Element).parentElement; at; at = at.parentElement) if (framed(at)) found.push(at); return found; };
const heading = (name: string) => screen.getByRole("heading", { name });
const sizeOf = (el: Element) => parseFloat((el as unknown as { style: { fontSize?: string } }).style.fontSize ?? "");
const onto = (text: string, ground: string, under: string) => {
  const alpha = Number(/,\s*([\d.]+)\)$/.exec(ground.startsWith("rgba") ? ground : "")?.[1] ?? 1);
  return contrastRatio(text, mixColors(ground, under, alpha) ?? under) ?? 0;
};

describe("UI-F5 palette: sunken ground", () => {
  it("uses the approved values and the darker-than-card / not-above-page rules in dark, light, OLED, slate and sepia", () => {
    const cases: Array<[string, KitColors, string | null]> = [
      ["dark", dark, "rgb(21, 23, 22)"], ["light", light, "rgb(237, 237, 237)"],
      ["OLED", oled, "rgb(7, 7, 7)"], ["slate", slate, "rgb(33, 36, 43)"], ["sepia", sepia, null],
    ];
    for (const [name, colors, expected] of cases) {
      const palette = kitPalette(colors);
      if (expected) expect(sameColor(palette.sunken, expected), name).toBe(true);
      const page = relativeLuminance(palette.page)!, card = relativeLuminance(palette.card)!, sunken = relativeLuminance(palette.sunken)!;
      expect(sunken, name).toBeLessThan(card);
      if (page > 0 && card > page) expect(sunken, `${name} below the page`).toBeLessThanOrEqual(page);
      for (const text of [palette.text, palette.muted, palette.accent, palette.good, palette.warning, palette.danger]) {
        for (const fill of ["rgba(0, 0, 0, 0)", palette.fill, palette.fillHover]) {
          expect(onto(text, fill, palette.sunken), `${name} ${text} on ${fill}`).toBeGreaterThanOrEqual(4.45);
        }
        for (const tone of ["neutral", "good", "warning", "danger"] as const) {
          expect(onto(palette.soft(tone).text, palette.soft(tone).ground, palette.sunken), `${name} soft ${tone}`).toBeGreaterThanOrEqual(4.45);
        }
      }
      const field = mixColors(colors.foreground, palette.sunken, 0.06)!;
      expect(contrastRatio(field, palette.sunken)!, name).toBeGreaterThan(1.05);
      expect(contrastRatio(field, palette.sunken)!, name).toBeGreaterThanOrEqual((contrastRatio(mixColors(colors.foreground, palette.card, 0.06)!, palette.card) ?? 0) * 0.97);
    }
  });

  it("draws the Steward diff on the sunken ground", () => {
    renderClient(<KitProvider colors={dark} compact={false}><View testID="diff"><Diff before={"a\n"} after={"b\n"} /></View></KitProvider>);
    const diff = screen.getByTestId("diff").firstElementChild!;
    expect(sameColor(css(diff).backgroundColor, kitPalette(dark).sunken)).toBe(true);
  });
});

const teamState = () => {
  const team = teamFixture();
  const coder = team.members[1]!;
  coder.backup = { launch: { provider: "opencode", model: "flash" }, when: { failure: { usageLimitOver: "2h", signedOutAfter: "10m", runtimeLostAfter: "10m" }, quota: { remainingAtMost: 10, resetsLaterThan: "2h" } } } as never;
  team.roles[1]!.grants = [{ capability: "team.message", scope: ["lead"] }, { capability: "shell" }] as never;
  // Put the programmed Role first so an open custom Role has another Role row below it.
  team.roles = [team.roles[1]!, team.roles[0]!];
  return {
    project: { id: "prj", name: "Demo", root: "/project" }, workspace: "research", file: ".agents/swarms/research.yaml", team, teamIdEditable: false,
    generatedMembers: [], profiles: [], bindings: {}, identities: {}, errors: [], dismissedHints: [],
    members: [
      { id: "lead", agentId: "agent-lead", status: "idle", pending: false, error: null, sessionSettings: null, settingsChanged: false },
      { id: "coder-a", agentId: "agent-a", status: "error", pending: true, error: "Session lost.", conditionsNotApplied: true, settingsChanged: false,
        sessionSettings: { provider: "codex", model: "gpt-6.2", modeId: "build", thinkingOptionId: "high", effectiveThinkingOptionId: "high" } },
      { id: "coder-b", agentId: "agent-b", status: "idle", pending: false, error: null, sessionSettings: null, settingsChanged: false },
    ],
  };
};

function showEditor(moreRpc: Record<string, (input: unknown) => unknown> = {}) {
  mockPaseo.mockReturnValue({ agents: { subscribe: () => () => {} }, providers: { snapshot: async () => ({ entries: [] }), subscribe: () => () => {}, listFeatures: async () => ({ features: [], error: null }) } });
  mockRpc.mockReset().mockImplementation(async (name, input) => {
    if (name === "research.read") return teamState();
    if (name === "research.create-draft.read") return { state: null };
    if (name === "research.steward.read") return { steward: null, change: null };
    if (moreRpc[name]) return moreRpc[name]!(input);
    return {};
  });
  return renderClient(<KitProvider colors={dark} compact={false}><InfoTipHost>
    <ResearchTeamEditor target={{ workspaceId: "wks" }} theme={{ colors: dark } as never} layout={{ compact: false, width: 1000, height: 800 } as never} />
  </InfoTipHost></KitProvider>);
}

const groundOf = (element: Element, colors: KitColors) => {
  const sunken = kitPalette(colors).sunken;
  for (let at = element.parentElement; at; at = at.parentElement) if (sameColor(css(at).backgroundColor, sunken)) return at;
  return undefined;
};

beforeEach(() => { mockPaseo.mockReset(); });

describe("UI-F5 one list card with an open entry", () => {
  it("keeps all members in one card, the Orchestrator in its own, and puts the open member between two full-width lines on the sunken ground", async () => {
    showEditor();
    fireEvent.click(await screen.findByRole("tab", { name: /^Members/ }));
    const row = await screen.findByRole("button", { name: /^coder-a, / });
    const mainCard = cards(row)[0]!;
    expect(mainCard).toBeDefined();
    const closedLabel = row.getAttribute("aria-label");
    const closedPadding = css(row).paddingLeft;
    const otherRows = [screen.getByRole("button", { name: /^lead, / }), screen.getByRole("button", { name: /^coder-b, / })];

    fireEvent.click(row);
    const nameHeading = await screen.findByRole("heading", { name: "coder-a" });
    expect(cards(nameHeading)).toEqual([mainCard]);
    expect(cards(screen.getByRole("button", { name: `${translate("editor.done")}: coder-a` }))).toEqual([mainCard]);
    for (const other of otherRows) expect(cards(other)).toEqual([mainCard]);
    const orch = screen.getByRole("button", { name: /^Orchestrator, / });
    const orchCard = cards(orch)[0]!;
    expect(orchCard).not.toBe(mainCard);
    expect(orchCard.contains(otherRows[0]!)).toBe(false);
    expect(cards(screen.getByRole("button", { name: translate("research.addMember") }))).toEqual([]);

    const ground = groundOf(screen.getByLabelText(translate("editor.name")), dark)!;
    expect(ground).toBeDefined();
    expect(sameColor(css(ground).backgroundColor, kitPalette(dark).sunken)).toBe(true);
    expect(ground.contains(nameHeading)).toBe(false);
    const openEntry = ground.parentElement!;
    const head = openEntry.firstElementChild as Element;
    expect(head.contains(nameHeading)).toBe(true);
    expect(css(head).paddingLeft).toBe(closedPadding);
    expect(parseFloat(css(head).height) || parseFloat(css(head).minHeight)).toBeGreaterThanOrEqual(62);
    const lineAfterHead = ground.previousElementSibling!;
    expect(lineOf(lineAfterHead)).toMatchObject({ height: 1, left: 0, right: 0, alpha: 0.18 });
    const openWrapper = openEntry.parentElement!;
    const nextLine = openWrapper.nextElementSibling?.firstElementChild as Element;
    expect(lineOf(nextLine)).toMatchObject({ height: 1, left: 0, right: 0, alpha: 0.18 });
    expect(nextLine.nextElementSibling?.textContent).toContain("coder-b");

    // Group lines are weaker and shorter than the full-width entry lines; rows are weaker still.
    const runs = heading(translate("editor.runsOn"));
    const runsSection = runs.parentElement!.parentElement!.parentElement!;
    const groupLine = runsSection.firstElementChild!;
    expect(lineOf(groupLine)).toMatchObject({ height: 1, alpha: 0.14 });
    expect(lineOf(groupLine).left).toBeGreaterThan(0);
    expect(lineOf(groupLine).right).toBeGreaterThan(0);
    expect(sizeOf(nameHeading)).toBe(16);
    expect(sizeOf(runs)).toBe(14);
    expect(sameColor(css(runs).color, kitPalette(dark).text)).toBe(true);

    // Everything that belongs to the member is inside the card and on the ground.
    const values = [
      screen.getByText("Session lost."), screen.getByText(translate("research.ui.pending")), screen.getByText(translate("backup.notApplied")),
      screen.getByRole("switch", { name: translate("backup.automatic") }), screen.getByRole("switch", { name: translate("backup.failure.usageLimitOver") }),
      screen.getByRole("switch", { name: translate("backup.failure.signedOutAfter") }), screen.getByRole("switch", { name: translate("backup.failure.runtimeLostAfter") }),
      screen.getByRole("switch", { name: translate("backup.quota") }), screen.getByRole("switch", { name: translate("backup.quotaResets") }),
      screen.getByRole("button", { name: translate("backup.remove") }), heading(translate("backup.title")), screen.getByText(translate("backup.consent")),
      screen.getByText(new RegExp(translate("research.ui.savedSettings"))), screen.getByText(new RegExp(translate("research.ui.sessionSettings"))),
    ];
    for (const element of values) {
      expect(cards(element), element.textContent ?? "").toEqual([mainCard]);
      expect(ground.contains(element), element.textContent ?? "").toBe(true);
    }

    // "Switch automatically" is set apart by a group line and space, without a title.
    const automatic = screen.getByRole("switch", { name: translate("backup.automatic") });
    const beforeAutomatic = Array.from(ground.querySelectorAll("*")).filter(el => parseFloat(css(el).height) === 1 && !!(el.compareDocumentPosition(automatic) & Node.DOCUMENT_POSITION_FOLLOWING));
    const separation = beforeAutomatic.at(-1)!;
    expect(lineOf(separation)).toMatchObject({ height: 1, alpha: 0.14 });
    expect(lineOf(separation).left).toBeGreaterThan(0);
    expect(lineOf(separation).right).toBeGreaterThan(0);

    fireEvent.click(screen.getByRole("button", { name: `${translate("editor.done")}: coder-a` }));
    const closedAgain = await screen.findByRole("button", { name: /^coder-a, / });
    expect(closedAgain.getAttribute("aria-label")).toBe(closedLabel);
    expect(closedAgain.getAttribute("aria-expanded")).toBe("false");
    expect(screen.queryByRole("heading", { name: "coder-a" })).toBeNull();

    // First and last member open keep the same one card and rounded card frame.
    for (const member of ["lead", "coder-b"]) {
      fireEvent.click(screen.getByRole("button", { name: new RegExp(`^${member}, `) }));
      const openHeading = await screen.findByRole("heading", { name: member });
      expect(cards(openHeading)).toEqual([mainCard]);
      const ground = groundOf(screen.getByLabelText(translate("editor.name")), dark)!;
      expect(cards(ground)).toEqual([mainCard]);
      expect(css(mainCard).borderTopLeftRadius).toBe(`${radius.card}px`);
      expect(framed(ground)).toBe(false);
      if (member === "coder-b") {
        const entryRoot = ground.parentElement!;
        expect(entryRoot.parentElement!.nextElementSibling).toBeNull();
      }
      fireEvent.click(screen.getByRole("button", { name: `${translate("editor.done")}: ${member}` }));
    }
  });

  it("keeps all Roles in one card; an open Role contains its prompt files and permissions; Swarm and Limits sit below Permissions", async () => {
    showEditor({
      "research.prompt-files": () => ({ directory: "", parent: null, truncated: false, entries: [{ name: "review.md", path: "prompts/review.md", kind: "file" }] }),
    });
    fireEvent.click(await screen.findByRole("tab", { name: /^Roles/ }));
    const programmer = await screen.findByRole("button", { name: /^Programmer, / });
    const mainCard = cards(programmer)[0]!;
    const anchor = screen.getByRole("button", { name: /^Anchor, / });
    expect(cards(anchor)).toEqual([mainCard]);
    expect(cards(screen.getByRole("button", { name: translate("review.addRole") }))).toEqual([]);

    fireEvent.click(programmer);
    const nameHeading = await screen.findByRole("heading", { name: "Programmer" });
    expect(cards(nameHeading)).toEqual([mainCard]);
    expect(cards(anchor)).toEqual([mainCard]);
    const ground = groundOf(screen.getByLabelText(translate("role.name")), dark)!;
    expect(ground).toBeDefined();
    expect(ground.contains(nameHeading)).toBe(false);
    const openEntry = ground.parentElement!;
    expect(lineOf(ground.previousElementSibling!)).toMatchObject({ height: 1, left: 0, right: 0, alpha: 0.18 });
    const openWrapper = openEntry.parentElement!;
    const nextLine = openWrapper.nextElementSibling!.firstElementChild!;
    expect(lineOf(nextLine)).toMatchObject({ height: 1, left: 0, right: 0, alpha: 0.18 });
    expect(nextLine.nextElementSibling?.textContent).toContain("Anchor");

    const promptHeading = heading(translate("editor.promptFiles"));
    const permissionsHeading = heading(translate("permissions.title"));
    const swarmHeading = heading(translate("permissions.groups.swarm"));
    const limitsHeading = heading(translate("permissions.groups.workspace"));
    const contents = [
      screen.getByLabelText(translate("role.name")), screen.getByLabelText(translate("research.roleId")), promptHeading,
      screen.getByRole("button", { name: `${translate("editor.chooseFiles")}: ${translate("editor.promptFiles")}` }),
      screen.getByRole("button", { name: `${translate("editor.typePath")}: ${translate("editor.promptFiles")}` }),
      screen.getByRole("button", { name: translate("editor.removeFile", { file: "prompts/programmer.md" }) }),
      permissionsHeading, screen.getByRole("tablist", { name: translate("permissions.title") }), screen.getByText(translate("permissions.customHelp")),
      swarmHeading, limitsHeading,
      screen.getByRole("button", { name: translate("editor.more", { name: translate("permissions.groups.swarm") }) }),
      screen.getByRole("button", { name: translate("editor.more", { name: translate("permissions.groups.workspace") }) }),
      screen.getByRole("switch", { name: translate("permissions.capabilities.teamMessage.label") }),
      screen.getByRole("switch", { name: translate("permissions.capabilities.shell.label") }),
      screen.getByRole("switch", { name: translate("permissions.capabilities.filesRead.label") }),
    ];
    for (const element of contents) {
      expect(cards(element), element.textContent ?? "").toEqual([mainCard]);
      expect(ground.contains(element), element.textContent ?? "").toBe(true);
    }

    // Permissions, Prompt files and Name share the group rank; Swarm and Limits are one level lower, small and muted,
    // with a row line (or space), never a group line.
    expect(sizeOf(promptHeading)).toBe(14);
    expect(sizeOf(permissionsHeading)).toBe(14);
    for (const part of [swarmHeading, limitsHeading]) {
      expect(sizeOf(part)).toBe(12);
      expect(sizeOf(part)).toBeLessThan(sizeOf(permissionsHeading));
      expect(sameColor(css(part).color, kitPalette(dark).muted)).toBe(true);
      expect(sameColor(css(part).color, kitPalette(dark).text)).toBe(false);
    }
    const permissionsLine = permissionsHeading.parentElement!.parentElement!.parentElement!.firstElementChild!;
    const swarmLine = swarmHeading.parentElement!.parentElement!.parentElement!.firstElementChild!;
    expect(lineOf(permissionsLine)).toMatchObject({ height: 1, alpha: 0.14 });
    expect(lineOf(swarmLine)).toMatchObject({ height: 1, alpha: 0.07 });
    expect(lineOf(swarmLine).left).toBeGreaterThan(0);
    expect(lineOf(swarmLine).right).toBeGreaterThan(0);

    // A real dialog opened from the open Role has its own normal cards, not the open entry's unframed parts.
    fireEvent.click(screen.getByRole("button", { name: `${translate("editor.chooseFiles")}: ${translate("editor.promptFiles")}` }));
    const dialog = within(await screen.findByRole("dialog", { name: translate("research.picker.choose") }));
    const option = await dialog.findByRole("checkbox", { name: "review.md" });
    expect(cards(option).length).toBeGreaterThanOrEqual(1);
    expect(cards(option)[0]).not.toBe(mainCard);
    expect(framed(cards(option)[0]!)).toBe(true);
  });

  it("keeps the guided prompt text inside the open Role card without a nested frame", () => {
    renderClient(<KitProvider colors={dark} compact={false}><InfoTipHost>
      <Card rows open={0}><OpenEntry head={<Text>Reviewer</Text>}>
        <PromptDraft title="Prompt files" pathLabel="Path" textLabel="Text" path="prompts/review.md" text="Review everything." onPath={() => {}} onText={() => {}} />
      </OpenEntry></Card>
    </InfoTipHost></KitProvider>);
    const card = cards(screen.getByText("Reviewer"))[0]!;
    expect(card).toBeDefined();
    expect(cards(heading("Prompt files"))).toEqual([card]);
    expect(cards(screen.getByLabelText("Path"))).toEqual([card]);
    expect(cards(screen.getByLabelText("Text"))).toEqual([card]);
  });
});
