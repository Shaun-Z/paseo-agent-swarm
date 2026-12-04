import { readFileSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { parse, stringify } from "yaml";
import { reviewModelGuideProposal } from "../server/model-guide";
import { applyResearch } from "../server/research-team";
import { readSwarmProposals } from "../server/swarm-proposals";
import { teamSessionEnvironment } from "../server/team-environment";
import { estimateCompositions, type MemberProposalV2 } from "../shared/member-proposal-v2";
import { en, ja, ko, zh } from "../shared/messages";
import {
  MODEL_GUIDE_FILE,
  ModelGuideEntrySchema,
  ModelGuideSchema,
  ModelGuideToolSchema,
  modelGuideConfidence,
  modelGuideForCatalog,
} from "../shared/model-guide";
import { MEMBER_LABEL, TEAM_LABEL } from "../shared/research-team";
import { teamFixture } from "./fixtures/research";
import { createServerFixture } from "./fixtures/team-server";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  await Promise.all(cleanups.splice(0).map(fn => fn()));
});

function baseEntry(overrides: Record<string, unknown> = {}) {
  return {
    modelId: "deep-model",
    vendor: "DeepVendor",
    displayName: "Deep Model",
    routes: [{ provider: "base-prov", model: "deep-model" }],
    strengths: ["coding", "planning"],
    weaknesses: ["low-latency"],
    contextWindowTokens: { value: 128_000, basis: "cited", sourceIndexes: [0] },
    costTier: { value: 3, basis: "cited", sourceIndexes: [0] },
    speedTier: { value: 3, basis: "cited", sourceIndexes: [0] },
    sources: [
      { title: "Official Card", url: "https://example.com/official", publishedAt: "2026-11-01" },
      { title: "Free Mirror Pricing", url: "https://example.com/free-tier", publishedAt: "2026-11-10" },
      { title: "Ultraspeed Tier Spec", url: "https://example.com/fast-tier", publishedAt: "2026-11-15" },
    ],
    verifiedAt: "2026-11-25",
    ...overrides,
  };
}

function catalog(entries: Array<{ provider: string; ids: string[] }>) {
  return {
    entries: entries.map(({ provider, ids }) => ({
      provider,
      enabled: true,
      status: "ready",
      models: ids.map(id => ({ id, label: id })),
    })),
  };
}

async function setupTeam() {
  const f = await createServerFixture();
  cleanups.push(f.cleanup);
  await mkdir(join(f.root, "prompts"), { recursive: true });
  await writeFile(join(f.root, "prompts/common.md"), "Common");
  await writeFile(join(f.root, "prompts/anchor.md"), "Anchor");
  await writeFile(join(f.root, "prompts/programmer.md"), "Programmer");

  const team = teamFixture();
  await applyResearch({ workspaceId: "wks", team, bindings: {} }, f.ctx);
  const lead = f.agents.find(agent => agent.labels[MEMBER_LABEL] === "lead")!;
  const session = await teamSessionEnvironment({
    request: {
      agentId: lead.id, workspaceId: "wks", cwd: f.root, provider: "test", purpose: "interactive",
      reason: "resume", title: "lead", background: false,
      labels: { [TEAM_LABEL]: team.id, [MEMBER_LABEL]: "lead" },
      metadata: {}, tools: [], mcpServers: {}, env: {},
    },
  }, f.ctx as never);

  return {
    f,
    team,
    lead,
    guideTool: session!.tools.find(t => t.name === "swarm_model_guide")!,
    proposeGuideTool: session!.tools.find(t => t.name === "swarm_propose_model_guide")!,
    toolCtx: (agentId = lead.id, workspaceId = "wks") => ({ agent: { id: agentId, workspaceId } }) as never,
  };
}

describe("TASK-035 B 1. route speedTier validation and compatibility", () => {
  it("accepts optional route speed overrides with the tier, provenance and entry source-index rules", () => {
    const parsed = ModelGuideEntrySchema.parse(baseEntry({
      routes: [
        { provider: "base-prov", model: "deep-model" },
        { provider: "pro-prov", model: "deep-model-pro", speedTier: { value: 2, basis: "cited", sourceIndexes: [1] } },
        { provider: "ultra-prov", model: "deep-model-ultraspeed", speedTier: { value: 5, basis: "inferred" } },
      ],
    }));
    // Authored routes stay as authored; no inherited speed is injected.
    expect(parsed.routes[0]).toEqual({ provider: "base-prov", model: "deep-model" });
    expect(parsed.routes[1]?.speedTier).toEqual({ value: 2, basis: "cited", sourceIndexes: [1] });
    expect(parsed.routes[2]?.speedTier).toEqual({ value: 5, basis: "inferred" });
  });

  it("rejects invalid route speed values, evidence and unknown keys", () => {
    for (const bad of [
      { speedTier: { value: 3, basis: "cited" } },
      { speedTier: { value: 3, basis: "cited", sourceIndexes: [] } },
      { speedTier: { value: 3, basis: "cited", sourceIndexes: [3] } },
      { speedTier: { value: 3, basis: "inferred", sourceIndexes: [-1] } },
      { speedTier: { value: 0, basis: "inferred" } },
      { speedTier: { value: 6, basis: "inferred" } },
      { speedTier: { value: 2.5, basis: "inferred" } },
      { speedTier: { value: 3, basis: "wrong" } },
      { speedTier: { value: 3, basis: "cited", sourceIndexes: [1], extra: true } },
    ]) {
      expect(ModelGuideEntrySchema.safeParse(baseEntry({ routes: [{ provider: "p", model: "m", ...bad }] })).success, JSON.stringify(bad)).toBe(false);
    }
  });

  it("keeps a route speed absent when authored and accepts the field in the agent-facing tool schema", () => {
    const plain = ModelGuideSchema.parse({ version: 3, entries: [baseEntry()] });
    expect(plain.entries[0]?.routes).toEqual([{ provider: "base-prov", model: "deep-model" }]);
    expect("speedTier" in (plain.entries[0]!.routes[0]!)).toBe(false);

    const valid = ModelGuideToolSchema.safeParse({
      upserts: [baseEntry({ routes: [{ provider: "base-prov", model: "deep-model", speedTier: { value: 4, basis: "cited", sourceIndexes: [0] } }] })],
    });
    expect(valid.success).toBe(true);
    const invalid = ModelGuideToolSchema.safeParse({
      upserts: [baseEntry({ routes: [{ provider: "base-prov", model: "deep-model", speedTier: { value: 9, basis: "inferred" } }] })],
    });
    expect(invalid.success).toBe(false);
  });
});

describe("TASK-035 B 2. effective speed origin, route confidence, and cost invariance", () => {
  it("resolves inherited and overridden speed with route/entry origin and preserves TASK-028 route confidence", () => {
    const entry = ModelGuideEntrySchema.parse(baseEntry({
      modelId: "mimo",
      speedTier: { value: 3, basis: "inferred" },
      routes: [
        { provider: "base-prov", model: "mimo" },
        { provider: "pro-prov", model: "mimo-pro", speedTier: { value: 2, basis: "cited", sourceIndexes: [1] } },
        { provider: "ultra-prov", model: "mimo-ultraspeed", speedTier: { value: 5, basis: "inferred" } },
      ],
    }));
    // The entry itself is inferred because entry speed is inferred.
    expect(modelGuideConfidence(entry)).toBe("inferred");

    const res = modelGuideForCatalog(
      ModelGuideSchema.parse({ version: 3, entries: [entry] }),
      catalog([
        { provider: "base-prov", ids: ["mimo"] },
        { provider: "pro-prov", ids: ["mimo-pro"] },
        { provider: "ultra-prov", ids: ["mimo-ultraspeed"] },
      ]),
      [],
      new Date("2026-11-30T00:00:00Z"),
    );
    const routes = res.available[0]!.catalogRoutes;
    // Inherited entry speed: effective value is entry-sourced and does NOT degrade route confidence.
    expect(routes[0]).toMatchObject({
      provider: "base-prov",
      confidence: "verified",
      speedTier: { value: 3, basis: "inferred", source: "entry" },
      costTier: { value: 3, basis: "cited", sourceIndexes: [0], source: "entry" },
    });
    // Explicit cited route speed: route-sourced, still verified.
    expect(routes[1]).toMatchObject({
      provider: "pro-prov",
      confidence: "verified",
      speedTier: { value: 2, basis: "cited", sourceIndexes: [1], source: "route" },
    });
    // Explicit inferred route speed: the route becomes inferred.
    expect(routes[2]).toMatchObject({
      provider: "ultra-prov",
      confidence: "inferred",
      speedTier: { value: 5, basis: "inferred", source: "route" },
    });
    // Route overrides do not change the canonical entry's confidence.
    expect(res.available[0]?.confidence).toBe("inferred");

    // Inherited cited speed keeps the entry's source indexes and entry origin.
    const cited = ModelGuideEntrySchema.parse(baseEntry({
      modelId: "cited-speed",
      speedTier: { value: 3, basis: "cited", sourceIndexes: [0] },
      routes: [{ provider: "base-prov", model: "cited-speed" }],
    }));
    const citedRes = modelGuideForCatalog(
      ModelGuideSchema.parse({ version: 3, entries: [cited] }),
      catalog([{ provider: "base-prov", ids: ["cited-speed"] }]),
      [],
      new Date("2026-11-30T00:00:00Z"),
    );
    expect(citedRes.available[0]?.catalogRoutes[0]?.speedTier).toEqual({
      value: 3, basis: "cited", sourceIndexes: [0], source: "entry",
    });
  });

  it("does not change cost tiers, knownSum or cost ranking when only route speed differs", () => {
    const entry = ModelGuideEntrySchema.parse(baseEntry({
      modelId: "mimo",
      routes: [
        { provider: "base-prov", model: "mimo" },
        { provider: "fast-prov", model: "mimo-ultraspeed", speedTier: { value: 5, basis: "cited", sourceIndexes: [0] } },
      ],
    }));
    const guide = ModelGuideSchema.parse({ version: 3, entries: [entry] });
    const res = modelGuideForCatalog(
      guide,
      catalog([{ provider: "base-prov", ids: ["mimo"] }, { provider: "fast-prov", ids: ["mimo-ultraspeed"] }]),
      [],
      new Date("2026-11-30T00:00:00Z"),
    );
    for (const route of res.available[0]!.catalogRoutes) {
      expect(route.costTier).toEqual({ value: 3, basis: "cited", sourceIndexes: [0], source: "entry" });
    }

    const proposal = {
      compositions: [
        { id: "base", label: "Base", tier: "economy", rationale: "Base route.", members: [
          { id: "m-base", roleId: "worker", knowledgeRefs: ["base-prov/mimo"], launchSnapshot: { provider: "base-prov", model: "mimo" } },
        ] },
        { id: "fast", label: "Fast", tier: "economy", rationale: "Fast route.", members: [
          { id: "m-fast", roleId: "worker", knowledgeRefs: ["fast-prov/mimo-ultraspeed"], launchSnapshot: { provider: "fast-prov", model: "mimo-ultraspeed" } },
        ] },
      ],
    } as unknown as MemberProposalV2;
    const estimates = estimateCompositions(proposal, guide, new Date("2026-11-30T00:00:00Z"));
    expect(estimates.find(item => item.id === "base")?.knownSum).toBe(3);
    expect(estimates.find(item => item.id === "fast")?.knownSum).toBe(3);
  });
});

describe("TASK-035 B 3. proposal diff, v3 round trip and entry baseline", () => {
  it("shows a route speed change in the diff, writes it with comments, and invalidates an overlapping same-entry proposal", async () => {
    const { f, proposeGuideTool, toolCtx } = await setupTeam();
    await mkdir(join(f.root, ".agents/swarm-knowledge"), { recursive: true });
    const entry = baseEntry({
      modelId: "route-speed",
      vendor: "SpeedVendor",
      displayName: "Route Speed",
      routes: [{ provider: "base-prov", model: "route-speed" }],
      verifiedAt: "2026-11-20",
    });
    await writeFile(join(f.root, MODEL_GUIDE_FILE), "# Route speed header\n" + stringify({
      version: 3, staleAfterDays: 90, ignoredRoutes: [], entries: [entry],
    }, { lineWidth: 0 }));

    const upsert = (speed: number) => baseEntry({
      modelId: "route-speed",
      vendor: "SpeedVendor",
      displayName: "Route Speed",
      routes: [{ provider: "base-prov", model: "route-speed", speedTier: { value: speed, basis: "cited", sourceIndexes: [1] } }],
      verifiedAt: "2026-11-20",
    });

    const propA = await proposeGuideTool.execute({ upserts: [upsert(2)] }, toolCtx());
    expect(propA.isError, propA.text).toBeUndefined();
    const idA = (propA.structuredContent as { proposalId: string }).proposalId;
    const diffA = (await readSwarmProposals({ workspaceId: "wks" }, f.ctx)).proposals.find(p => p.id === idA);
    expect(diffA?.kind).toBe("model-guide");
    if (diffA?.kind === "model-guide") {
      expect(diffA.changes[0]?.kind).toBe("changed");
      if (diffA.changes[0]?.kind === "changed") {
        expect(diffA.changes[0].after.routes[0]).toMatchObject({
          provider: "base-prov",
          model: "route-speed",
          speedTier: { value: 2, basis: "cited", sourceIndexes: [1] },
        });
      }
    }

    // A second proposal against the same old entry baseline changes the route speed differently.
    const propB = await proposeGuideTool.execute({ upserts: [upsert(4)] }, toolCtx());
    expect(propB.isError, propB.text).toBeUndefined();
    const idB = (propB.structuredContent as { proposalId: string }).proposalId;

    await expect(reviewModelGuideProposal({ workspaceId: "wks", proposalId: idA, decision: "approve" }, f.ctx))
      .resolves.toEqual({ status: "approved" });
    const saved = await readFile(join(f.root, MODEL_GUIDE_FILE), "utf8");
    expect(saved).toContain("# Route speed header");
    const savedGuide = parse(saved) as { entries: Array<{ routes: Array<Record<string, unknown>> }> };
    expect(savedGuide.entries[0]?.routes[0]?.speedTier).toEqual({ value: 2, basis: "cited", sourceIndexes: [1] });

    // V3 round trip: the saved file parses back and resolves the route speed against the catalog.
    const roundTrip = ModelGuideSchema.parse(parse(saved));
    const res = modelGuideForCatalog(roundTrip, catalog([{ provider: "base-prov", ids: ["route-speed"] }]), [], new Date("2026-11-30T00:00:00Z"));
    expect(res.available[0]?.catalogRoutes[0]).toMatchObject({
      provider: "base-prov",
      confidence: "verified",
      speedTier: { value: 2, basis: "cited", sourceIndexes: [1], source: "route" },
    });

    // The overlapping proposal is stale because the entry baseline includes its route speed.
    const after = (await readSwarmProposals({ workspaceId: "wks" }, f.ctx)).proposals;
    expect(after.find(p => p.id === idB)?.status).toBe("stale");
    await expect(reviewModelGuideProposal({ workspaceId: "wks", proposalId: idB, decision: "approve" }, f.ctx))
      .rejects.toThrow(/changed since proposal/i);
  });

  it("rejects an invalid route speed through the propose tool without writing a proposal", async () => {
    const { f, proposeGuideTool, toolCtx } = await setupTeam();
    const before = (await readSwarmProposals({ workspaceId: "wks" }, f.ctx)).proposals.length;
    const res = await proposeGuideTool.execute({
      upserts: [baseEntry({
        routes: [{ provider: "base-prov", model: "deep-model", speedTier: { value: 3, basis: "cited" } }],
      })],
    }, toolCtx());
    expect(res.isError).toBe(true);
    expect(res.text).toMatch(/speedTier/i);
    expect((await readSwarmProposals({ workspaceId: "wks" }, f.ctx)).proposals).toHaveLength(before);
  });
});

describe("TASK-035 B 4. UI, docs and locale parity", () => {
  it("renders route speed with the existing localized text and documents route speed overrides", () => {
    const view = readFileSync(resolve(__dirname, "../client/ModelGuideProposal.tsx"), "utf8");
    expect(view).toContain("route.speedTier");
    expect(view).toMatch(/hasOverrides\s*=\s*route\.costTier \|\| route\.speedTier/);
    expect(view).toContain("modelGuide.speedTier");

    const readme = readFileSync(resolve(__dirname, "../README.md"), "utf8");
    const overview = readFileSync(resolve(__dirname, "../OVERVIEW.md"), "utf8");
    const template = readFileSync(resolve(__dirname, "../templates/roles/model-researcher.md"), "utf8");
    expect(readme).toMatch(/route can override cost tier, speed tier, context window and maximum output/i);
    expect(overview).toMatch(/route can override relative cost tier, speed tier, context window and maximum output/i);
    expect(template).toMatch(/route override/i);

    for (const [locale, resource] of Object.entries({ en, ko, ja, zh })) {
      expect(resource.modelGuide.speedTier, locale).toContain("{{value}}");
    }
  });
});
