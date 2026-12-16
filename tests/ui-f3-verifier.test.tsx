// @vitest-environment jsdom
/// <reference lib="dom" />
// Verifier tests for UI-F3 (#4262/#4264): broken swarm file state in Agent dashboard and Swarm feed, namesDefinition predicate, four languages.
import { cleanup, fireEvent, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mockPaseo, mockRpc, renderClient, translate } from "./helpers/render-client";
import { AgentDashboard } from "../client/AgentDashboard";
import { DEFAULT_FEED_STATE, TeamFeedPanel } from "../client/TeamFeedPanel";
import { KitProvider, type KitColors } from "../client/kit/theme";
import { agents, paseo, read } from "./ui-bench/data";
import { overviewWindow } from "../shared/team-overview";
import { DEFINITION_DIRECTORIES, SINGLE_DEFINITIONS, namesDefinition } from "../shared/swarm-paths";
import { en, ja, ko, zh } from "../shared/messages";

vi.setConfig({ testTimeout: 30000 });

const t = translate;
const colors: KitColors = {
  surface0: "#ffffff", surface1: "#fafafa", surface2: "#f4f4f5", border: "#e4e4e7", foreground: "#18181b", foregroundMuted: "#71717a",
  accent: "#3366ff", accentForeground: "#ffffff", statusSuccess: "#16a34a", statusWarning: "#d97706", statusDanger: "#dc2626",
};
const BROKEN = ".agents/swarms/a.yaml: members.0.roleId: unknown role";
const none = (...errors: string[]) => ({ ...read(3), team: null, file: null, members: [], identities: {}, errors });
const showDashboard = async (answer: object, withOpen = true) => {
  const open = vi.fn();
  mockPaseo.mockReturnValue(paseo({ agents: agents(0) }) as never);
  mockRpc.mockImplementation(async (name: string) => name === "research.read" ? answer : {});
  renderClient(<AgentDashboard {...({ workspaceId: "wks_bench", theme: { colors }, layout: { compact: false }, navigation: { openAgent() {} }, ...(withOpen ? { openConfiguration: open } : {}) } as never as Parameters<typeof AgentDashboard>[0])} />);
  return open;
};
const feed = (data: object, team: object | null, openConfiguration?: () => void) => {
  const settings = openConfiguration ?? vi.fn();
  const props = {
    workspaceId: "wks_bench", navigation: { openAgent() {} }, data, team, history: {}, source: { merged: null }, feedState: DEFAULT_FEED_STATE,
    onFeedStateChange() {}, filterWindow: overviewWindow("all", 0), overviewFilter: null, ...(openConfiguration ? { openConfiguration: settings } : {}),
  };
  renderClient(<KitProvider colors={colors} compact={false}><TeamFeedPanel {...(props as never as Parameters<typeof TeamFeedPanel>[0])} /></KitProvider>);
  return settings;
};
const before = (a: string, b: string) => { const text = document.body.textContent ?? ""; return text.indexOf(a) < text.indexOf(b) && text.indexOf(a) >= 0 && text.indexOf(b) >= 0; };

beforeEach(() => {
  mockRpc.mockReset(); mockPaseo.mockReset();
});
afterEach(() => vi.restoreAllMocks());

describe("UI-F3 namesDefinition", () => {
  it("recognises every definition directory and single definition path and ignores other errors", () => {
    const paths = [
      ".agents/swarms", ".agents/teams",
      ".agents/swarm.json", ".agents/swarm.yaml", ".agents/swarm.yml",
      ".agents/team.json", ".agents/team.yaml", ".agents/team.yml",
    ];
    expect([...DEFINITION_DIRECTORIES]).toEqual([".agents/swarms", ".agents/teams"]);
    expect([...SINGLE_DEFINITIONS]).toEqual(paths.slice(2));
    for (const path of paths) {
      expect(namesDefinition([`${path}/x: error`]), path).toBe(true);
      expect(namesDefinition([`Error in /home/user/project/${path}: bad`]), path).toBe(true);
    }
    expect(namesDefinition([".agents/swarms/pack/swarm.yaml: YAMLParseError"])).toBe(true);
    expect(namesDefinition(["Workspace wks is claimed by .agents/swarms/a.yaml and .agents/swarms/b.yaml."])).toBe(true);
    expect(namesDefinition([])).toBe(false);
    expect(namesDefinition(["Could not read Agent Profiles: Error: offline"])).toBe(false);
    expect(namesDefinition(["Could not read Agent Profiles: Error: offline", ".agents/other.yaml: bad"])).toBe(false);
    expect(namesDefinition(["No swarm in this Workspace yet"])).toBe(false);
  });
});

describe("UI-F3 1: Agent dashboard empty state", () => {
  it("for a broken definition shows the new title/text, the error above, and Swarm settings as the button", async () => {
    const open = await showDashboard(none(BROKEN));
    await screen.findByText(t("overview.brokenFile"));
    expect(screen.getByText(t("overview.brokenFileHint"))).toBeDefined();
    expect(screen.getByText(BROKEN)).toBeDefined();
    expect(before(BROKEN, t("overview.brokenFile"))).toBe(true);
    expect(screen.queryByText(t("overview.noSwarm"))).toBeNull();
    expect(screen.queryByText(t("overview.noSwarmHint"))).toBeNull();
    expect(screen.queryByRole("button", { name: t("research.setup.createConfiguration") })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: t("research.ui.openConfiguration") }));
    expect(open).toHaveBeenCalledTimes(1);
  });

  it("for no error or a Profiles-only error keeps the old title/text and Create configuration, with errors above", async () => {
    for (const errors of [[], ["Could not read Agent Profiles: Error: offline"]]) {
      const open = await showDashboard(none(...errors));
      await screen.findByText(t("overview.noSwarm"));
      expect(screen.getByText(t("overview.noSwarmHint"))).toBeDefined();
      expect(screen.queryByText(t("overview.brokenFile"))).toBeNull();
      expect(screen.queryByText(t("overview.brokenFileHint"))).toBeNull();
      expect(screen.queryByRole("button", { name: t("research.ui.openConfiguration") })).toBeNull();
      for (const error of errors) {
        expect(screen.getByText(error)).toBeDefined();
        expect(before(error, t("overview.noSwarm"))).toBe(true);
      }
      fireEvent.click(screen.getByRole("button", { name: t("research.setup.createConfiguration") }));
      expect(open).toHaveBeenCalledTimes(1);
      cleanup();
    }
  });

  it("a Profiles error beside a broken file error still shows the broken state with both errors above and is not hidden", async () => {
    const profile = "Could not read Agent Profiles: Error: offline";
    const open = await showDashboard(none(profile, BROKEN));
    await screen.findByText(t("overview.brokenFile"));
    expect(screen.getByText(profile)).toBeDefined();
    expect(screen.getByText(BROKEN)).toBeDefined();
    expect(before(profile, t("overview.brokenFile"))).toBe(true);
    expect(before(BROKEN, t("overview.brokenFile"))).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: t("research.ui.openConfiguration") }));
    expect(open).toHaveBeenCalledTimes(1);
  });

  it("without an open handler shows the broken sentence but no action button", async () => {
    await showDashboard(none(BROKEN), false);
    await screen.findByText(t("overview.brokenFile"));
    expect(screen.getByText(t("overview.brokenFileHint"))).toBeDefined();
    expect(screen.queryByRole("button", { name: t("research.ui.openConfiguration") })).toBeNull();
    expect(screen.queryByRole("button", { name: t("research.setup.createConfiguration") })).toBeNull();
  });
});

describe("UI-F3 2: Swarm feed empty state", () => {
  it("for a broken file uses the same texts and Swarm settings, with the error above", () => {
    const settings = feed(none(BROKEN), null, vi.fn());
    expect(screen.getByText(BROKEN)).toBeDefined();
    expect(screen.getByText(t("overview.brokenFile"))).toBeDefined();
    expect(screen.getByText(t("overview.brokenFileHint"))).toBeDefined();
    expect(before(BROKEN, t("overview.brokenFile"))).toBe(true);
    expect(screen.queryByText(t("feedTitle"))).toBeNull();
    expect(screen.queryByText(t("research.feed.noTeam"))).toBeNull();
    expect(screen.getAllByRole("button")).toHaveLength(1);
    fireEvent.click(screen.getByRole("button", { name: t("research.ui.openConfiguration") }));
    expect(settings).toHaveBeenCalledTimes(1);
  });

  it("for no error or a Profiles error uses the old feed texts and Create configuration", () => {
    for (const errors of [[], ["Could not read Agent Profiles: Error: offline"]]) {
      const settings = feed(none(...errors), null, vi.fn());
      expect(screen.getByText(t("feedTitle"))).toBeDefined();
      expect(screen.getByText(t("research.feed.noTeam"))).toBeDefined();
      expect(screen.queryByText(t("overview.brokenFile"))).toBeNull();
      expect(screen.queryByText(t("overview.brokenFileHint"))).toBeNull();
      for (const error of errors) {
        expect(screen.getByText(error)).toBeDefined();
        expect(before(error, t("feedTitle"))).toBe(true);
      }
      fireEvent.click(screen.getByRole("button", { name: t("research.setup.createConfiguration") }));
      expect(settings).toHaveBeenCalledTimes(1);
      cleanup();
    }
  });

  it("shows both errors above the sentence for a broken file beside a Profiles error", () => {
    const profile = "Could not read Agent Profiles: Error: offline";
    feed(none(profile, BROKEN), null, vi.fn());
    expect(screen.getByText(profile)).toBeDefined();
    expect(screen.getByText(BROKEN)).toBeDefined();
    expect(screen.getByText(t("overview.brokenFile"))).toBeDefined();
    expect(before(profile, t("overview.brokenFile"))).toBe(true);
    expect(before(BROKEN, t("overview.brokenFile"))).toBe(true);
  });

  it("does not use the broken text for a working swarm whose feed is still missing, even beside another broken file", () => {
    const data = { ...read(3), errors: [".agents/swarms/other.yaml: id: Required"] };
    const settings = feed(data, data.team, vi.fn());
    expect(screen.getByText(t("feedTitle"))).toBeDefined();
    expect(screen.getByText(t("research.feed.noTeam"))).toBeDefined();
    expect(screen.queryByText(t("overview.brokenFile"))).toBeNull();
    expect(screen.queryByText(t("overview.brokenFileHint"))).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: t("research.setup.createConfiguration") }));
    expect(settings).toHaveBeenCalledTimes(1);
  });

  it("without an open handler has no action button in the broken state", () => {
    feed(none(BROKEN), null);
    expect(screen.getByText(t("overview.brokenFile"))).toBeDefined();
    expect(screen.queryAllByRole("button")).toHaveLength(0);
  });
});

describe("UI-F3 4: texts in four languages", () => {
  it("has both broken-file texts in en, ko, ja and zh and keeps the old empty texts and Swarm settings key", () => {
    const resources = { en, ko, ja, zh } as const;
    for (const [lang, resource] of Object.entries(resources)) {
      expect(typeof resource.overview.brokenFile, lang).toBe("string");
      expect(resource.overview.brokenFile.length, lang).toBeGreaterThan(10);
      expect(typeof resource.overview.brokenFileHint, lang).toBe("string");
      expect(resource.overview.brokenFileHint.length, lang).toBeGreaterThan(20);
      expect(typeof resource.overview.noSwarm, lang).toBe("string");
      expect(typeof resource.overview.noSwarmHint, lang).toBe("string");
      expect(typeof resource.research.feed.noTeam, lang).toBe("string");
      expect(typeof resource.research.ui.openConfiguration, lang).toBe("string");
    }
    expect(en.overview.brokenFile).toBe("A swarm file of this Project cannot be used");
    expect(en.overview.brokenFileHint).toContain("Correct the problem shown above");
    expect(new Set(Object.values(resources).map(resource => resource.overview.brokenFile)).size).toBe(4);
    expect(new Set(Object.values(resources).map(resource => resource.overview.brokenFileHint)).size).toBe(4);
    // The new texts are not the old no-swarm texts in any language.
    for (const [lang, resource] of Object.entries(resources)) {
      expect(resource.overview.brokenFile, lang).not.toBe(resource.overview.noSwarm);
      expect(resource.overview.brokenFileHint, lang).not.toBe(resource.overview.noSwarmHint);
      expect(resource.overview.brokenFile, lang).not.toBe(resource.feedTitle);
    }
  });

  it("uses the new keys and namesDefinition in both surfaces and the shared helper", async () => {
    const { readFileSync } = await import("node:fs");
    const { join } = await import("node:path");
    const root = join(__dirname, "..");
    for (const file of ["client/AgentDashboard.tsx", "client/TeamFeedPanel.tsx"]) {
      const source = readFileSync(join(root, file), "utf8");
      expect(source, file).toContain("namesDefinition");
      expect(source, file).toContain("overview.brokenFile");
      expect(source, file).toContain("overview.brokenFileHint");
      expect(source, file).toContain("research.ui.openConfiguration");
    }
    expect(readFileSync(join(root, "shared/swarm-paths.ts"), "utf8")).toContain("export const namesDefinition");
  });
});
