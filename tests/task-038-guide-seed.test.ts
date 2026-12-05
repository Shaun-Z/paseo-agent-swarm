import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { copyFile, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { parse } from "yaml";
import { applyResearch, loadResearch, readResearch } from "../server/research-team";
import { MODEL_GUIDE_BASELINE } from "../server/model-guide-baseline";
import { readProjectModelGuide } from "../server/model-guide";
import { teamSessionEnvironment } from "../server/team-environment";
import { en, ja, ko, zh } from "../shared/messages";
import { MODEL_GUIDE_FILE, ModelGuideSchema, modelGuideForCatalog } from "../shared/model-guide";
import { proposalSecretIssues } from "../shared/swarm-proposal";
import { PROPOSE_MODEL_GUIDE_TOOL } from "../shared/swarm-grants";
import { generatedCodexPaseoTools } from "../shared/swarm-spawn";
import { CodexObservationSchema } from "../server/codex-startup";
import { MEMBER_LABEL, TEAM_LABEL } from "../shared/research-team";
import { teamFixture } from "./fixtures/research";
import { createServerFixture } from "./fixtures/team-server";

const originalPaseoHome = process.env.PASEO_HOME;
const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  if (originalPaseoHome === undefined) delete process.env.PASEO_HOME;
  else process.env.PASEO_HOME = originalPaseoHome;
  await Promise.all(cleanups.splice(0).map(fn => fn()));
});

function catalog() {
  return { entries: [
    { provider: "test", enabled: true, status: "ready", modes: [{ id: "plan" }, { id: "ask" }], models: [{ id: "m", label: "M" }] },
    { provider: "other", enabled: true, status: "ready", modes: [{ id: "auto" }], models: [{ id: "m", label: "Other M" }] },
  ] };
}

async function setupTeam(opts: { programmerGrants?: unknown[]; anchorGrants?: unknown[]; spawn?: boolean } = {}) {
  const f = await createServerFixture();
  cleanups.push(f.cleanup);
  const paseoHome = await realpath(await mkdtemp(join(tmpdir(), "paseo-home-038-")));
  process.env.PASEO_HOME = paseoHome;
  cleanups.push(() => rm(paseoHome, { recursive: true, force: true }));
  const snapshot = catalog();
  if (opts.spawn) snapshot.entries.push({ provider: "claude", enabled: true, status: "ready", modes: [{ id: "default" }], models: [{ id: "claude-opus-5-5", label: "Opus" }] });
  f.setProvidersSnapshot(snapshot);
  const team = teamFixture();
  if (opts.programmerGrants !== undefined) team.roles[1]!.grants = opts.programmerGrants as never;
  if (opts.anchorGrants !== undefined) team.roles[0]!.grants = opts.anchorGrants as never;
  if (opts.spawn) {
    team.roles[0]!.grants = [{ capability: "swarm.spawn" }, { capability: "swarm.propose" }] as never;
    team.roles[1]!.grants = [{ capability: "swarm.spawn" }, { capability: "swarm.propose" }] as never;
    (team as unknown as { spawnPolicy?: unknown }).spawnPolicy = { autoApprove: true, maxGeneratedMembers: 6, maxDepth: 2, allowedProviders: ["claude"] };
  }
  const applied = await applyResearch({ workspaceId: "wks", team, bindings: {} }, f.ctx);
  const lead = f.agents.find(agent => agent.labels[MEMBER_LABEL] === "lead")!;
  const leadSession = await teamSessionEnvironment({ request: {
    agentId: lead.id, workspaceId: "wks", cwd: f.root, provider: "test", purpose: "interactive", reason: "resume",
    title: "lead", background: false, labels: { [TEAM_LABEL]: team.id, [MEMBER_LABEL]: "lead" }, metadata: {}, tools: [], mcpServers: {}, env: {},
  } }, f.ctx as never);
  const coder = f.agents.find(agent => agent.labels[MEMBER_LABEL] === "coder-a")!;
  const coderSession = await teamSessionEnvironment({ request: {
    agentId: coder.id, workspaceId: "wks", cwd: f.root, provider: "test", purpose: "interactive", reason: "resume",
    title: "coder-a", background: false, labels: { [TEAM_LABEL]: team.id, [MEMBER_LABEL]: "coder-a" }, metadata: {}, tools: [], mcpServers: {}, env: {},
  } }, f.ctx as never);
  return { f, team, applied, lead, leadSession, coder, coderSession, ctx: f.ctx };
}

async function readGuide(f: Awaited<ReturnType<typeof setupTeam>>["f"]) {
  return readFile(join(f.root, MODEL_GUIDE_FILE), "utf8");
}
async function exists(f: Awaited<ReturnType<typeof setupTeam>>["f"]) {
  return readFile(join(f.root, MODEL_GUIDE_FILE), "utf8").then(() => true, () => false);
}

describe("TASK-038 1. baseline parity, parser and portability", () => {
  it("keeps the embedded baseline byte-identical to the readable template and parseable", () => {
    const template = readFileSync(resolve(__dirname, "../templates/swarm-knowledge/models.yaml"), "utf8");
    expect(MODEL_GUIDE_BASELINE).toBe(template);
    const guide = ModelGuideSchema.parse(parse(template));
    expect(guide.version).toBe(3);
    expect(guide.entries.length).toBeGreaterThan(0);
    expect(guide.entries.every(entry => entry.sources.length > 0)).toBe(true);
    expect(proposalSecretIssues({ ...guide, migrationConflicts: [] })).toEqual([]);
    expect(template).not.toMatch(/\/home\/|\/Users\/|\/tmp\/|\bsrv_[A-Za-z0-9]|\bagt_[A-Za-z0-9]|\bsk-[A-Za-z0-9]|\bghp_[A-Za-z0-9]/);
  });

  it("copies a seeded guide between temp Projects and resolves mapped and uncovered routes", async () => {
    const { f } = await setupTeam();
    const root = await realpath(await mkdtemp(join(tmpdir(), "task-038-copy-")));
    cleanups.push(() => rm(root, { recursive: true, force: true }));
    await mkdir(dirname(join(root, MODEL_GUIDE_FILE)), { recursive: true });
    await copyFile(join(f.root, MODEL_GUIDE_FILE), join(root, MODEL_GUIDE_FILE));
    expect(await readFile(join(root, MODEL_GUIDE_FILE), "utf8")).toBe(await readFile(join(f.root, MODEL_GUIDE_FILE), "utf8"));
    const copied = await readProjectModelGuide(root);
    expect(copied.version).toBe(3);
    expect(copied.entries.length).toBeGreaterThan(0);
    expect(copied.entries.every(entry => entry.sources.length > 0)).toBe(true);
    const coverage = modelGuideForCatalog(copied, {
      entries: [
        { provider: "claude", enabled: true, status: "ready", models: [{ id: "claude-opus-5-5", label: "Opus" }] },
        { provider: "unmapped-prov", enabled: true, status: "ready", models: [{ id: "unmapped-model", label: "Unmapped" }] },
      ],
    }, [], new Date("2026-12-04T00:00:00Z"));
    expect(coverage.available.map(entry => entry.modelId)).toContain("claude-opus-5-5");
    expect(coverage.unmappedRoutes.map(route => `${route.provider}/${route.model}`)).toContain("unmapped-prov/unmapped-model");
  });
});

describe("TASK-038 2. Apply seeding, overlay safety and failures", () => {
  it("seeds on the first Apply and is idempotent when the guide exists", async () => {
    const { f, applied } = await setupTeam();
    expect(applied.warnings).toBeUndefined();
    expect(await readGuide(f)).toBe(MODEL_GUIDE_BASELINE);
    const before = await readGuide(f);
    const second = await applyResearch({ workspaceId: "wks", team: teamFixture(), bindings: {} }, f.ctx);
    expect(second.warnings).toBeUndefined();
    expect(await readGuide(f)).toBe(before);
  });

  it("re-seeds a deleted guide and leaves valid/invalid existing guides byte-identical", async () => {
    const { f, team } = await setupTeam();
    await rm(join(f.root, MODEL_GUIDE_FILE), { force: true });
    await applyResearch({ workspaceId: "wks", team, bindings: {} }, f.ctx);
    expect(await readGuide(f)).toBe(MODEL_GUIDE_BASELINE);

    const valid = "version: 3\nstaleAfterDays: 90\nentries: []\n";
    await writeFile(join(f.root, MODEL_GUIDE_FILE), valid);
    const validApply = await applyResearch({ workspaceId: "wks", team, bindings: {} }, f.ctx);
    expect(validApply.warnings).toBeUndefined();
    expect(await readGuide(f)).toBe(valid);

    const invalid = "version: 3\nentries: [{ modelId: broken }]\n";
    await writeFile(join(f.root, MODEL_GUIDE_FILE), invalid);
    const invalidApply = await applyResearch({ workspaceId: "wks", team, bindings: {} }, f.ctx);
    expect(invalidApply.warnings).toEqual(["model-guide-invalid"]);
    expect(await readGuide(f)).toBe(invalid);
  });

  it("creates exactly one seed under concurrent Apply and the loser gets no warning", async () => {
    const { f, team } = await setupTeam();
    await rm(join(f.root, MODEL_GUIDE_FILE), { force: true });
    const [a, b] = await Promise.all([
      applyResearch({ workspaceId: "wks", team, bindings: {} }, f.ctx),
      applyResearch({ workspaceId: "wks", team, bindings: {} }, f.ctx),
    ]);
    expect(a.warnings).toBeUndefined();
    expect(b.warnings).toBeUndefined();
    expect(await readGuide(f)).toBe(MODEL_GUIDE_BASELINE);
  });

  it("reports a seed failure without blocking Apply and retries after repair", async () => {
    const { f, team } = await setupTeam();
    await rm(join(f.root, ".agents/swarm-knowledge"), { recursive: true, force: true });
    await writeFile(join(f.root, ".agents/swarm-knowledge"), "not a directory");
    const failed = await applyResearch({ workspaceId: "wks", team, bindings: {} }, f.ctx);
    expect(failed.warnings).toEqual(["model-guide-seed-failed"]);
    await rm(join(f.root, ".agents/swarm-knowledge"), { force: true });
    const retry = await applyResearch({ workspaceId: "wks", team, bindings: {} }, f.ctx);
    expect(retry.warnings).toBeUndefined();
    expect(await readGuide(f)).toBe(MODEL_GUIDE_BASELINE);
  });

  it("keeps the seed when a later Apply step fails", async () => {
    const f = await createServerFixture();
    cleanups.push(f.cleanup);
    f.setProvidersSnapshot(catalog());
    const base = f.ctx.paseo.workspaces.ref;
    const ctx = {
      ...f.ctx,
      paseo: { ...f.ctx.paseo, workspaces: { ...f.ctx.paseo.workspaces, ref: (id: string) => {
        const workspace = base(id);
        return { ...workspace, agents: { ...workspace.agents, create: async () => { throw new Error("create failed"); } } };
      } } },
    } as unknown as typeof f.ctx;
    await expect(applyResearch({ workspaceId: "wks", team: teamFixture(), bindings: {} }, ctx)).rejects.toThrow(/create failed/);
    expect(await readGuide(f)).toBe(MODEL_GUIDE_BASELINE);
  });

  it("does not seed from read, load, or session reopen", async () => {
    const { f, team, applied, lead } = await setupTeam();
    await rm(join(f.root, MODEL_GUIDE_FILE), { force: true });
    await readResearch({ workspaceId: "wks" }, f.ctx);
    await loadResearch({ workspaceId: "wks", path: applied.file }, f.ctx);
    await teamSessionEnvironment({ request: {
      agentId: lead.id, workspaceId: "wks", cwd: f.root, provider: "test", purpose: "interactive", reason: "resume",
      title: "lead", background: false, labels: { [TEAM_LABEL]: team.id, [MEMBER_LABEL]: "lead" }, metadata: {}, tools: [], mcpServers: {}, env: {},
    } }, f.ctx as never);
    expect(await exists(f)).toBe(false);
  });

  it("localizes both Apply warnings in all four locales and renders them in TeamPanel", () => {
    for (const [locale, resource] of Object.entries({ en, ko, ja, zh })) {
      expect(resource.applyWarnings["model-guide-invalid"].trim().length, locale).toBeGreaterThan(0);
      expect(resource.applyWarnings["model-guide-seed-failed"].trim().length, locale).toBeGreaterThan(0);
    }
    const view = readFileSync(resolve(__dirname, "../client/ResearchTeam.tsx"), "utf8");
    expect(view).toContain("applyWarnings");
    expect(view).toContain("toast.show");
  });
});

describe("TASK-038 3. swarm_propose_model_guide grant path", () => {
  const entry = (modelId: string) => ({
    modelId, vendor: "Vendor", routes: [{ provider: "test", model: "m" }],
    strengths: ["coding"], weaknesses: [],
    costTier: { value: 2, basis: "inferred" }, speedTier: { value: 3, basis: "inferred" },
    sources: [], verifiedAt: "2026-12-04",
  });

  it("gives the Orchestrator its default access and gates non-Orchestrators on swarm.propose", async () => {
    const granted = await setupTeam({ programmerGrants: [{ capability: "swarm.propose" }] });
    expect(granted.leadSession!.tools.map(tool => tool.name)).toContain(PROPOSE_MODEL_GUIDE_TOOL);
    expect(granted.coderSession!.tools.map(tool => tool.name)).toContain(PROPOSE_MODEL_GUIDE_TOOL);
    const proposal = await granted.coderSession!.tools.find(tool => tool.name === PROPOSE_MODEL_GUIDE_TOOL)!.execute(
      { upserts: [entry("coder-model")] }, { agent: { id: granted.coder.id, workspaceId: "wks" } } as never);
    expect(proposal.isError, proposal.text).toBeUndefined();

    const plain = await setupTeam({ programmerGrants: [] });
    expect(plain.leadSession!.tools.map(tool => tool.name)).toContain(PROPOSE_MODEL_GUIDE_TOOL);
    expect(plain.coderSession!.tools.map(tool => tool.name)).not.toContain(PROPOSE_MODEL_GUIDE_TOOL);
  });

  it("denies an Orchestrator with explicit empty or non-proposing grants", async () => {
    const empty = await setupTeam({ anchorGrants: [] });
    expect(empty.leadSession!.tools.map(tool => tool.name)).not.toContain(PROPOSE_MODEL_GUIDE_TOOL);
    const nonProposing = await setupTeam({ anchorGrants: [{ capability: "team.message", scope: ["coder-a"] }] });
    expect(nonProposing.leadSession!.tools.map(tool => tool.name)).not.toContain(PROPOSE_MODEL_GUIDE_TOOL);
  });

  it("rechecks the current Role so a revoked non-Orchestrator is denied", async () => {
    const h = await setupTeam({ programmerGrants: [{ capability: "swarm.propose" }] });
    const tool = h.coderSession!.tools.find(t => t.name === PROPOSE_MODEL_GUIDE_TOOL)!;
    await applyResearch({ workspaceId: "wks", team: { ...teamFixture(), roles: teamFixture().roles.map(role => role.id === "programmer" ? { ...role, grants: [] } : role) }, bindings: {} }, h.ctx);
    const denied = await tool.execute({ upserts: [entry("revoked-model")] }, { agent: { id: h.coder.id, workspaceId: "wks" } } as never);
    expect(denied.isError).toBe(true);
    expect(denied.text).toMatch(/requires the swarm\.propose grant/i);
  });

  it("denies a generated child when its non-Orchestrator parent drops all grants", async () => {
    const h = await setupTeam({ spawn: true });
    const spawnTool = h.coderSession!.tools.find(tool => tool.name === "swarm_spawn_member")!;
    expect(spawnTool).toBeDefined();
    const spawned = await spawnTool.execute({
      memberId: "guide-child", name: "Guide Child",
      role: { id: "guide-role", name: "Guide Role", promptBody: "Propose model knowledge.", grants: [{ capability: "swarm.propose" }] },
      launchSnapshot: { provider: "claude", model: "claude-opus-5-5", modeId: "default" },
    }, { agent: { id: h.coder.id, workspaceId: "wks" } } as never);
    expect(spawned.isError, spawned.text).toBeUndefined();
    const child = h.f.agents.find(agent => agent.labels[MEMBER_LABEL] === "guide-child")!;
    const childSession = await teamSessionEnvironment({ request: {
      agentId: child.id, workspaceId: "wks", cwd: h.f.root, provider: "claude", purpose: "interactive", reason: "resume",
      title: "guide-child", background: false, labels: { [TEAM_LABEL]: h.team.id, [MEMBER_LABEL]: "guide-child" },
      metadata: {}, tools: [], mcpServers: {}, env: {},
    } }, h.ctx as never);
    const proposeTool = childSession!.tools.find(tool => tool.name === PROPOSE_MODEL_GUIDE_TOOL)!;
    expect(proposeTool).toBeDefined();
    // The non-Orchestrator parent drops all grants; the child keeps swarm.propose but loses the chain.
    // Omit grants entirely on the non-Orchestrator parent (not an explicit empty list).
    const revoked = teamFixture();
    await applyResearch({ workspaceId: "wks", team: revoked, bindings: {} }, h.ctx);
    const denied = await proposeTool.execute({ upserts: [entry("child-model")] }, { agent: { id: child.id, workspaceId: "wks" } } as never);
    expect(denied.isError).toBe(true);
    expect(denied.text).toMatch(/requires the swarm\.propose grant/i);
  });

  it("adds only the Project model guide tools to the Codex union for swarm.propose", () => {
    expect(generatedCodexPaseoTools([{ capability: "swarm.propose" }])).toEqual(["swarm_model_guide", PROPOSE_MODEL_GUIDE_TOOL]);
    expect(generatedCodexPaseoTools([{ capability: "swarm.propose" }, { capability: "team.message" }]))
      .toEqual(["swarm_model_guide", PROPOSE_MODEL_GUIDE_TOOL, "team_send_message"]);
    const base = { sandbox: "readOnly", networkAccess: false, approvalPolicy: "never" };
    expect(CodexObservationSchema.safeParse({ ...base, paseoTools: [PROPOSE_MODEL_GUIDE_TOOL] }).success).toBe(true);
  });
});
