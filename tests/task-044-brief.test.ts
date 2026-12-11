import { existsSync } from "node:fs";
import { mkdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createTeamEditorDraft, fillTeamEditorDraft, serializeTeamEditorDraft } from "../client/team-editor-draft";
import { en, ja, ko, zh } from "../shared/messages";
import { DRAFTER_LABEL, researchDraftContextRpc, researchDraftStartRpc, type SwarmDraft } from "../shared/swarm-draft";
import { createStewardTools } from "../server/steward";
import { STEWARD_SUBMIT_DRAFT_TOOL } from "../shared/steward";
import { applyResearch } from "../server/research-team";
import { startSwarmDraft, swarmDraftContext, swarmDraftStatus } from "../server/swarm-draft";
import { createServerFixture } from "./fixtures/team-server";

interface RecordedCreate {
  workspaceId: string;
  agentId: string;
  prompt?: string;
}

const SAMPLE_DRAFT: SwarmDraft = {
  roles: [{ id: "anchor", name: "Anchor", promptText: "Coordinate work." }],
  members: [{ id: "anchor-1", roleId: "anchor", launch: { provider: "test", model: "m" } }],
  orchestratorMemberId: "anchor-1",
  rationale: "README describes a TS CLI; brief focuses on verification.",
};

function makeHarness(fixture: Awaited<ReturnType<typeof createServerFixture>>) {
  const ctx = fixture.ctx;
  const createdWorkspaces: string[] = [];
  const createdAgents: RecordedCreate[] = [];
  const waitResults = new Map<string, { status: "finished"; lastMessage: string }>();

  const baseWorkspaces = ctx.paseo.workspaces;
  const baseAgents = ctx.paseo.agents;
  (ctx.paseo as unknown as Record<string, unknown>).workspaces = {
    ...baseWorkspaces,
    create: async (options: { title: string; metadata?: Record<string, unknown> }) => {
      const ws = fixture.addWorkspace({ id: `ws-temp-${fixture.workspaces.length + 1}`, title: options.title });
      (ws as unknown as { metadata?: Record<string, unknown> }).metadata = options.metadata ? { ...options.metadata } : undefined;
      createdWorkspaces.push(ws.id);
      return { id: ws.id };
    },
    ref: (workspaceId: string) => {
      const baseRef = baseWorkspaces.ref(workspaceId);
      return {
        ...baseRef,
        agents: {
          create: async (options: { config: { provider: string }; title?: string; prompt?: string; labels?: Record<string, string>; metadata?: Record<string, unknown> }) => {
            const created = await baseRef.agents.create(options as Parameters<typeof baseRef.agents.create>[0]);
            const agent = fixture.agents.find(entry => entry.id === created.id)!;
            if (options.metadata) (agent as unknown as { metadata?: Record<string, unknown> }).metadata = { ...options.metadata };
            createdAgents.push({ workspaceId, agentId: created.id, prompt: options.prompt });
            return created;
          },
        },
      };
    },
  };
  (ctx.paseo as unknown as Record<string, unknown>).agents = {
    ...baseAgents,
    ref: (agentId: string) => ({
      ...baseAgents.ref(agentId),
      waitForFinish: async () => waitResults.get(agentId) ?? { status: "timeout" as const },
    }),
  };

  return {
    ctx,
    createdWorkspaces,
    createdAgents,
    /** The Steward submits the draft through its tool. */
    async setFinished(agentId: string, draft: SwarmDraft) {
      const agent = fixture.agents.find(entry => entry.id === agentId)!;
      const tool = createStewardTools({ paseo: ctx.paseo, agentId, workspaceId: agent.workspaceId!, targetKey: agent.labels[DRAFTER_LABEL]! })
        .find(entry => entry.name === STEWARD_SUBMIT_DRAFT_TOOL)!;
      const result = await tool.execute(draft, { agent: { id: agentId, workspaceId: agent.workspaceId } } as never);
      if (result.isError) throw new Error(result.text);
    },
  };
}

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  await Promise.all(cleanups.splice(0).map(fn => fn()));
});

describe("TASK-044 Task brief i18n, YAML goal preservation, workspace-aware prompt, and shallow root detection", () => {
  it("AC1: renames research.goal to Task brief across all 4 locales, drops 'enter a goal', and preserves YAML key goal", async () => {
    expect(en.research.goal).toBe("Task brief");
    expect(zh.research.goal).toBe("任务说明");
    expect(ko.research.goal.trim().length).toBeGreaterThan(0);
    expect(ja.research.goal.trim().length).toBeGreaterThan(0);

    for (const [locale, resource] of Object.entries({ en, ko, ja, zh })) {
      expect(resource.research.goalHint.trim().length, locale).toBeGreaterThan(0);
      expect(Object.keys(resource.drafter).sort(), locale).toEqual(Object.keys(en.drafter).sort());
      for (const value of [
        resource.drafter.hint,
        resource.drafter.briefRequired,
        resource.drafter.contextError,
        resource.drafter.rationale,
        resource.research.goal,
        resource.research.goalHint,
      ]) {
        expect(value.trim().length).toBeGreaterThan(0);
        expect(value).not.toMatch(/enter a goal|목표를 입력|目標を入力|输入目标/i);
      }
    }

    // Applying a drafted brief keeps the YAML `goal:` field unchanged on disk.
    const fixture = await createServerFixture();
    cleanups.push(fixture.cleanup);
    fixture.addWorkspace({ id: "wks-1", title: "Workspace" });
    const blank = createTeamEditorDraft(
      {
        version: 2, id: "brief-swarm", workspace: "Workspace", goal: "Ship verification suite",
        commonPromptFiles: [], roles: [{ id: "r1", name: "R1", promptFiles: [] }],
        members: [{ id: "m1", roleId: "r1", launchSnapshot: { provider: "test", model: "m" } }], orchestratorMemberId: "m1",
      },
      {}, false, true,
    );
    const filled = fillTeamEditorDraft(blank, SAMPLE_DRAFT);
    const applied = await applyResearch({ ...serializeTeamEditorDraft(filled), workspaceId: "wks-1" }, fixture.ctx);
    const yamlText = await readFile(applied.file, "utf8");
    expect(yamlText).toContain("goal: Ship verification suite");
  });

  it("AC2: prompts drafter to inspect Workspace first, combine with brief (brief wins), keep sparse minimal, and return rationale", async () => {
    const fixture = await createServerFixture();
    cleanups.push(fixture.cleanup);
    fixture.addWorkspace({ id: "wks-1", title: "Workspace" });
    await writeFile(join(fixture.root, "README.md"), "# Demo Project");
    const h = makeHarness(fixture);

    const started = await startSwarmDraft(
      { workspaceId: "wks-1", goal: "Prioritize regression verification over docs", launch: { provider: "test", model: "m" } },
      h.ctx,
    );
    const prompt = h.createdAgents[0]?.prompt ?? "";
    expect(prompt).toMatch(/First inspect the Workspace read-only/i);
    expect(prompt).toMatch(/README.*build.*tests.*CI/is);
    expect(prompt).toMatch(/conflicts with the brief, the user's brief wins/i);
    expect(prompt).toMatch(/keep the draft minimal.*Do not invent scope/i);
    expect(prompt).toMatch(/In rationale, briefly identify the specific Workspace facts and brief points/i);
    expect(prompt).toContain("Task brief: Prioritize regression verification over docs");

    await h.setFinished(started.agentId, SAMPLE_DRAFT);
    const status = await swarmDraftStatus({ workspaceId: "wks-1", agentId: started.agentId }, h.ctx);
    expect(status.status).toBe("done");
    expect(status.draft?.rationale).toBe(SAMPLE_DRAFT.rationale);
  });

  it("AC3: enforces shallow non-dotfile root rule across blank, dotfile/symlink-only, and non-blank Workspaces", async () => {
    // 1. Blank root (remove createServerFixture's default prompts/ folder) -> briefRequired=true; empty & whitespace-only briefs fail before creating any Workspace/session.
    const blankFix = await createServerFixture();
    cleanups.push(blankFix.cleanup);
    await rm(join(blankFix.root, "prompts"), { recursive: true, force: true });
    blankFix.addWorkspace({ id: "wks-1", title: "Blank" });
    const blankHarness = makeHarness(blankFix);

    expect(researchDraftStartRpc.input.safeParse({ workspaceId: "wks-1", launch: { provider: "test", model: "m" } }).success).toBe(true);
    expect(researchDraftContextRpc.input.safeParse({ projectId: blankFix.projects[0]!.id }).success).toBe(true);
    expect(await swarmDraftContext({ projectId: blankFix.projects[0]!.id }, blankHarness.ctx)).toEqual({ briefRequired: true });
    expect(await swarmDraftContext({ workspaceId: "wks-1" }, blankHarness.ctx)).toEqual({ briefRequired: true });

    for (const emptyGoal of ["", "   \n\t  "]) {
      await expect(startSwarmDraft(
        { projectId: blankFix.projects[0]!.id, goal: emptyGoal, launch: { provider: "test", model: "m" } },
        blankHarness.ctx,
      )).rejects.toThrow(/task brief is required/i);
      await expect(startSwarmDraft(
        { workspaceId: "wks-1", goal: emptyGoal, launch: { provider: "test", model: "m" } },
        blankHarness.ctx,
      )).rejects.toThrow(/task brief is required/i);
    }
    expect(blankHarness.createdWorkspaces).toEqual([]);
    expect(blankHarness.createdAgents).toEqual([]);

    // 2. Root with ONLY .git/, .agents/ (including nested non-dot file), .gitignore, and a non-dotfile symlink -> STILL briefRequired=true!
    await mkdir(join(blankFix.root, ".git"), { recursive: true });
    await mkdir(join(blankFix.root, ".agents", "nested"), { recursive: true });
    await writeFile(join(blankFix.root, ".agents", "nested", "notes.md"), "Nested inside dotdir");
    await writeFile(join(blankFix.root, ".gitignore"), "node_modules\n");
    const outsideTarget = join(blankFix.root, ".git", "HEAD");
    await writeFile(outsideTarget, "ref: refs/heads/main\n");
    await symlink(outsideTarget, join(blankFix.root, "README.md"));

    expect(await swarmDraftContext({ workspaceId: "wks-1" }, blankHarness.ctx)).toEqual({ briefRequired: true });
    await expect(startSwarmDraft(
      { workspaceId: "wks-1", goal: "   ", launch: { provider: "test", model: "m" } },
      blankHarness.ctx,
    )).rejects.toThrow(/task brief is required/i);
    expect(blankHarness.createdAgents).toEqual([]);

    // 3. Non-blank root with one real top-level README.md -> briefRequired=false; empty & whitespace briefs succeed and tell agent to infer purpose.
    const repoFix = await createServerFixture();
    cleanups.push(repoFix.cleanup);
    repoFix.addWorkspace({ id: "wks-1", title: "Repo" });
    await writeFile(join(repoFix.root, "README.md"), "# Real project\nTypeScript CLI tool.");
    const repoHarness = makeHarness(repoFix);

    expect(await swarmDraftContext({ workspaceId: "wks-1" }, repoHarness.ctx)).toEqual({ briefRequired: false });
    const s1 = await startSwarmDraft(
      { workspaceId: "wks-1", goal: "", launch: { provider: "test", model: "m" } },
      repoHarness.ctx,
    );
    expect(s1.agentId).toBeTruthy();
    expect(repoHarness.createdAgents[0]!.prompt).toMatch(/Task brief: none supplied\. Infer the purpose from the Workspace/i);

    const s2 = await startSwarmDraft(
      { workspaceId: "wks-1", goal: " \n\t ", launch: { provider: "test", model: "m" } },
      repoHarness.ctx,
    );
    expect(s2.agentId).toBeTruthy();
    expect(repoHarness.createdAgents[1]!.prompt).toMatch(/Task brief: none supplied\. Infer the purpose from the Workspace/i);

    // 4. Non-blank root with only a top-level non-dot directory also counts as non-blank.
    const dirOnlyFix = await createServerFixture();
    cleanups.push(dirOnlyFix.cleanup);
    dirOnlyFix.addWorkspace({ id: "wks-1", title: "DirOnly" });
    await mkdir(join(dirOnlyFix.root, "src"));
    expect(await swarmDraftContext({ workspaceId: "wks-1" }, dirOnlyFix.ctx)).toEqual({ briefRequired: false });

    // 5. Saved definition rejects draftContext just like startSwarmDraft.
    await mkdir(join(dirOnlyFix.root, ".agents", "swarms"), { recursive: true });
    await writeFile(join(dirOnlyFix.root, ".agents", "swarms", "t.yaml"), [
      "version: 2", "id: t", "workspace: DirOnly",
      "roles: [{ id: a, name: A, promptFiles: [] }]",
      "members: [{ id: m1, roleId: a, launchSnapshot: { provider: test, model: m } }]",
      "orchestratorMemberId: m1", "",
    ].join("\n"));
    await expect(swarmDraftContext({ workspaceId: "wks-1" }, dirOnlyFix.ctx)).rejects.toThrow(/creating a new swarm/i);
    expect(existsSync(join(dirOnlyFix.root, ".agents", "swarms", "t.yaml"))).toBe(true);
  });
});
