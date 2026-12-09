import { existsSync } from "node:fs";
import { mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { PluginSessionOpenRequest } from "@getpaseo/plugin/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createTeamEditorDraft } from "../client/team-editor-draft";
import { listCreateDrafts, readCreateDraft, writeCreateDraft } from "../server/create-drafts";
import { applyResearch, loadResearch, readResearch, resetResearchMember } from "../server/research-team";
import { readSwarmProposals } from "../server/swarm-proposals";
import { setSpawnPolicy } from "../server/swarm-spawn";
import { serializeTeamConfig, parseTeamConfig } from "../server/team-config";
import { deleteTeam, previewTeamDelete, projectTeamsList, reconnectTeam } from "../server/team-directory";
import { teamSessionEnvironment } from "../server/team-environment";
import { MEMBER_LABEL, ResearchTeamSchema, TEAM_LABEL, runtimeFile } from "../shared/research-team";
import { TEAM_PROMPTS_ENV, TEAM_STATE_ENV } from "../shared/team-storage";
import { teamFixture } from "./fixtures/research";
import { createServerFixture } from "./fixtures/team-server";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  await Promise.all(cleanups.splice(0).map(fn => fn()));
});

function makeTeam(id: string, workspace: string) {
  return ResearchTeamSchema.parse({
    ...teamFixture(),
    id,
    workspace,
    goal: `${workspace} goal`,
  });
}

function withCreateReceipts(f: Awaited<ReturnType<typeof createServerFixture>>, loseFirstReply = false) {
  const api = f.ctx.paseo;
  type Create = ReturnType<typeof api.workspaces.ref>["agents"]["create"];
  const receipts = new Map<string, { workspaceId: string; handle: Awaited<ReturnType<Create>> }>();
  const keys: string[] = [];
  let hiddenAgent: (typeof f.agents)[number] | undefined;
  const paseo: typeof api = {
    ...api,
    workspaces: {
      ...api.workspaces,
      ref(target) {
        const workspace = api.workspaces.ref(target);
        const workspaceId = typeof target === "string" ? target : target.id;
        const create: Create = async options => {
          const key = options.idempotencyKey;
          if (!key) throw new Error("Missing create key");
          keys.push(key);
          const existing = receipts.get(key);
          if (existing) {
            if (existing.workspaceId !== workspaceId) throw new Error("agent_request_key_conflict");
            if (hiddenAgent?.id === existing.handle.id) {
              f.agents.push(hiddenAgent);
              hiddenAgent = undefined;
            }
            return existing.handle;
          }
          const handle = await workspace.agents.create(options);
          receipts.set(key, { workspaceId, handle });
          if (loseFirstReply && keys.length === 1) {
            // The first list after a lost create response can still be stale.
            const index = f.agents.findIndex(agent => agent.id === handle.id);
            expect(index).toBeGreaterThanOrEqual(0);
            [hiddenAgent] = f.agents.splice(index, 1);
            throw new Error("agent_request_outcome_unknown");
          }
          return handle;
        };
        return { ...workspace, agents: { ...workspace.agents, create } };
      },
    },
  };
  return { ctx: { ...f.ctx, paseo }, keys };
}

describe("P2-11 configured-member create keys", () => {
  it("applies in the reconnected Workspace with the original sessions still live", async () => {
    const f = await createServerFixture();
    cleanups.push(f.cleanup);
    f.addWorkspace({ id: "wks-a", title: "Alpha" });
    f.addWorkspace({ id: "wks-b", title: "Beta" });
    const { ctx } = withCreateReceipts(f);
    const team = makeTeam("alpha-swarm", "Alpha");
    await applyResearch({ workspaceId: "wks-a", team, bindings: {} }, ctx);
    const moved = await reconnectTeam({ projectId: f.projects[0]!.id, file: ".agents/swarms/alpha.yaml", workspaceId: "wks-b" }, ctx);
    expect(moved.ok).toBe(true);
    await expect(applyResearch({ workspaceId: "wks-b", team: { ...team, workspace: "Beta" }, bindings: {} }, ctx))
      .resolves.toMatchObject({ workspaceId: "wks-b" });
    expect(f.agents.filter(agent => agent.workspaceId === "wks-a" && !agent.archivedAt)).toHaveLength(team.members.length);
    expect(f.agents.filter(agent => agent.workspaceId === "wks-b" && !agent.archivedAt)).toHaveLength(team.members.length);
  });

  it("reuses a same-Workspace create key after losing the reply and uses fresh UUIDs for resets", async () => {
    const f = await createServerFixture();
    cleanups.push(f.cleanup);
    const { ctx, keys } = withCreateReceipts(f, true);
    const team = makeTeam("research-swarm", "research");
    const input = { workspaceId: "wks", team, bindings: {} };
    await expect(applyResearch(input, ctx)).rejects.toThrow("agent_request_outcome_unknown");
    await applyResearch(input, ctx);
    expect(keys[1]).toBe(keys[0]);
    expect(f.agents).toHaveLength(team.members.length);
    await resetResearchMember({ workspaceId: "wks", memberId: team.orchestratorMemberId }, ctx);
    await resetResearchMember({ workspaceId: "wks", memberId: team.orchestratorMemberId }, ctx);
    const resets = keys.slice(-2);
    expect(new Set(resets).size).toBe(2);
    for (const key of resets) expect(key).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  });
});

describe("TASK-046 Workspace rename preserves bound swarms and Apply stays responsive", () => {
  it("resolves active runtime workspaceId across rename, twice-rename, and rename-back, and Apply rewrites only workspace without duplicating files, recreating sessions, or sending tasks", async () => {
    const f = await createServerFixture();
    cleanups.push(f.cleanup);

    const ws = f.addWorkspace({ id: "wks-1", title: "Alpha" });
    const team = makeTeam("alpha-swarm", "Alpha");
    const applied1 = await applyResearch({ workspaceId: "wks-1", team, bindings: {} }, f.ctx);
    const createdBeforeRename = f.creates.length;
    expect(createdBeforeRename).toBe(team.members.length);
    expect(f.sends).toHaveLength(0);

    // Inject comments and specific field order/values into the saved YAML so comment preservation on rename Apply is verified.
    const yamlRel = ".agents/swarms/alpha.yaml";
    expect(applied1.file).toBe(join(f.root, yamlRel));
    const originalYaml = await readFile(join(f.root, yamlRel), "utf8");
    const commentedYaml = `# Swarm header comment\n${originalYaml.replace("goal: Alpha goal", "goal: Alpha goal # inline goal comment")}\n`;
    await writeFile(join(f.root, yamlRel), commentedYaml);

    const beforeRead = await readResearch({ workspaceId: "wks-1" }, f.ctx);
    const initialMemberAgents = beforeRead.members.map(m => ({ id: m.id, agentId: m.agentId }));
    expect(initialMemberAgents.every(m => !!m.agentId)).toBe(true);

    // 1. Rename once ("Alpha" -> "Alpha One"): still resolves via runtime workspaceId, fingerprint unchanged (pending stays false).
    ws.title = "Alpha One";
    const readOnce = await readResearch({ workspaceId: "wks-1" }, f.ctx);
    expect(readOnce.team?.id).toBe("alpha-swarm");
    expect(readOnce.workspace).toBe("Alpha One");
    expect(readOnce.file).toBe(yamlRel);
    expect(readOnce.members.map(m => ({ id: m.id, agentId: m.agentId, pending: m.pending }))).toEqual(
      initialMemberAgents.map(m => ({ ...m, pending: false })),
    );

    // 2. Rename twice ("Alpha One" -> "Alpha Two"): still resolves cleanly.
    ws.title = "Alpha Two";
    const readTwice = await readResearch({ workspaceId: "wks-1" }, f.ctx);
    expect(readTwice.team?.id).toBe("alpha-swarm");
    expect(readTwice.workspace).toBe("Alpha Two");

    // 3. Rename back ("Alpha Two" -> "Alpha"): still resolves seamlessly.
    ws.title = "Alpha";
    const readBack = await readResearch({ workspaceId: "wks-1" }, f.ctx);
    expect(readBack.team?.id).toBe("alpha-swarm");
    expect(readBack.workspace).toBe("Alpha");

    // 4. Rename again ("Alpha" -> "Alpha Live") and Apply:
    // rewrites only workspace in YAML (preserving comments & format), reuses sessions, creates no duplicate YAML, sends no tasks.
    ws.title = "Alpha Live";
    const updatedSpec = { ...team, workspace: "Alpha Live" };
    const applied2 = await applyResearch({ workspaceId: "wks-1", team: updatedSpec, bindings: {} }, f.ctx);
    expect(applied2.file).toBe(join(f.root, yamlRel));
    expect(f.creates.length).toBe(createdBeforeRename);
    expect(f.sends).toHaveLength(0);

    const yamlFiles = (await readdir(join(f.root, ".agents", "swarms"))).sort();
    expect(yamlFiles).toEqual(["alpha.yaml"]);

    const afterYaml = await readFile(join(f.root, yamlRel), "utf8");
    expect(afterYaml).toContain("# Swarm header comment");
    expect(afterYaml).toContain("# inline goal comment");
    expect(afterYaml).toBe(commentedYaml.replace("workspace: Alpha", "workspace: Alpha Live"));

    const afterRead = await readResearch({ workspaceId: "wks-1" }, f.ctx);
    expect(afterRead.team?.workspace).toBe("Alpha Live");
    expect(afterRead.members.map(m => ({ id: m.id, agentId: m.agentId, pending: m.pending }))).toEqual(
      initialMemberAgents.map(m => ({ ...m, pending: false })),
    );

    // JSON-formatted team file also preserves JSON format and path on rename Apply.
    const jsonWs = f.addWorkspace({ id: "wks-json", title: "JsonStart" });
    const jsonTeam = makeTeam("json-swarm", "JsonStart");
    const jsonRel = ".agents/swarms/json-custom.json";
    await writeFile(join(f.root, jsonRel), serializeTeamConfig(jsonRel, jsonTeam));
    await applyResearch({ workspaceId: "wks-json", team: jsonTeam, bindings: {} }, f.ctx);
    jsonWs.title = "JsonRenamed";
    const jsonApplied = await applyResearch({ workspaceId: "wks-json", team: { ...jsonTeam, workspace: "JsonRenamed" }, bindings: {} }, f.ctx);
    expect(jsonApplied.file).toBe(join(f.root, jsonRel));
    expect(JSON.parse(await readFile(join(f.root, jsonRel), "utf8")).workspace).toBe("JsonRenamed");
    expect(existsSync(join(f.root, ".agents/swarms/jsonrenamed.yaml"))).toBe(false);

    // YAML scalar escaping & byte preservation (#216): ':', '#', single/double quotes, non-ASCII, trailing blank lines, and flow-style mappings.
    const specialTitle = `测试: Alpha's #1 "Team"`;
    ws.title = specialTitle;
    const beforeSpecial = await readFile(join(f.root, yamlRel), "utf8");
    const withBlankLines = `${beforeSpecial}\n\n`;
    await writeFile(join(f.root, yamlRel), withBlankLines);
    await applyResearch({ workspaceId: "wks-1", team: { ...team, workspace: specialTitle }, bindings: {} }, f.ctx);
    const afterSpecial = await readFile(join(f.root, yamlRel), "utf8");
    expect((parseTeamConfig(yamlRel, afterSpecial) as { workspace: string }).workspace).toBe(specialTitle);
    const bodySuffix = (text: string) => text.slice(text.indexOf("\ncommonPromptFiles:"));
    expect(bodySuffix(afterSpecial)).toBe(bodySuffix(withBlankLines));
    expect(afterSpecial).toContain("# Swarm header comment");
    expect(afterSpecial).toContain("# inline goal comment");

    const flowWs = f.addWorkspace({ id: "wks-flow", title: "FlowStart" });
    const flowTeam = makeTeam("flow-swarm", "FlowStart");
    const flowRel = ".agents/swarms/flow-swarm.yaml";
    await writeFile(
      join(f.root, flowRel),
      `# flow header\n${JSON.stringify(flowTeam)}\n\n`,
    );
    await applyResearch({ workspaceId: "wks-flow", team: flowTeam, bindings: {} }, f.ctx);
    flowWs.title = `Flow: #2 "测试"`;
    await applyResearch({ workspaceId: "wks-flow", team: { ...flowTeam, workspace: flowWs.title }, bindings: {} }, f.ctx);
    const afterFlow = await readFile(join(f.root, flowRel), "utf8");
    expect((parseTeamConfig(flowRel, afterFlow) as { workspace: string }).workspace).toBe(flowWs.title);
    expect(afterFlow).toContain("# flow header");
  });

  it("supports title fallback without an active binding, never steals a team bound to another active Workspace, and handles A<->B title swaps", async () => {
    const f = await createServerFixture();
    cleanups.push(f.cleanup);

    // Unbound team in YAML matches by title fallback, and stale runtime pointing to an inactive Workspace also falls back cleanly.
    f.addWorkspace({ id: "wks-loose", title: "LooseTitle" });
    f.addWorkspace({ id: "wks-stale", title: "StaleTitle" });
    f.addWorkspace({ id: "wks-dead", title: "Dead", archivingAt: "2026-12-07T00:00:00.000Z" });
    await mkdir(join(f.root, ".agents", "swarms"), { recursive: true });
    await writeFile(join(f.root, ".agents", "swarms", "loose.yaml"), serializeTeamConfig("loose.yaml", makeTeam("loose-swarm", "LooseTitle")));
    await writeFile(join(f.root, ".agents", "swarms", "stale.yaml"), serializeTeamConfig("stale.yaml", makeTeam("stale-swarm", "StaleTitle")));
    await mkdir(join(f.root, ".agents", ".runtime", "paseo-agent-swarm"), { recursive: true });
    await writeFile(
      join(f.root, runtimeFile("stale-swarm")),
      JSON.stringify({ workspaceId: "wks-dead", bindings: {}, members: [] }, null, 2) + "\n",
    );

    expect((await readResearch({ workspaceId: "wks-loose" }, f.ctx)).team?.id).toBe("loose-swarm");
    expect((await readResearch({ workspaceId: "wks-stale" }, f.ctx)).team?.id).toBe("stale-swarm");

    // Bound swap: Workspace A ("TitleA", team-a) and Workspace B ("TitleB", team-b) exchange titles!
    const wsA = f.addWorkspace({ id: "wks-a", title: "TitleA" });
    const wsB = f.addWorkspace({ id: "wks-b", title: "TitleB" });
    const teamA = makeTeam("team-a", "TitleA");
    const teamB = makeTeam("team-b", "TitleB");
    await applyResearch({ workspaceId: "wks-a", team: teamA, bindings: {} }, f.ctx);
    await applyResearch({ workspaceId: "wks-b", team: teamB, bindings: {} }, f.ctx);
    const createsAfterSetup = f.creates.length;

    wsA.title = "TitleB";
    wsB.title = "TitleA";

    const readA = await readResearch({ workspaceId: "wks-a" }, f.ctx);
    const readB = await readResearch({ workspaceId: "wks-b" }, f.ctx);
    expect(readA.team?.id).toBe("team-a");
    expect(readB.team?.id).toBe("team-b");

    // Unbound Workspace C taking an active bound Workspace's old title does NOT claim its team.
    wsA.title = "TitleUniqueA";
    const wsC = f.addWorkspace({ id: "wks-c", title: "TitleA" }); // matches team-a's unrewritten YAML title, while wks-a is still active!
    expect((await readResearch({ workspaceId: "wks-c" }, f.ctx)).team).toBeNull();
    expect((await readResearch({ workspaceId: "wks-a" }, f.ctx)).team?.id).toBe("team-a");

    // Swap back to A<->B ("TitleB" / "TitleA") and verify projectTeamsList keeps bindings distinct.
    wsC.archivingAt = "2026-12-07T00:00:00.000Z";
    wsA.title = "TitleB";
    wsB.title = "TitleA";
    const listed = await projectTeamsList({}, f.ctx);
    const demo = listed.find(p => p.id === f.projects[0]!.id)!;
    const rowA = demo.teams.find(t => t.file.endsWith("titlea.yaml"));
    const rowB = demo.teams.find(t => t.file.endsWith("titleb.yaml"));
    expect(rowA?.workspaceId).toBe("wks-a");
    expect(rowB?.workspaceId).toBe("wks-b");

    // Half-applied swap: Apply wks-a FIRST (temporarily both titlea.yaml and titleb.yaml have workspace: "TitleB" while runtime bindings remain distinct).
    await applyResearch({ workspaceId: "wks-a", team: { ...teamA, workspace: "TitleB" }, bindings: {} }, f.ctx);
    const midReadA = await readResearch({ workspaceId: "wks-a" }, f.ctx);
    const midReadB = await readResearch({ workspaceId: "wks-b" }, f.ctx);
    expect(midReadA.team?.id).toBe("team-a");
    expect(midReadB.team?.id).toBe("team-b");
    expect(midReadA.titleConflicts).toHaveLength(1);
    expect(midReadB.titleConflicts).toHaveLength(1);
    expect([midReadA.titleConflicts![0]!.first, midReadA.titleConflicts![0]!.second].sort()).toEqual([
      "TitleA",
      "TitleB",
    ]);
    const midListed = await projectTeamsList({}, f.ctx);
    expect(midListed.find(p => p.id === f.projects[0]!.id)!.titleConflicts).toHaveLength(1);
    const midPreview = await previewTeamDelete({ projectId: f.projects[0]!.id, file: ".agents/swarms/titlea.yaml" }, f.ctx);
    expect(midPreview.workspaces.map(w => w.id)).toEqual(["wks-a"]);

    // Completing the second side of the swap via Apply clears titleConflicts, updates team-b without clobbering team-a or recreating sessions.
    await applyResearch({ workspaceId: "wks-b", team: { ...teamB, workspace: "TitleA" }, bindings: {} }, f.ctx);
    expect(f.creates.length).toBe(createsAfterSetup);
    expect(f.sends).toHaveLength(0);
    const finalReadA = await readResearch({ workspaceId: "wks-a" }, f.ctx);
    const finalReadB = await readResearch({ workspaceId: "wks-b" }, f.ctx);
    expect(finalReadA.team?.id).toBe("team-a");
    expect(finalReadB.team?.id).toBe("team-b");
    expect(finalReadA.titleConflicts ?? []).toEqual([]);
    expect(finalReadB.titleConflicts ?? []).toEqual([]);
  });

  it("resolves listing, create-draft existence checks, spawn/proposals, and reopen environment consistently after rename before Apply", async () => {
    const f = await createServerFixture();
    cleanups.push(f.cleanup);

    const ws1 = f.addWorkspace({ id: "wks-1", title: "Alpha" });
    const ws2 = f.addWorkspace({ id: "wks-2", title: "Beta" });
    const team1 = makeTeam("alpha-swarm", "Alpha");
    await applyResearch({ workspaceId: "wks-1", team: team1, bindings: {} }, f.ctx);

    // Rename wks-1 -> "Alpha Renamed", and rename wks-2 -> "Alpha" (matching YAML's stale title).
    ws1.title = "Alpha Renamed";
    ws2.title = "Alpha";

    // 1. Listing (team.projects) maps alpha.yaml to wks-1, NOT wks-2 or null.
    const projects = await projectTeamsList({}, f.ctx);
    const alphaRow = projects[0]!.teams.find(t => t.file === ".agents/swarms/alpha.yaml");
    expect(alphaRow?.workspaceId).toBe("wks-1");

    // 2. Create-draft "definition exists" suppresses wks-1 drafts while preserving wks-2's draft despite old-title match.
    const unfinishedDraft = createTeamEditorDraft({
      version: 2, id: "new-beta", workspace: "Alpha", goal: "Draft goal",
      commonPromptFiles: [], roles: [], members: [], orchestratorMemberId: "",
    }, {}, false);
    expect(await writeCreateDraft({
      workspaceId: "wks-1",
      state: { draft: { ...unfinishedDraft, workspace: "Alpha Renamed", id: "dup-on-1" }, step: "team", pendingDrafter: null },
    }, f.ctx)).toEqual({ saved: false });
    expect(await readCreateDraft({ workspaceId: "wks-1" }, f.ctx)).toEqual({ state: null });

    expect(await writeCreateDraft({
      workspaceId: "wks-2",
      state: { draft: unfinishedDraft, step: "team", pendingDrafter: null },
    }, f.ctx)).toEqual({ saved: true });
    const listedDrafts = await listCreateDrafts({}, f.ctx);
    expect(listedDrafts.drafts.map(d => d.target)).toEqual([{ workspaceId: "wks-2" }]);

    // 3. Spawn & proposals resolve wks-1's swarm after rename, and isolate wks-2.
    expect(await readSwarmProposals({ workspaceId: "wks-1" }, f.ctx)).toEqual({ proposals: [] });
    const policy = { autoApprove: false, maxGeneratedMembers: 4, maxDepth: 2, allowedProviders: [] };
    const updatedPolicy = await setSpawnPolicy({ workspaceId: "wks-1", policy }, f.ctx);
    expect(updatedPolicy.maxGeneratedMembers).toBe(4);
    await expect(setSpawnPolicy({ workspaceId: "wks-2", policy }, f.ctx)).rejects.toThrow();

    // 4. Reopen environment succeeds for bound renamed wks-1 (even while YAML still says "Alpha"), and refuses impersonating wks-2.
    const agent1 = f.agents.find(a => a.workspaceId === "wks-1" && a.labels[MEMBER_LABEL] === "coder-a")!;
    const req1: PluginSessionOpenRequest = {
      agentId: agent1.id, workspaceId: "wks-1", cwd: f.root, provider: "test",
      purpose: "interactive", reason: "resume", title: "coder-a", background: false,
      labels: { ...agent1.labels }, metadata: {}, tools: [], mcpServers: {}, env: { KEEP: "1" },
    };
    const opened1 = await teamSessionEnvironment({ request: req1 }, f.ctx);
    expect(opened1?.env).toMatchObject({
      KEEP: "1",
      [TEAM_STATE_ENV]: expect.stringContaining(team1.id),
      [TEAM_PROMPTS_ENV]: expect.stringContaining(team1.id),
    });
    expect(opened1?.tools.some(tool => tool.name === "team_send_message")).toBe(true);

    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const impersonator = f.addAgent({
        id: "agent-impersonator",
        workspaceId: "wks-2",
        labels: { [TEAM_LABEL]: team1.id, [MEMBER_LABEL]: "coder-a" },
      });
      const req2: PluginSessionOpenRequest = {
        agentId: impersonator.id, workspaceId: "wks-2", cwd: f.root, provider: "test",
        purpose: "interactive", reason: "resume", title: "coder-a", background: false,
        labels: { ...impersonator.labels }, metadata: {}, tools: [], mcpServers: {}, env: { KEEP: "1" },
      };
      const opened2 = await teamSessionEnvironment({ request: req2 }, f.ctx);
      expect(opened2).toBeUndefined();
    } finally {
      warnSpy.mockRestore();
    }

    // 5. Renamed bound team's stale YAML title ("Alpha") cannot let Load overwrite alpha.yaml or block another Workspace's new prompt-text swarm.
    const wks2ConfigRel = "external-wks2.yaml";
    const wks2Team = makeTeam("wks2-swarm", "Alpha");
    await writeFile(join(f.root, wks2ConfigRel), serializeTeamConfig(wks2ConfigRel, wks2Team));
    // Unresolved saved-title collision on unbound wks-2 rejects before writing, leaving alpha.yaml intact.
    await expect(loadResearch({ workspaceId: "wks-2", path: wks2ConfigRel }, f.ctx)).rejects.toThrow(/Another swarm definition still uses this Workspace title/i);
    expect((await readFile(join(f.root, ".agents/swarms/alpha.yaml"), "utf8"))).toContain("id: alpha-swarm");
    // Unrelated title ("Beta") loading an external config that still carried "Alpha" allocates a separate file without overwriting alpha.yaml.
    const wsBetaLoad = f.addWorkspace({ id: "wks-load-beta", title: "Beta" });
    const loaded = await loadResearch({ workspaceId: wsBetaLoad.id, path: wks2ConfigRel }, f.ctx);
    expect(loaded.file).not.toBe(join(f.root, ".agents/swarms/alpha.yaml"));
    expect((await readFile(join(f.root, ".agents/swarms/alpha.yaml"), "utf8"))).toContain("id: alpha-swarm");

    const ws3 = f.addWorkspace({ id: "wks-3-alpha", title: "Alpha" });
    const promptTeam = ResearchTeamSchema.parse({
      version: 2,
      id: "fresh-alpha-3",
      workspace: ws3.title,
      goal: "Prompt writes alongside renamed bound Alpha",
      commonPromptFiles: [],
      orchestratorMemberId: "lead",
      roles: [{ id: "lead-role", name: "Lead", promptFiles: ["prompts/fresh-lead.md"] }],
      members: [{ id: "lead", roleId: "lead-role", launchSnapshot: { provider: "test", model: "m" } }],
    });
    const promptApplied = await applyResearch({
      workspaceId: ws3.id,
      team: promptTeam,
      bindings: {},
      promptWrites: [{ path: "prompts/fresh-lead.md", text: "Fresh instructions." }],
    }, f.ctx);
    expect(promptApplied.file).not.toBe(join(f.root, ".agents/swarms/alpha.yaml"));
    expect(await readFile(join(f.root, "prompts/fresh-lead.md"), "utf8")).toBe("Fresh instructions.");

    // 6. Destroy preview/delete never selects or archives foreign wks-2 even though wks-2 matches alpha.yaml's stale title ("Alpha").
    const delPreview = await previewTeamDelete({ projectId: f.projects[0]!.id, file: ".agents/swarms/alpha.yaml" }, f.ctx);
    expect(delPreview.workspaces.map(w => w.id)).toEqual(["wks-1"]);
    const deleted = await deleteTeam({
      projectId: f.projects[0]!.id,
      file: ".agents/swarms/alpha.yaml",
      keepRecords: true,
      archiveWorkspace: true,
    }, f.ctx);
    expect(deleted.workspaceResults?.map(w => w.id)).toEqual(["wks-1"]);
    expect(ws2.archivingAt).toBeNull();
  });

  it("never hangs on Apply failures after rename and returns actionable errors", async () => {
    const f = await createServerFixture();
    cleanups.push(f.cleanup);

    const ws = f.addWorkspace({ id: "wks-1", title: "Alpha" });
    const team = makeTeam("alpha-swarm", "Alpha");
    await applyResearch({ workspaceId: "wks-1", team, bindings: {} }, f.ctx);

    ws.title = "Alpha Broken";

    // Archived/inactive target workspace rejects promptly with actionable error.
    ws.archivingAt = "2026-12-07T00:00:00.000Z";
    await expect(applyResearch({ workspaceId: "wks-1", team: { ...team, workspace: "Alpha Broken" }, bindings: {} }, f.ctx))
      .rejects.toThrow(/Workspace is not active/i);
    ws.archivingAt = null;

    // Duplicate Swarm ID belonging to another active Workspace rejects cleanly.
    const wsOther = f.addWorkspace({ id: "wks-other", title: "Other" });
    await applyResearch({ workspaceId: "wks-other", team: makeTeam("other-swarm", "Other"), bindings: {} }, f.ctx);
    await expect(applyResearch({ workspaceId: "wks-1", team: { ...team, id: "other-swarm", workspace: "Alpha Broken" }, bindings: {} }, f.ctx))
      .rejects.toThrow(/already belongs to another Workspace|Cannot rename Swarm ID/i);

    // Provider snapshot failure rejects promptly instead of hanging.
    const baseSnapshot = f.ctx.paseo.providers.snapshot.bind(f.ctx.paseo.providers);
    f.ctx.paseo.providers.snapshot = async () => { throw new Error("catalog offline"); };
    await expect(applyResearch({ workspaceId: "wks-1", team: { ...team, workspace: "Alpha Broken" }, bindings: {} }, f.ctx))
      .rejects.toThrow(/catalog offline/i);
    f.ctx.paseo.providers.snapshot = baseSnapshot;

    // Corrupted YAML on disk surfaces parse error promptly.
    await writeFile(join(f.root, ".agents/swarms/alpha.yaml"), ":\n  - [bad yaml\n");
    await expect(applyResearch({ workspaceId: "wks-1", team: { ...team, workspace: "Alpha Broken" }, bindings: {} }, f.ctx))
      .rejects.toThrow();
    expect(wsOther.title).toBe("Other");

    // Duplicate bound definitions claiming the same active Workspace isolate per-Workspace (#245(b)):
    // other teams still list/resolve/Apply, conflict names both files, and only Apply/reconnect of the conflicting Workspace fails.
    await writeFile(join(f.root, ".agents/swarms/alpha.yaml"), serializeTeamConfig("alpha.yaml", team));
    const dupTeam = makeTeam("dup-bound-swarm", "DupOldTitle");
    await writeFile(join(f.root, ".agents/swarms/dup.yaml"), serializeTeamConfig("dup.yaml", dupTeam));
    await writeFile(
      join(f.root, runtimeFile("dup-bound-swarm")),
      JSON.stringify({ workspaceId: "wks-1", bindings: {}, members: [] }, null, 2) + "\n",
    );

    const dupProjects = await projectTeamsList({}, f.ctx);
    const demoProj = dupProjects.find(p => p.id === f.projects[0]!.id)!;
    expect(demoProj.teams.find(t => t.file.endsWith("other.yaml"))?.workspaceId).toBe("wks-other");
    expect(demoProj.errors.some(e => e.includes(".agents/swarms/alpha.yaml") && e.includes(".agents/swarms/dup.yaml"))).toBe(true);

    expect((await readResearch({ workspaceId: "wks-other" }, f.ctx)).team?.id).toBe("other-swarm");
    await expect(applyResearch({ workspaceId: "wks-other", team: makeTeam("other-swarm", "Other"), bindings: {} }, f.ctx)).resolves.toMatchObject({ workspaceId: "wks-other" });

    const conflictRead = await readResearch({ workspaceId: "wks-1" }, f.ctx);
    expect(conflictRead.errors.some(e => e.includes(".agents/swarms/alpha.yaml") && e.includes(".agents/swarms/dup.yaml"))).toBe(true);

    const conflictApplyMsg = await applyResearch({ workspaceId: "wks-1", team: { ...team, workspace: "Alpha Broken" }, bindings: {} }, f.ctx)
      .catch(err => err instanceof Error ? err.message : String(err));
    expect(conflictApplyMsg).toContain(".agents/swarms/alpha.yaml");
    expect(conflictApplyMsg).toContain(".agents/swarms/dup.yaml");

    const conflictReconnect = await reconnectTeam({ projectId: f.projects[0]!.id, file: ".agents/swarms/alpha.yaml", workspaceId: "wks-1" }, f.ctx);
    expect(conflictReconnect.ok).toBe(false);
    if (!conflictReconnect.ok) {
      expect(conflictReconnect.errors.some(e => e.includes(".agents/swarms/alpha.yaml") && e.includes(".agents/swarms/dup.yaml"))).toBe(true);
    }
  });

  it("isolates copied Project foreign active bindings with title fallback and bindingWarnings without throwing (#245(a))", async () => {
    const f = await createServerFixture();
    cleanups.push(f.cleanup);

    f.addWorkspace({ id: "wks-src", projectId: f.projects[0]!.id, title: "SrcTitle" });
    const root2 = await f.addProject("prj_2");
    cleanups.push(() => rm(root2, { recursive: true, force: true }));
    f.addWorkspace({ id: "wks-copy", projectId: "prj_2", title: "CopiedAlpha" });

    const copiedTeam = makeTeam("copied-swarm", "CopiedAlpha");
    await mkdir(join(root2, ".agents/swarms"), { recursive: true });
    await writeFile(join(root2, ".agents/swarms/copied.yaml"), serializeTeamConfig("copied.yaml", copiedTeam));
    await mkdir(join(root2, ".agents/.runtime/paseo-agent-swarm"), { recursive: true });
    const copiedRuntime = runtimeFile("copied-swarm");
    await writeFile(
      join(root2, copiedRuntime),
      JSON.stringify({ workspaceId: "wks-src", bindings: {}, members: [] }, null, 2) + "\n",
    );

    const readCopy = await readResearch({ workspaceId: "wks-copy" }, f.ctx);
    expect(readCopy.team?.id).toBe("copied-swarm");
    expect(readCopy.bindingWarnings).toEqual([copiedRuntime]);

    const projects = await projectTeamsList({}, f.ctx);
    const p2 = projects.find(p => p.id === "prj_2")!;
    expect(p2.teams.find(t => t.file === ".agents/swarms/copied.yaml")?.workspaceId).toBe("wks-copy");
    expect(p2.bindingWarnings).toEqual([copiedRuntime]);
  });

  it("surfaces bindingWarnings for unreadable runtime, updates runtime workspaceId on explicit Reconnect, and resolves reopen without workspaces.list", async () => {
    const f = await createServerFixture();
    cleanups.push(f.cleanup);

    const ws1 = f.addWorkspace({ id: "wks-1", title: "Alpha" });
    const ws2 = f.addWorkspace({ id: "wks-2", title: "Beta" });
    const team = makeTeam("alpha-swarm", "Alpha");
    await applyResearch({ workspaceId: "wks-1", team, bindings: { lead: "prof-lead" } }, f.ctx);

    // 1. Corrupt runtime JSON -> readResearch & projectTeamsList return bindingWarnings with runtime path without crashing.
    const badRuntimeRel = runtimeFile(team.id);
    const savedRuntime = JSON.parse(await readFile(join(f.root, badRuntimeRel), "utf8")) as {
      workspaceId: string; bindings: Record<string, string>; members: Array<{ id: string; agentId: string; fingerprint: string }>;
    };
    await writeFile(join(f.root, badRuntimeRel), "{corrupt runtime");
    const warnRead = await readResearch({ workspaceId: "wks-1" }, f.ctx);
    expect(warnRead.bindingWarnings).toEqual([badRuntimeRel]);
    const warnProjects = await projectTeamsList({}, f.ctx);
    expect(warnProjects[0]!.bindingWarnings).toEqual([badRuntimeRel]);

    // Repair runtime and verify explicit Reconnect updates runtime workspaceId while preserving bindings/members and moving ownership.
    await writeFile(join(f.root, badRuntimeRel), JSON.stringify(savedRuntime, null, 2) + "\n");
    ws1.title = "Alpha Renamed";
    const reconnected = await reconnectTeam({ projectId: f.projects[0]!.id, file: ".agents/swarms/alpha.yaml", workspaceId: "wks-2" }, f.ctx);
    expect(reconnected).toEqual({ ok: true, files: [".agents/swarms/alpha.yaml"] });
    const movedRuntime = JSON.parse(await readFile(join(f.root, badRuntimeRel), "utf8")) as typeof savedRuntime;
    expect(movedRuntime.workspaceId).toBe("wks-2");
    expect(movedRuntime.bindings).toEqual(savedRuntime.bindings);
    expect(movedRuntime.members).toEqual(savedRuntime.members);
    expect((await readResearch({ workspaceId: "wks-2" }, f.ctx)).team?.id).toBe("alpha-swarm");
    expect((await readResearch({ workspaceId: "wks-1" }, f.ctx)).team).toBeNull();

    // 2. Reopen without paseo.workspaces.list: uses targeted workspaces.ref(id).refresh(), isolates foreign active binding, and falls back when lookup fails/mismatches.
    const ws3 = f.addWorkspace({ id: "wks-3", title: "Alpha" });
    ws2.title = "Alpha"; // wrong/conflicting saved-title candidate vs ws2's current title ("Beta")
    ws2.title = "Beta";
    await applyResearch({ workspaceId: "wks-2", team: { ...team, workspace: "Beta" }, bindings: { lead: "prof-lead" } }, f.ctx);
    ws2.title = "Beta Renamed";

    const listSpy = vi.fn(() => { throw new Error("workspaces.list must not be called on session open"); });
    const refCalls: string[] = [];
    const baseWorkspaces = f.ctx.paseo.workspaces;
    const reopenCtx = {
      ...f.ctx,
      paseo: {
        ...f.ctx.paseo,
        workspaces: {
          list: listSpy,
          ref: (id: string) => {
            refCalls.push(id);
            return baseWorkspaces.ref(id);
          },
        },
      },
    } as unknown as typeof f.ctx;

    // 2a. Valid bound reopen on renamed wks-2 succeeds without workspaces.list.
    const agentOn2 = f.addAgent({
      id: "agent-reopen-2",
      workspaceId: "wks-2",
      labels: { [TEAM_LABEL]: team.id, [MEMBER_LABEL]: "coder-a" },
    });
    const opened2 = await teamSessionEnvironment({
      request: {
        agentId: agentOn2.id, workspaceId: "wks-2", cwd: f.root, provider: "test",
        purpose: "interactive", reason: "resume", title: "coder-a", background: false,
        labels: { ...agentOn2.labels }, metadata: {}, tools: [], mcpServers: {}, env: { KEEP: "1" },
      },
    }, reopenCtx);
    expect(opened2?.env).toMatchObject({ KEEP: "1", [TEAM_STATE_ENV]: expect.stringContaining(team.id) });
    expect(listSpy).not.toHaveBeenCalled();

    // 2b. Another Workspace (ws3 -> "Beta") trying to impersonate active bound wks-2 fails via targeted ref("wks-2").refresh().
    ws3.title = "Beta";
    await writeFile(join(f.root, ".agents/swarms/alpha.yaml"), serializeTeamConfig("alpha.yaml", { ...team, workspace: "Beta" }));
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const impersonate3 = f.addAgent({
        id: "agent-impersonate-3",
        workspaceId: "wks-3",
        labels: { [TEAM_LABEL]: team.id, [MEMBER_LABEL]: "coder-a" },
      });
      const denied3 = await teamSessionEnvironment({
        request: {
          agentId: impersonate3.id, workspaceId: "wks-3", cwd: f.root, provider: "test",
          purpose: "interactive", reason: "resume", title: "coder-a", background: false,
          labels: { ...impersonate3.labels }, metadata: {}, tools: [], mcpServers: {}, env: { KEEP: "1" },
        },
      }, reopenCtx);
      expect(denied3).toBeUndefined();
      expect(refCalls).toContain("wks-2");
      expect(listSpy).not.toHaveBeenCalled();
    } finally {
      warnSpy.mockRestore();
    }

    // 2c. Failed or ID-mismatched targeted lookup ignores stale foreign binding and falls back to title match on ws3.
    const mismatchCtx = {
      ...f.ctx,
      paseo: {
        ...f.ctx.paseo,
        workspaces: {
          list: listSpy,
          ref: (id: string) => ({
            ...baseWorkspaces.ref(id),
            refresh: async () => (id === "wks-2" ? { ...ws3, id: "wrong-id" } : baseWorkspaces.ref(id).refresh()),
          }),
        },
      },
    } as unknown as typeof f.ctx;
    const legit3 = f.addAgent({
      id: "agent-fallback-3",
      workspaceId: "wks-3",
      labels: { [TEAM_LABEL]: team.id, [MEMBER_LABEL]: "coder-a" },
    });
    const fallback3 = await teamSessionEnvironment({
      request: {
        agentId: legit3.id, workspaceId: "wks-3", cwd: f.root, provider: "test",
        purpose: "interactive", reason: "resume", title: "coder-a", background: false,
        labels: { ...legit3.labels }, metadata: {}, tools: [], mcpServers: {}, env: { KEEP: "1" },
      },
    }, mismatchCtx);
    expect(fallback3?.env).toMatchObject({ KEEP: "1", [TEAM_STATE_ENV]: expect.stringContaining(team.id) });
    expect(listSpy).not.toHaveBeenCalled();
  });
});
