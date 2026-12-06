// @vitest-environment jsdom
import { fireEvent, screen, waitFor } from "@testing-library/react";
import { describe, expect, it } from "vitest";
// The helper registers the plugin/client mocks; import it before product components.
import { mockRpc, renderClient } from "./helpers/render-client";
import { SpawnControls } from "../client/SpawnControls";
import type { TeamColors } from "../client/TeamControls";
import type { ResearchTeam } from "../shared/research-team";
import { SpawnPolicySchema, type SpawnRateStatus } from "../shared/spawn-policy";
import { en, ja, ko, zh } from "../shared/messages";

const colors: TeamColors = {
  surface0: "#000000", surface1: "#111111", surface2: "#222222", border: "#333333",
  foreground: "#ffffff", foregroundMuted: "#aaaaaa", accent: "#3366ff", accentForeground: "#ffffff",
  statusSuccess: "#00aa00", statusWarning: "#ccaa00", statusDanger: "#cc0000",
};
const role = { id: "anchor", name: "Anchor", promptFiles: ["prompts/anchor.md"], grants: [{ capability: "swarm.spawn" }] } as ResearchTeam["roles"][number];
const preferences = { workspaceId: "wks", teamId: "research" };
const base = { autoApprove: true, maxGeneratedMembers: 6, maxDepth: 2, allowedProviders: ["claude"] as const };
const withRate = SpawnPolicySchema.parse({ ...base, rate: { windowMinutes: 60, maxSpawns: 6 } });
const withoutRate = SpawnPolicySchema.parse(base);
const rateStatus: SpawnRateStatus = { windowMinutes: 60, maxSpawns: 6, used: 2, nextAvailableAt: null };
const saveInput = () => mockRpc.mock.calls.find(([name]) => name === "research.spawn-policy.set")?.[1] as { policy: Record<string, unknown> } | undefined;

function render(saved = withRate, status: SpawnRateStatus | undefined = rateStatus) {
  mockRpc.mockImplementation(async (_name, input) => input);
  return renderClient(<SpawnControls preferences={preferences} saved={saved} rateStatus={status}
    hasMembers={false} roles={[role]} colors={colors} />);
}

describe("TASK-058 spawn rate UI", () => {
  it("renders the saved rate fields and usage", () => {
    render();
    expect((screen.getByLabelText("Window (minutes)") as unknown as { value: string }).value).toBe("60");
    expect((screen.getByLabelText("Maximum spawns") as unknown as { value: string }).value).toBe("6");
    expect(screen.getByText("Used 2 / max 6 in the last 60 min")).toBeDefined();
  });

  it("defaults to 60/6 when enabling and saves the rate", async () => {
    render(withoutRate, undefined);
    expect(screen.queryByLabelText("Window (minutes)")).toBeNull();
    fireEvent.click(screen.getByLabelText("Limit automatic spawns"));
    expect((screen.getByLabelText("Window (minutes)") as unknown as { value: string }).value).toBe("60");
    expect((screen.getByLabelText("Maximum spawns") as unknown as { value: string }).value).toBe("6");
    fireEvent.click(screen.getByRole("button", { name: "Save spawn policy" }));
    await waitFor(() => expect(saveInput()?.policy.rate).toEqual({ windowMinutes: 60, maxSpawns: 6 }));
  });

  it("removes the rate when disabled and saves without it", async () => {
    render();
    fireEvent.click(screen.getByLabelText("Limit automatic spawns"));
    expect(screen.queryByLabelText("Window (minutes)")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Save spawn policy" }));
    await waitFor(() => expect(saveInput()).toBeDefined());
    expect(saveInput()?.policy).not.toHaveProperty("rate");
  });

  it("rejects out-of-range values and keeps Save disabled", async () => {
    render();
    fireEvent.change(screen.getByLabelText("Maximum spawns"), { target: { value: "1001" } });
    expect(screen.getByText("Use a window of 1–1,440 minutes and a maximum of 0–1,000 spawns.")).toBeDefined();
    fireEvent.click(screen.getByRole("button", { name: "Save spawn policy" }));
    expect(saveInput()).toBeUndefined();
  });

  it("defines the rate text in all four languages with matching placeholders", () => {
    for (const [locale, resource] of Object.entries({ en, ko, ja, zh })) {
      for (const key of ["rateEnabled", "rateWindowMinutes", "rateMaxSpawns", "rateInvalid", "rateUsage", "rateReason"] as const) {
        const value = resource.spawn[key];
        expect(typeof value, `${locale}.${key}`).toBe("string");
        expect(value.trim().length, `${locale}.${key}`).toBeGreaterThan(0);
      }
      expect(resource.spawn.rateUsage, locale).toContain("{{used}}");
      expect(resource.spawn.rateUsage, locale).toContain("{{maxSpawns}}");
      expect(resource.spawn.rateUsage, locale).toContain("{{windowMinutes}}");
    }
    expect(en.spawn.rateUsage).toBe("Used {{used}} / max {{maxSpawns}} in the last {{windowMinutes}} min");
  });
});
