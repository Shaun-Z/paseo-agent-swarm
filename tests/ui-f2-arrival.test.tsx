// @vitest-environment jsdom
import { fireEvent, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { mockPaseo, mockRpc, renderClient, translate } from "./helpers/render-client";
import { AgentDashboard } from "../client/AgentDashboard";
import { agents, paseo, read } from "./ui-bench/data";
import type { KitColors } from "../client/kit/theme";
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

  it("shows what is wrong with the file and leads to the settings", async () => {
    const settings = await arrive({ ...read(3), team: null, file: null, members: [], identities: {}, errors: [".agents/swarms/a.yaml: members.0.roleId: unknown role"] }, /a\.yaml.*unknown role/);
    fireEvent.click(screen.getByRole("button", { name: translate("research.setup.createConfiguration") }));
    expect(settings).toHaveBeenCalledTimes(1);
  });
});
