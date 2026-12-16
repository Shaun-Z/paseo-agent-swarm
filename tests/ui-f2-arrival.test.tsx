// @vitest-environment jsdom
import { fireEvent, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { mockPaseo, mockRpc, renderClient, translate } from "./helpers/render-client";
import { AgentDashboard } from "../client/AgentDashboard";
import { agents, paseo, read } from "./ui-bench/data";
import { type KitColors, KitProvider } from "../client/kit/theme";
import { overviewWindow } from "../shared/team-overview";
import { DEFAULT_FEED_STATE, TeamFeedPanel } from "../client/TeamFeedPanel";
const colors: KitColors = { surface0: "#000000", surface1: "#111111", surface2: "#222222", border: "#333333", foreground: "#ffffff", foregroundMuted: "#aaaaaa", accent: "#3366ff", accentForeground: "#ffffff", statusSuccess: "#00aa00", statusWarning: "#ccaa00", statusDanger: "#cc0000" };
const gone = { status: "missing", agentId: null };
const arrive = async (answer: object, text: RegExp) => {
  const openConfiguration = vi.fn();
  mockPaseo.mockReturnValue(paseo({ agents: agents(0) }) as never);
  mockRpc.mockImplementation(async (name: string) => name === "research.read" ? answer : {});
  renderClient(<AgentDashboard {...({ workspaceId: "wks_bench", theme: { colors }, layout: { compact: false }, openConfiguration, navigation: { openAgent() {} } } as never as Parameters<typeof AgentDashboard>[0])} />);
  await screen.findByText(text);
  return openConfiguration;
};

/** A press on a swarm card in Agent swarms leads to the dashboard, so nobody may be stuck there. */
describe("Arriving on the dashboard of a swarm that cannot work", () => {
  it("names the step and leads to the settings while no member has a session", async () => {
    const settings = await arrive(read(3, { members: { lead: gone, backend: gone, reviewer: gone } }), /^Release Lead has no session/);
    expect(screen.getAllByText(translate("overview.missingHint"))).toHaveLength(3);
    fireEvent.click(screen.getByRole("button", { name: `${translate("research.ui.openConfiguration")}: Release Lead` }));
    expect(settings).toHaveBeenCalledTimes(1);
  });

  const none = (...errors: string[]) => ({ ...read(3), team: null, file: null, members: [], identities: {}, errors });
  const texts = () => ["brokenFile", "noSwarm"].map(key => screen.queryAllByText(translate(`overview.${key}`)).length + screen.queryAllByText(translate(`overview.${key}Hint`)).length).join();
  it.each([".agents/swarms/a.yaml: members.0.roleId: unknown role", ".agents/swarms/pack/swarm.yaml: YAMLParseError", ".agents/teams/old.yml: id: Required", ".agents/swarm.json: SyntaxError",
    "Workspace wks_bench is claimed by .agents/swarms/a.yaml and .agents/swarms/b.yaml."])("says that a file cannot be used, below its error, and leads to the settings: %s", async error => {
    const settings = await arrive(none(error), /cannot be used$/);
    expect(texts()).toBe("2,0");
    expect(document.body.textContent!.indexOf(error)).toBeLessThan(document.body.textContent!.indexOf(translate("overview.brokenFile")));
    expect(screen.queryByRole("button", { name: translate("research.setup.createConfiguration") })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: translate("research.ui.openConfiguration") }));
    expect(settings).toHaveBeenCalledTimes(1);
  });

  it.each([[[]], [["Could not read Agent Profiles: Error: offline"]]])("says that there is no swarm yet when no file is named: %j", async errors => {
    const settings = await arrive(none(...errors), /^No swarm in this Workspace yet$/);
    expect(texts()).toBe("0,2");
    for (const error of errors) expect(screen.getByText(error)).toBeDefined();
    expect(screen.queryByRole("button", { name: translate("research.ui.openConfiguration") })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: translate("research.setup.createConfiguration") }));
    expect(settings).toHaveBeenCalledTimes(1);
  });

  it.each([[".agents/swarms/a.yaml: id: Required", "overview.brokenFile", "overview.brokenFileHint", "research.ui.openConfiguration"],
    ["Could not read Agent Profiles: Error: offline", "feedTitle", "research.feed.noTeam", "research.setup.createConfiguration"]])("uses the same texts in the Swarm feed: %s", (error, title, text, action) => {
    const settings = vi.fn(), props = { workspaceId: "wks_bench", navigation: { openAgent() {} }, data: none(error), team: null, history: {}, source: { merged: null }, feedState: DEFAULT_FEED_STATE, onFeedStateChange() {}, filterWindow: overviewWindow("all", 0), overviewFilter: null, openConfiguration: settings };
    renderClient(<KitProvider colors={colors} compact={false}><TeamFeedPanel {...(props as never as Parameters<typeof TeamFeedPanel>[0])} /></KitProvider>);
    for (const shown of [error, translate(title), translate(text)]) expect(screen.getByText(shown)).toBeDefined();
    expect(screen.getAllByRole("button")).toHaveLength(1);
    fireEvent.click(screen.getByRole("button", { name: translate(action) }));
    expect(settings).toHaveBeenCalledTimes(1);
  });

  it("does not blame another file while the feed of a working swarm is not there yet", () => {
    const data = { ...read(3), errors: [".agents/swarms/other.yaml: id: Required"] };
    const props = { workspaceId: "wks_bench", navigation: { openAgent() {} }, data, team: data.team, history: {}, source: { merged: null }, feedState: DEFAULT_FEED_STATE, onFeedStateChange() {}, filterWindow: overviewWindow("all", 0), overviewFilter: null };
    renderClient(<KitProvider colors={colors} compact={false}><TeamFeedPanel {...(props as never as Parameters<typeof TeamFeedPanel>[0])} /></KitProvider>);
    expect(screen.queryByText(translate("overview.brokenFile"))).toBeNull();
  });
});
