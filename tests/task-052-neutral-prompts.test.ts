import type { PluginHookContext, PluginSessionOpenRequest } from "@getpaseo/plugin/server";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { applyResearch, compiled, readResearch, resetResearchMember } from "../server/research-team";
import { serializeTeamConfig } from "../server/team-config";
import { teamSessionEnvironment } from "../server/team-environment";
import { memberPrompt, ResearchTeamSchema, CONFIG_LABEL, MEMBER_LABEL, TEAM_LABEL, runtimeFile, type ResearchTeam } from "../shared/research-team";

/** Session labels never change, so a stale label stands for a stale runtime record too. */
async function staleRuntime(root: string, teamId: string, memberId: string) {
  const file = join(root, runtimeFile(teamId));
  const runtime = JSON.parse(await readFile(file, "utf8")) as { members: { id: string; fingerprint: string }[] };
  for (const member of runtime.members) if (member.id === memberId) member.fingerprint = "stale-fingerprint";
  await writeFile(file, JSON.stringify(runtime));
}
import { teamMessengerPrompt } from "../server/team-messenger";
import { swarmProposalPrompt } from "../server/swarm-proposals";
import { createServerFixture, type ServerFixture } from "./fixtures/team-server";

// TASK-052: the plugin's own injected text must be domain-neutral. Team IDs,
// Role names, prompt-file contents and Workspace titles are user data and are
// deliberately neutral here so a match can only come from plugin wording.
const forbidden = [/research/i, /RESEARCH_STATE/, /Mathematician/];

function assertNeutral(label: string, text: string) {
  for (const pattern of forbidden) expect(text, `${label} must not match ${pattern}`).not.toMatch(pattern);
}

/** A team whose user-supplied strings contain no research wording. */
function neutralTeam(): ResearchTeam {
  return ResearchTeamSchema.parse({
    version: 2,
    id: "sde",
    workspace: "sde",
    commonPromptFiles: ["prompts/common.md"],
    orchestratorMemberId: "lead",
    roles: [
      { id: "anchor", name: "Anchor", promptFiles: ["prompts/anchor.md"] },
      {
        id: "builder",
        name: "Builder",
        promptFiles: ["prompts/programmer.md"],
        grants: [{ capability: "swarm.propose" }, { capability: "swarm.spawn" }, { capability: "team.message", scope: "*" }],
      },
    ],
    members: [
      { id: "lead", roleId: "anchor", launchSnapshot: { provider: "test", model: "m" } },
      { id: "builder", roleId: "builder", launchSnapshot: { provider: "test", model: "m" } },
    ],
  });
}

const tempRoots: string[] = [];
const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  await Promise.all(cleanups.splice(0).map(fn => fn()));
  await Promise.all(tempRoots.splice(0).map(root => rm(root, { recursive: true, force: true })));
});

const DAEMON_SENTINEL = "DAEMON-GLOBAL-APPEND-SENTINEL";

async function hookFixture(appendSystemPrompt: string[] = [], memberId = "builder") {
  const root = await realpath(await mkdtemp(join(tmpdir(), "paseo-task-052-")));
  tempRoots.push(root);
  const team = neutralTeam();
  await mkdir(join(root, ".agents"), { recursive: true });
  await mkdir(join(root, "prompts"), { recursive: true });
  for (const name of ["common", "anchor", "programmer"]) {
    await writeFile(join(root, `prompts/${name}.md`), `${name} standing instructions`);
  }
  await writeFile(join(root, ".agents/team.yaml"), serializeTeamConfig("team.yaml", team));
  const workspace = { id: "w", projectId: "p", projectRootPath: root, workspaceDirectory: root, projectDisplayName: "P", name: team.workspace, title: team.workspace, workspaceKind: "directory", archivingAt: null };
  const agent = { id: "a", workspaceId: "w", archivedAt: null, labels: { [TEAM_LABEL]: team.id, [MEMBER_LABEL]: memberId } };
  const refresh = vi.fn(async () => ({ agent }));
  // The plugin must never read or re-inject the daemon-wide text.
  const configGet = vi.fn(async () => ({ config: { daemon: { appendSystemPrompt: DAEMON_SENTINEL } } }));
  const context = {
    paseo: { agents: { ref: () => ({ refresh }) }, workspaces: { ref: () => ({ refresh: async () => workspace }) }, config: { get: configGet } },
    signal: new AbortController().signal,
  } as unknown as PluginHookContext;
  const request: PluginSessionOpenRequest = {
    agentId: "a",
    workspaceId: "w",
    cwd: root,
    provider: "test",
    purpose: "interactive",
    reason: "resume",
    title: memberId,
    background: false,
    labels: { [TEAM_LABEL]: team.id, [MEMBER_LABEL]: memberId },
    metadata: {},
    tools: [],
    mcpServers: {},
    env: {},
    ...(appendSystemPrompt.length ? { appendSystemPrompt } : {}),
  };
  return { root, team, agent, configGet, context, request };
}

describe("TASK-052 domain-neutral plugin prompt text", () => {
  it("memberPrompt injects no research wording", () => {
    const team = neutralTeam();
    for (const member of team.members) {
      const role = team.roles.find(entry => entry.id === member.roleId)!;
      const text = memberPrompt(team, member, ".agents/team.yaml", "", "", ".agents/.runtime/paseo-agent-swarm/sde.json");
      expect(text).not.toBe("");
      assertNeutral(`memberPrompt(${member.id}, role ${role.id})`, text);
    }
  });

  it("teamMessengerPrompt injects no research wording in either fallback mode", () => {
    const team = neutralTeam();
    for (const member of team.members) {
      assertNeutral(`teamMessengerPrompt(${member.id}, native)`, teamMessengerPrompt(team, member.id, true));
      assertNeutral(`teamMessengerPrompt(${member.id}, tool-only)`, teamMessengerPrompt(team, member.id, false));
    }
  });

  it("swarmProposalPrompt injects no research wording", () => {
    assertNeutral("swarmProposalPrompt", swarmProposalPrompt);
  });

  it("the session-open hook appends only domain-neutral messenger, guide and spawn lines", async () => {
    const f = await hookFixture(["Earlier plugin contribution"]);
    const result = await teamSessionEnvironment({ request: f.request }, f.context);
    const appended = result?.appendSystemPrompt?.join("\n\n") ?? "";
    expect(appended).toContain("Earlier plugin contribution");
    expect(appended).toContain("## Structured swarm messaging");
    expect(appended).toContain("swarm_propose_model_guide");
    expect(appended).toContain("swarm_spawn_member");
    assertNeutral("session-open appendSystemPrompt", appended);
  });

  it("compiled member system prompts contain no research wording", async () => {
    const f = await createServerFixture();
    cleanups.push(f.cleanup);
    f.addWorkspace({ id: "sde-wks", title: "sde" });
    const team = neutralTeam();
    await applyResearch({ workspaceId: "sde-wks", team, bindings: {} }, f.ctx);
    expect(f.creates).toHaveLength(2);
    for (const create of f.creates) {
      const prompt = String(create.config.systemPrompt);
      expect(prompt).toContain("## Paseo swarm coordination");
      assertNeutral(`compiled systemPrompt for ${create.labels[MEMBER_LABEL]}`, prompt);
    }
  });
});

describe("TASK-052 prompt preservation contract", () => {
  it("keeps earlier plugin contributions first and in their original form, then the plugin lines in order", async () => {
    const f = await hookFixture(["Earlier plugin contribution", "Second earlier contribution"]);
    const result = await teamSessionEnvironment({ request: f.request }, f.context);
    const appended = result?.appendSystemPrompt ?? [];
    expect(appended.slice(0, 2)).toEqual(["Earlier plugin contribution", "Second earlier contribution"]);
    const rest = appended.join("\n\n");
    expect(rest.indexOf("## Structured swarm messaging")).toBeGreaterThan(-1);
    expect(rest.indexOf("swarm_propose_model_guide")).toBeGreaterThan(rest.indexOf("## Structured swarm messaging"));
    expect(rest.indexOf("swarm_spawn_member")).toBeGreaterThan(rest.indexOf("swarm_propose_model_guide"));
  });

  it("keeps the orchestrator order (messenger, then model-guide) without swarmProposalPrompt and never reads the daemon-wide text", async () => {
    const f = await hookFixture(["Earlier plugin contribution"], "lead");
    const result = await teamSessionEnvironment({ request: f.request }, f.context);
    const appended = result?.appendSystemPrompt ?? [];
    expect(appended[0]).toBe("Earlier plugin contribution");
    const joined = appended.join("\n\n");
    expect(joined).not.toContain(swarmProposalPrompt);
    expect(joined).toContain("## Structured swarm messaging");
    expect(joined).toContain("Use swarm_propose_model_guide to propose sourced Project model guide additions");
    expect(joined.indexOf("## Structured swarm messaging")).toBeLessThan(joined.indexOf("Use swarm_propose_model_guide"));
    // The standalone spawn line belongs to members with the swarm.spawn grant.
    expect(joined).not.toContain("swarm_spawn_member");
    expect(joined).not.toContain(DAEMON_SENTINEL);
    expect(f.configGet).not.toHaveBeenCalled();
  });

  it("re-appends the prompt Apply updated in place, only for the bound session", async () => {
    const f = await hookFixture(["Earlier plugin contribution"]);
    const file = join(f.root, runtimeFile(f.team.id));
    await mkdir(join(file, ".."), { recursive: true });
    await writeFile(file, JSON.stringify({ workspaceId: "w", bindings: {}, members: [{ id: "builder", agentId: "a", fingerprint: "x", appliedPrompt: "UPDATED BUILDER PROMPT" }] }));
    const appended = (await teamSessionEnvironment({ request: f.request }, f.context))?.appendSystemPrompt ?? [];
    expect(appended[0]).toBe("Earlier plugin contribution");
    expect(appended[1]).toContain("## Updated swarm instructions");
    expect(appended[1]).toContain("UPDATED BUILDER PROMPT");
    await writeFile(file, JSON.stringify({ workspaceId: "w", bindings: {}, members: [{ id: "builder", agentId: "other", fingerprint: "x", appliedPrompt: "UPDATED BUILDER PROMPT" }] }));
    const unbound = (await teamSessionEnvironment({ request: f.request }, f.context))?.appendSystemPrompt?.join("\n") ?? "";
    expect(unbound).not.toContain("UPDATED BUILDER PROMPT");
  });

  it("does not alter a non-team session's request", async () => {
    const f = await hookFixture(["Earlier plugin contribution"]);
    delete (f.request.labels as Record<string, string>)[TEAM_LABEL];
    delete (f.agent.labels as Record<string, string>)[TEAM_LABEL];
    const result = await teamSessionEnvironment({ request: f.request }, f.context);
    expect(result).toBeUndefined();
    expect(f.request.appendSystemPrompt).toEqual(["Earlier plugin contribution"]);
  });
});

describe("TASK-052 fingerprint change and pending reset", () => {
  function byMember(f: ServerFixture, memberId: string) {
    const agent = f.agents.find(entry => entry.labels[MEMBER_LABEL] === memberId);
    if (!agent) throw new Error(`No agent for ${memberId}`);
    return agent;
  }

  it("marks a changed member pending, updates it in place on Apply without recreating or archiving it, and resets only on an explicit request", async () => {
    const f = await createServerFixture();
    cleanups.push(f.cleanup);
    f.addWorkspace({ id: "sde-wks", title: "sde" });
    const team = neutralTeam();
    await applyResearch({ workspaceId: "sde-wks", team, bindings: {} }, f.ctx);
    expect(f.creates).toHaveLength(2);
    expect((await readResearch({ workspaceId: "sde-wks" }, f.ctx)).members.map(member => member.pending)).toEqual([false, false]);

    // Simulate the fingerprint change a prompt-wording edit produces: the saved
    // session label no longer matches the newly compiled fingerprint.
    const builder = byMember(f, "builder");
    builder.labels[CONFIG_LABEL] = "stale-fingerprint";
    await staleRuntime(f.root, team.id, "builder");

    const pending = await readResearch({ workspaceId: "sde-wks" }, f.ctx);
    expect(pending.members.find(member => member.id === "builder")?.pending).toBe(true);
    const createsBefore = f.creates.length;

    // Apply updates the existing conversation instead of resetting it.
    await applyResearch({ workspaceId: "sde-wks", team, bindings: {} }, f.ctx);
    expect(f.creates).toHaveLength(createsBefore);
    expect(f.agents.find(entry => entry.id === builder.id)?.archivedAt).toBeNull();
    expect((await readResearch({ workspaceId: "sde-wks" }, f.ctx)).members.find(member => member.id === "builder")?.pending).toBe(false);
    const runtime = JSON.parse(await readFile(join(f.root, runtimeFile(team.id)), "utf8")) as { members: { id: string; appliedPrompt?: string }[] };
    expect(runtime.members.find(member => member.id === "builder")?.appliedPrompt).toContain("swarm state files");

    // An explicit reset creates exactly one replacement and leaves the other member alone.
    const other = byMember(f, "lead");
    const reset = await resetResearchMember({ workspaceId: "sde-wks", memberId: "builder" }, f.ctx);
    expect(f.creates).toHaveLength(createsBefore + 1);
    expect(f.agents.find(entry => entry.id === builder.id)?.archivedAt).not.toBeNull();
    expect(f.agents.find(entry => entry.id === other.id)?.archivedAt).toBeNull();
    expect(reset.agentId).not.toBe(builder.id);
  });

  it("recomputes the fingerprint from the saved system prompt, so a prompt change is pending and is not auto-applied", async () => {
    const f = await createServerFixture();
    cleanups.push(f.cleanup);
    f.addWorkspace({ id: "sde-wks", title: "sde" });
    const team = neutralTeam();
    await applyResearch({ workspaceId: "sde-wks", team, bindings: {} }, f.ctx);
    const file = (await readResearch({ workspaceId: "sde-wks" }, f.ctx)).file;
    expect(file).toBeTruthy();
    const all = await compiled(f.root, team, file!);
    expect(all.get("lead")!.systemPrompt).toContain("guide the work");
    expect(all.get("builder")!.systemPrompt).toContain("swarm state files");
    const compiledPrompt = all.get("builder")!;
    expect(byMember(f, "builder").labels[CONFIG_LABEL]).toBe(compiledPrompt.fingerprint);

    // Any saved-prompt change (the wording edit is one) produces a new fingerprint.
    await writeFile(join(f.root, "prompts/common.md"), "changed common instructions");
    expect((await readResearch({ workspaceId: "sde-wks" }, f.ctx)).members.map(member => member.pending)).toEqual([true, true]);
    const createsBefore = f.creates.length;
    await applyResearch({ workspaceId: "sde-wks", team, bindings: {} }, f.ctx);
    expect(f.creates).toHaveLength(createsBefore);
    expect(f.agents.filter(agent => agent.archivedAt === null)).toHaveLength(2);
  });
});

describe("TASK-052 documentation", () => {
  for (const file of ["README.md", "OVERVIEW.md"]) {
    it(`${file} Limitations states the daemon-wide append still reaches members and points to commonPromptFiles`, async () => {
      const text = await readFile(join(process.cwd(), file), "utf8");
      const start = text.indexOf("## Limitations");
      expect(start, `${file} must have a Limitations section`).toBeGreaterThan(-1);
      const limitations = text.slice(start);
      expect(limitations).toContain("daemon.appendSystemPrompt");
      expect(limitations).toMatch(/daemon-wide/i);
      expect(limitations).toMatch(/including Swarm members/i);
      expect(limitations).toMatch(/cannot suppress it/i);
      // Human decision (#698), final wording accepted by Anchor #712.
      const entry = limitations.split(/\r?\n/).find(line => line.includes("daemon.appendSystemPrompt"));
      expect(entry, `${file} Limitations must have a daemon.appendSystemPrompt bullet`).toBeTruthy();
      expect(entry).toContain("Put instructions shared by one Swarm in `commonPromptFiles` in the swarm definition.");
      expect(entry).toContain("Reserve `daemon.appendSystemPrompt` for instructions intended for every agent on the daemon.");
    });
  }
});
