import { afterEach, describe, expect, it } from "vitest";
import { applyResearch } from "../server/research-team";
import type { ResearchTeam } from "../shared/research-team";
import { teamFixture } from "./fixtures/research";
import { createServerFixture, type ServerFixture } from "./fixtures/team-server";

const fixtures: ServerFixture[] = [];
afterEach(async () => { await Promise.all(fixtures.splice(0).map(fixture => fixture.cleanup())); });

/**
 * The daemon can send the same snapshot in a compact wire shape: `entries` empty and the
 * real providers under `compactSnapshot`, with thinking options shared by index.
 */
const compactSnapshot = () => ({
  entries: [],
  compactSnapshot: {
    entries: [
      { provider: "test", enabled: true, status: "ready", label: "Test", models: [
        { id: "m", label: "M", thinkingSet: 0 },
        { id: "hidden", label: "Hidden", isSelectable: false },
      ] },
      { provider: "other", enabled: true, status: "ready", models: [{ id: "m", label: "M" }] },
      { provider: "disabled", enabled: false, status: "ready", models: [{ id: "m", label: "M" }] },
    ],
    thinkingSets: [{ options: [{ id: "low", label: "Low" }, { id: "high", label: "High" }], defaultOptionId: "high" }],
  },
});

async function setup() {
  const f = await createServerFixture();
  fixtures.push(f);
  return f;
}
const apply = (f: ServerFixture, team: ResearchTeam) => applyResearch({ workspaceId: "wks", team, bindings: {} }, f.ctx);
const withMember = (patch: (team: ResearchTeam) => void) => {
  const team = teamFixture();
  patch(team);
  return team;
};

describe("#1 server Apply validates against a compact-only provider snapshot", () => {
  it("accepts providers and selectable models declared only in compactSnapshot", async () => {
    const f = await setup();
    f.setProvidersSnapshot(compactSnapshot());

    await expect(apply(f, teamFixture())).resolves.toMatchObject({ workspaceId: "wks" });
  });

  it("still rejects an unknown provider", async () => {
    const f = await setup();
    f.setProvidersSnapshot(compactSnapshot());
    const team = withMember(next => { next.members[0]!.launchSnapshot.provider = "unknown"; });

    await expect(apply(f, team)).rejects.toThrow(/provider unknown is unknown on this host/i);
  });

  it("still rejects an unknown model of a known provider", async () => {
    const f = await setup();
    f.setProvidersSnapshot(compactSnapshot());
    const team = withMember(next => { next.members[0]!.launchSnapshot.model = "missing"; });

    await expect(apply(f, team)).rejects.toThrow(/model missing is not available/i);
  });

  it("rejects a non-selectable model even though the provider is declared", async () => {
    const f = await setup();
    f.setProvidersSnapshot(compactSnapshot());
    const team = withMember(next => { next.members[0]!.launchSnapshot.model = "hidden"; });

    await expect(apply(f, team)).rejects.toThrow(/model hidden is not available/i);
  });

  it("accepts valid providers and models beside one malformed sibling", async () => {
    const f = await setup();
    f.setProvidersSnapshot({
      entries: [
        { provider: "test", enabled: true, status: "ready", models: [{ id: "m", label: "M" }, { id: "broken" }] },
        { provider: 7, enabled: true, status: "ready" },
        { provider: "other", enabled: true, status: "ready", models: [{ id: "m", label: "M" }] },
      ],
    });

    await expect(apply(f, teamFixture())).resolves.toMatchObject({ workspaceId: "wks" });
    // The malformed model was dropped with its siblings, not the whole provider.
    const invalid = withMember(next => { next.members[0]!.launchSnapshot.model = "broken"; });
    await expect(apply(f, invalid)).rejects.toThrow(/model broken is not available/i);
  });

  it("accepts valid compact providers beside a malformed one", async () => {
    const f = await setup();
    const compact = compactSnapshot();
    f.setProvidersSnapshot({
      ...compact,
      compactSnapshot: {
        ...compact.compactSnapshot,
        entries: [...compact.compactSnapshot.entries, { provider: null, enabled: true, status: "ready" }],
      },
    });

    await expect(apply(f, teamFixture())).resolves.toMatchObject({ workspaceId: "wks" });
  });

  it("rejects a provider that is declared but disabled", async () => {
    const f = await setup();
    f.setProvidersSnapshot(compactSnapshot());
    const team = withMember(next => { next.members[0]!.launchSnapshot.provider = "disabled"; });

    await expect(apply(f, team)).rejects.toThrow(/provider disabled is disabled/i);
  });
});
