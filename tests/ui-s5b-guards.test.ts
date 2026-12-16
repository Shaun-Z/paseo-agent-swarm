import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { describe, expect, it } from "vitest";
import { en, ja, ko, zh } from "../shared/messages";

// Written independently from ui/s5b/assertions.md and spec 1.18 section 12.8.
// Old keys removed by S5b in all four languages (same set in en/ko/ja/zh), and new S5b keys.
const removedKeys = [
  "create.blank",
  "create.goalPlaceholder",
  "create.intro",
  "create.introHere",
  "create.planning",
  "create.propose",
  "current.edit",
  "current.moreFolders",
  "current.noFolderLimit",
  "current.orchestrator",
  "current.reapply",
  "current.restart",
  "current.restartConfirm",
  "current.restartConfirmBody",
  "current.restartConfirmTitle",
  "current.restartHint",
  "current.restarting",
  "guidance.dismissError",
  "progress.keepOpen",
  "progress.title",
  "research.communications",
  "research.coordination",
  "research.create",
  "research.header.switchHint",
  "research.hostBrowser.hint",
  "research.intervene",
  "research.launch.manual",
  "research.memberColor",
  "research.memberId",
  "research.memberName",
  "research.pending",
  "research.resetHint",
  "research.selectProfile",
  "research.task",
  "research.transfer.load",
  "research.ui.aboutHistory",
  "research.ui.allActivity",
  "research.ui.edit",
  "research.ui.editMember",
  "research.ui.editRole",
  "research.ui.exchange",
  "research.ui.filtersCount",
  "research.ui.help",
  "research.ui.launchSettings",
  "research.ui.noCommonPrompts",
  "research.ui.rolesAndPrompts",
  "research.ui.timeline",
  "result.applied",
  "result.cleanupFailed",
  "result.created",
  "result.openOrchestrator",
  "result.permission",
  "result.reused",
  "review.editAdded",
  "review.editChanged",
  "review.editGoalChanged",
  "review.editNoChanges",
  "review.editOrchestratorChanged",
  "review.editPlanning",
  "review.editRemoved",
  "review.editSummary",
  "review.editTeamWithAi",
  "review.orchestrator",
  "review.orchestratorHere",
  "review.redo",
  "review.teamEditRequest",
  "review.title",
  "review.undo",
  "role.applySuggestion",
  "role.discardSuggestion",
  "role.editInstructions",
  "role.folders",
  "role.improveRequestPlaceholder",
  "role.improveWithAi",
  "role.instructions",
  "role.instructionsPlanning",
  "role.instructionsTitle",
  "role.noInstructions",
  "role.noMatches",
  "role.noOptions",
  "role.providerAndModel",
  "role.saveInstructions",
  "role.searchPlaceholder",
  "role.setFolders",
  "steward.hideDiff",
  "steward.showDiff",
  "steward.status"
] as const;
const addedKeys = [
  "agentArchived",
  "agentDefault",
  "agentDelegates",
  "archiveBody",
  "archiveTitle",
  "modelGuide.evidence",
  "modelGuide.name",
  "modelGuide.none",
  "modelGuide.notes",
  "modelGuide.oldEntries",
  "modelGuide.outdated",
  "modelGuide.route",
  "modelGuide.settings",
  "modelGuide.vendor",
  "steward.about",
  "steward.discardBody",
  "steward.discardTitle",
  "steward.needsModel",
  "steward.needsProvider",
  "steward.offIssues",
  "steward.offStale",
  "steward.review",
  "steward.stopBody",
  "steward.stopKeeps",
  "steward.stopTitle"
] as const;
const resources = { en, ko, ja, zh } as const;
const lookup = (resource: unknown, key: string): unknown => key.split(".").reduce<unknown>((value, part) =>
  value && typeof value === "object" && part in value ? (value as Record<string, unknown>)[part] : undefined, resource);
const root = join(__dirname, "..");
const read = (file: string) => readFileSync(join(root, file), "utf8");
const clientFiles = (folder: string): string[] => readdirSync(folder, { withFileTypes: true }).flatMap(entry =>
  entry.isDirectory() ? entry.name === "kit" && folder === join(root, "client") ? [] : clientFiles(join(folder, entry.name)) : /\.tsx?$/.test(entry.name) ? [join(folder, entry.name)] : []);
const allSource = () => {
  const files: string[] = [];
  const walk = (dir: string) => {
    for (const name of readdirSync(join(root, dir), { withFileTypes: true })) {
      const rel = join(dir, name.name);
      if (name.isDirectory()) walk(rel); else if (/\.(tsx?|ts)$/.test(name.name)) files.push(rel);
    }
  };
  for (const dir of ["client", "shared", "server"]) walk(dir);
  files.push("index.client.tsx", "index.server.ts");
  return files;
};

/** Sizes, radii, layers and colours that come from the kit, plus the short computed-size allowlist with reasons. */
function ownStyles(source: string) {
  const code = source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
  const size = /\b(fontSize|lineHeight|border(?:TopLeft|TopRight|BottomLeft|BottomRight)?Radius)\b(?:: ([^,}\n]+))?(?=[,}\s])/g;
  const fromKit = /^(?:radius|space|type|text|textStyle)\.\w+(?:\.\w+)?$/;
  return [
    ...[...code.matchAll(size)].filter(match => !/[.\w]/.test(code[match.index! - 1] ?? "") && !fromKit.test(match[2]?.trim() ?? ""))
      .map(match => match[2] ? `${match[1]}: ${match[2].trim()}` : match[1]!),
    ...[...code.matchAll(/\bzIndex\b/g)].map(() => "zIndex"),
    ...[...code.matchAll(/["'`](?:#[0-9a-fA-F]{3,8}|rgba?\([^"'`]*|hsla?\([^"'`]*|white|black|red|green|blue|gray|grey|orange|yellow)["'`]/g)].map(match => match[0]),
  ];
}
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

describe("UI-S5b guards: old styles, text keys and removed assertions", () => {
  it("removes the old keys in all four languages and keeps the new keys; no removed key is still used in source", () => {
    for (const key of removedKeys) for (const [lang, resource] of Object.entries(resources)) expect(lookup(resource, key), `${lang}.${key} should be gone`).toBeUndefined();
    for (const key of addedKeys) for (const [lang, resource] of Object.entries(resources)) expect(typeof lookup(resource, key), `${lang}.${key}`).toBe("string");
    const sources = allSource().map(file => [file, read(file)] as const);
    for (const key of removedKeys) {
      for (const [file, source] of sources) {
        for (const quote of ['"', "'", "`"]) expect(source.includes(`${quote}${key}${quote}`), `${file} still uses removed key ${key}`).toBe(false);
      }
    }
  });

  it("removes client/ui.tsx, TeamControls.tsx and TeamAction and has no old relative ui import", () => {
    expect(existsSync(join(root, "client/ui.tsx"))).toBe(false);
    expect(existsSync(join(root, "client/TeamControls.tsx"))).toBe(false);
    for (const file of clientFiles(join(root, "client"))) {
      const source = readFileSync(file, "utf8");
      expect(source, file).not.toMatch(/\bTeamAction\b/);
      expect(source, file).not.toMatch(/from\s+["'](?:\.\.?\/)+ui["']/);
    }
  });

  it("uses no literal size, line height, radius, colour or local zIndex outside client/kit except the short computed-size allowlist", () => {
    for (const file of clientFiles(join(root, "client"))) {
      const tokens = [...new Set(ownStyles(readFileSync(file, "utf8")))].sort();
      const name = relative(join(root, "client"), file);
      const allowed = computed[name] ?? [];
      expect(tokens, name).toEqual(allowed.map(entry => entry.value).sort());
      for (const entry of allowed) expect(entry.because.length, `${name}: ${entry.value}`).toBeGreaterThan(20);
    }
    expect(ownStyles('style={{ fontSize: 11, lineHeight: 14, borderRadius: 6, zIndex: 3, color: "#fff" }}')).toEqual(["fontSize: 11", "lineHeight: 14", "borderRadius: 6", "zIndex", "\"#fff\""]);
    expect(ownStyles("style={{ ...type.body, borderRadius: radius.card, color: colors.text }} // fontSize")).toEqual([]);
  });

  it("keeps the visual controls required by section 12 in the new kit: check/crown/chevron in the popover, dialogs before stop/discard/archive, EmptyState in proposals, diff tokens", () => {
    const header = read("client/TeamHeaderButton.tsx");
    expect(header).toMatch(/name="Check"/);
    expect(header).toMatch(/name="Crown"/);
    expect(header).toMatch(/name="ChevronRight"/);
    expect(header).not.toMatch(/research\.header\.switchHint/);
    const steward = read("client/StewardPanel.tsx");
    expect(steward).toContain("steward.stopTitle");
    expect(steward).toContain("steward.discardTitle");
    expect(steward).toContain("steward.stopKeeps");
    expect(steward).not.toContain("TeamAction");
    const dashboard = read("client/AgentDashboard.tsx");
    expect(dashboard).toContain("archiveTitle");
    expect(dashboard).toContain("archiveBody");
    expect(dashboard).toContain("agentDelegates");
    expect(dashboard).toContain("subagentCount");
    const proposals = read("client/SwarmProposals.tsx");
    expect(proposals).toContain("<EmptyState");
    const diff = read("client/kit/Diff.tsx");
    expect(diff).toContain("type.mono");
    expect(diff).toContain("soft(\"good\")");
    expect(diff).toContain("soft(\"danger\")");
    expect(read("client/kit/theme.tsx")).toMatch(/mono:\s*\{\s*fontSize:\s*12,\s*lineHeight:\s*18/);
  });
});
