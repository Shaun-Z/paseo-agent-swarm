import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { generatedRequestMode } from "../shared/generated-profiles";
import { canReadModelGuide, missingGrantInstruction } from "../shared/swarm-grants";
import { proposalLaunchIssues } from "../shared/member-proposal-v2";
import { ModelGuideSchema } from "../shared/model-guide";
import { modelGuideToolView } from "../server/model-guide-view";
import { ApplySessionConflictError, GeneratedStartupError } from "../server/generated-providers";

const role = (grants?: unknown) => ({ id: "r", grants } as never);

describe("TASK-050 friction bundle", () => {
  it("allows guide reads from swarm.propose or paseo.read without adding native tools", () => {
    expect(canReadModelGuide(role([{ capability: "swarm.propose" }]), false)).toBe(true);
    expect(canReadModelGuide(role([{ capability: "paseo.read", scope: ["list_models"] }]), false)).toBe(true);
    expect(canReadModelGuide(role([{ capability: "files.read" }]), false)).toBe(false);
    expect(canReadModelGuide(role([]), false)).toBe(false);
    expect(canReadModelGuide(role(undefined), true)).toBe(true); // omitted-policy Orchestrator default
    const source = readFileSync(join(__dirname, "../shared/swarm-grants.ts"), "utf8");
    expect(source).toContain("export function canReadModelGuide");
    expect(source).not.toMatch(/files\.read.*canReadModelGuide|canReadModelGuide.*files\.read/);
  });

  it("formats missing grant instruction with only uncovered literal scopes and a Role", () => {
    const grant = { capability: "files.read" as const, scope: ["src/**", "lib/**", "src/**"] };
    expect(missingGrantInstruction(grant, "parent", value => ["src/**"].some(scope =>
      Array.isArray((value as { scope?: string[] }).scope) && (value as { scope: string[] }).scope.every(item => item === scope))))
      .toBe("Add files.read (lib/**) to Role parent.");
    expect(missingGrantInstruction({ capability: "shell" } as never, "parent", () => true)).toBeUndefined();
    expect(missingGrantInstruction({ capability: "team.message", scope: "*" } as never, "parent", () => false))
      .toBe("Add team.message (*) to Role parent.");
  });

  it("pins generated mode requirements and lists accepted modes", () => {
    expect(generatedRequestMode("codex")).toBe("auto");
    expect(generatedRequestMode("pi")).toBe("default");
    expect(generatedRequestMode("antigravity")).toBe("default");
    expect(generatedRequestMode("antigravity-cli")).toBe("default");
    expect(generatedRequestMode("claude")).toBeUndefined();
    const snapshot = { entries: [{
      provider: "codex", enabled: true, status: "ready",
      modes: [{ id: "auto" }, { id: "auto-review" }],
      models: [{ id: "gpt-6.2-sol", label: "Sol", isSelectable: true, thinkingOptions: [{ id: "low", label: "Low" }, { id: "high", label: "High" }] }],
    }] } as never;
    const issues = proposalLaunchIssues({ provider: "codex", model: "gpt-6.2-sol", modeId: "auto-review", thinkingOptionId: "ultra" },
      snapshot, "launch", true);
    expect(issues.some(issue => issue.path.endsWith("modeId") && /Accepted modeId: auto\./.test(issue.message))).toBe(true);
    expect(issues.some(issue => issue.path.endsWith("thinkingOptionId") && /Accepted thinkingOptionId: high, low\./.test(issue.message))).toBe(true);
  });

  it("marks authored routes unselectable in guide detail while preserving them", () => {
    const baseline = ModelGuideSchema.parse(parse(readFileSync(join(__dirname, "../templates/swarm-knowledge/models.yaml"), "utf8")));
    const entry = baseline.entries[0]!;
    const result = modelGuideToolView(baseline, { entries: [] } as never,
      { detail: true, modelIds: [entry.modelId] }, new Date("2026-12-05T00:00:00Z"), "/project") as {
        structuredContent?: { unselectableRoutes?: Array<{ provider: string; model: string }> };
      };
    const routes = result.structuredContent?.unselectableRoutes ?? [];
    expect(routes).toEqual(entry.routes.map(({ provider, model }) => ({ provider, model })));
  });
  it("sanitizes Pi create failures and types Apply preflight conflicts", () => {
    expect(new GeneratedStartupError("pi-1", "Pi", new Error("connection refused")).message).toBe("Generated member pi-1: Pi did not initialize.");
    expect(new GeneratedStartupError("pi-1", "Pi", new Error("initialization timed out")).message).toBe("Generated member pi-1: Pi initialization timed out.");
    expect(new GeneratedStartupError("pi-1", "Pi", new Error("exited with code 7")).message).toBe("Generated member pi-1: Pi exited with code 7.");
    expect(new ApplySessionConflictError("Multiple", "member-1").message).toBe("Multiple sessions for member member-1");
    const approvals = readFileSync(join(__dirname, "../server/member-approvals.ts"), "utf8");
    expect(approvals).toContain("Apply preflight:");
    expect(approvals).toContain('error.harness === "Pi"');
  });
});
