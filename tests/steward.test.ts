import { existsSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { parse } from "yaml";
import { applyResearch, readResearch } from "../server/research-team";
import { approveStewardChange, createStewardTools, discardStewardChange, editStewardChange, readSteward, startSteward, stopSteward, stewardSystemPrompt } from "../server/steward";
import { deleteTeam, previewTeamDelete } from "../server/team-delete";
import { livePolicyProjection, policyProjection } from "../server/shadow/policy";
import { shadowRuntime, startShadowRuntime, type ShadowRuntime } from "../server/shadow/runtime";
import { MEMBER_LABEL, ResearchTeamSchema, runtimeFile } from "../shared/research-team";
import { STEWARD_CONTEXT_TOOL, STEWARD_OF_KEY, STEWARD_PROPOSE_CHANGE_TOOL, STEWARD_SUBMIT_DRAFT_TOOL, stewardChangeFile } from "../shared/steward";
import { DRAFTER_LABEL } from "../shared/swarm-draft";
import { createServerFixture, type ServerFixture } from "./fixtures/team-server";
import { nodeId, suffix, swarmId } from "./kernel-client/fake-kernel";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => { await Promise.all(cleanups.splice(0).map(fn => fn())); });

const team = () => ResearchTeamSchema.parse({ version: 2, id: "research", workspace: "research", commonPromptFiles: ["prompts/common.md"], orchestratorMemberId: "lead", roles: [
  { id: "anchor", name: "Anchor", promptFiles: ["prompts/anchor.md"] },
  { id: "programmer", name: "Programmer", promptFiles: ["prompts/programmer.md"] },
], members: [
  { id: "lead", roleId: "anchor", launchSnapshot: { provider: "test", model: "m" } },
  { id: "coder-a", roleId: "programmer", launchSnapshot: { provider: "test", model: "m" } },
] });

async function savedSwarm() {
  const fixture = await createServerFixture();
  cleanups.push(fixture.cleanup);
  const applied = await applyResearch({ workspaceId: "wks", team: team(), bindings: {} }, fixture.ctx);
  const steward = await startSteward({ workspaceId: "wks", launch: { provider: "test", model: "m" } }, fixture.ctx);
  const tools = createStewardTools({ paseo: fixture.ctx.paseo, agentId: steward.agentId, workspaceId: "wks", targetKey: "workspace:wks" });
  const call = async (name: string, input: unknown, caller = steward.agentId) => {
    const tool = tools.find(entry => entry.name === name)!;
    return tool.execute(tool.input.parse(input), { agent: { id: caller, workspaceId: "wks" } } as never);
  };
  return { fixture, file: applied.file, steward, call };
}

async function withShadowControl(fixture: ServerFixture, work: (runtime: ShadowRuntime) => Promise<void>) {
  const home = await realpath(await mkdtemp(join(tmpdir(), "paseo-steward-shadow-")));
  const previous = process.env.PASEO_HOME;
  process.env.PASEO_HOME = home;
  const close = startShadowRuntime();
  try {
    const runtime = shadowRuntime(fixture.ctx.paseo)!;
    await runtime.control.initialize(fixture.ctx.paseo);
    await work(runtime);
  } finally {
    await close();
    if (previous === undefined) delete process.env.PASEO_HOME;
    else process.env.PASEO_HOME = previous;
    await rm(home, { recursive: true, force: true });
  }
}

/** The saved definition plus a reviewer member with a new Role and prompt. */
function withReviewer() {
  const base = team();
  return {
    ...base,
    roles: [...base.roles, { id: "reviewer", name: "Reviewer", promptFiles: ["prompts/reviewer.md"] }],
    members: [...base.members, { id: "reviewer-1", roleId: "reviewer", launchSnapshot: { provider: "other", model: "alternative" } }],
  };
}

describe("Swarm Steward for a saved swarm", () => {
  it("starts one bound Steward with only configuration tools and stops it", async () => {
    const { fixture, steward } = await savedSwarm();
    const agent = fixture.agents.find(entry => entry.id === steward.agentId)!;
    expect(agent.labels).toEqual({ [DRAFTER_LABEL]: "workspace:wks" });
    expect(agent.labels[MEMBER_LABEL]).toBeUndefined();
    expect(fixture.creates.at(-1)?.config.systemPrompt).toBe(stewardSystemPrompt());
    expect((agent as unknown as { metadata: Record<string, unknown> }).metadata[STEWARD_OF_KEY]).toBe("research");
    const runtime = JSON.parse(await readFile(join(fixture.root, runtimeFile("research")), "utf8")) as { steward?: { agentId: string } };
    expect(runtime.steward).toEqual({ agentId: steward.agentId });
    expect((await readSteward({ workspaceId: "wks" }, fixture.ctx)).steward).toMatchObject({ agentId: steward.agentId });

    await expect(startSteward({ workspaceId: "wks", launch: { provider: "test", model: "m" } }, fixture.ctx)).rejects.toThrow(/already has a Steward/);
    // The Steward is not a member: Apply and member status ignore it.
    const current = await readResearch({ workspaceId: "wks" }, fixture.ctx);
    expect(current.members.map(member => member.id)).toEqual(["lead", "coder-a"]);
    expect(current.generatedMembers ?? []).toHaveLength(0);
    const project = fixture.projects[0]!;
    expect(await livePolicyProjection(team(), project, "wks", fixture.ctx.paseo)).toEqual(policyProjection(team()));

    expect(await stopSteward({ workspaceId: "wks" }, fixture.ctx)).toEqual({ warnings: [] });
    expect(agent.archivedAt).toBeTruthy();
    expect((await readSteward({ workspaceId: "wks" }, fixture.ctx)).steward).toBeNull();
    const restarted = await startSteward({ workspaceId: "wks", launch: { provider: "test", model: "m" } }, fixture.ctx);
    expect(restarted.agentId).not.toBe(steward.agentId);
  });

  it("refuses tool calls from other sessions and from an unbound Steward", async () => {
    const { fixture, call } = await savedSwarm();
    const intruder = await call(STEWARD_CONTEXT_TOOL, {}, "agent-1");
    expect(intruder.isError).toBe(true);
    // A drafter-labelled session that is not the bound Steward cannot propose changes.
    const stray = fixture.addAgent({ id: "stray", workspaceId: "wks", labels: { [DRAFTER_LABEL]: "workspace:wks" } });
    const strayTool = createStewardTools({ paseo: fixture.ctx.paseo, agentId: stray.id, workspaceId: "wks", targetKey: "workspace:wks" })
      .find(entry => entry.name === STEWARD_PROPOSE_CHANGE_TOOL)!;
    const refused = await strayTool.execute({ summary: "x", definition: withReviewer(), files: [] }, { agent: { id: stray.id, workspaceId: "wks" } } as never);
    expect(refused.isError).toBe(true);
    expect(refused.text).toMatch(/not its Steward/);
    // Drafting is over once the swarm is saved.
    const draft = await call(STEWARD_SUBMIT_DRAFT_TOOL, { roles: [{ id: "a", name: "A", promptText: "x" }], members: [{ id: "a-1", roleId: "a", launch: { provider: "test", model: "m" } }], orchestratorMemberId: "a-1", rationale: "r" });
    expect(draft.isError).toBe(true);
  });

  it("reads the saved swarm, proposes a change, shows it for review, accepts user edits and applies it on approval", async () => {
    const { fixture, file, steward, call } = await savedSwarm();
    const context = JSON.parse((await call(STEWARD_CONTEXT_TOOL, {})).text!) as { mode: string; definitionText: string; prompts: Array<{ path: string; text: string | null }>; members: Array<{ id: string }>; pendingChange: unknown };
    expect(context.mode).toBe("steward");
    expect(context.definitionText).toContain("coder-a");
    expect(context.prompts).toContainEqual({ path: "prompts/anchor.md", text: "anchor standing instructions" });
    expect(context.members.map(member => member.id)).toEqual(["lead", "coder-a"]);
    expect(context.pendingChange).toBeNull();

    // Files must be prompts of the changed definition, and missing prompts must be supplied.
    const unreferenced = await call(STEWARD_PROPOSE_CHANGE_TOOL, { summary: "Add a reviewer", definition: withReviewer(), files: [{ path: "notes/other.md", text: "x" }] });
    expect(unreferenced.isError).toBe(true);
    expect(unreferenced.text).toContain("notes/other.md: not a prompt file");
    expect(unreferenced.text).toContain("prompts/reviewer.md: missing");
    const renamed = await call(STEWARD_PROPOSE_CHANGE_TOOL, { summary: "Rename", definition: { ...withReviewer(), id: "other" }, files: [{ path: "prompts/reviewer.md", text: "Review." }] });
    expect(renamed.isError).toBe(true);
    expect(renamed.text).toContain("id must stay research");
    expect(existsSync(join(fixture.root, stewardChangeFile("research")))).toBe(false);

    const proposed = await call(STEWARD_PROPOSE_CHANGE_TOOL, {
      summary: "Add a reviewer",
      rationale: "Reviews need a separate member.",
      definition: withReviewer(),
      files: [
        { path: "prompts/reviewer.md", text: "Review every change." },
        { path: "prompts/anchor.md", text: "anchor standing instructions\nSend finished work to reviewer-1." },
      ],
    });
    expect(proposed.isError).toBeFalsy();
    expect(proposed.text).toContain("revision 1");
    // Nothing changes before approval.
    expect(existsSync(join(fixture.root, "prompts/reviewer.md"))).toBe(false);
    expect(await readFile(file, "utf8")).not.toContain("reviewer-1");

    const review = await readSteward({ workspaceId: "wks" }, fixture.ctx);
    expect(review.change).toMatchObject({ revision: 1, editedBy: "steward", summary: "Add a reviewer", rationale: "Reviews need a separate member.", issues: [], stale: false });
    expect(review.change!.outline).toEqual(expect.arrayContaining([
      { kind: "added", subject: "member", id: "reviewer-1", detail: "reviewer · other / alternative" },
      { kind: "added", subject: "role", id: "reviewer", detail: "Reviewer" },
      { kind: "changed", subject: "file", id: "prompts/anchor.md" },
    ]));
    expect(review.change!.files.find(entry => entry.path === "prompts/reviewer.md")?.current).toBeNull();
    expect(review.change!.files.find(entry => entry.path === "prompts/anchor.md")?.current).toBe("anchor standing instructions");
    expect(review.change!.definitionText).toContain("reviewer-1");

    // The user edits the proposal; the Steward sees the edit.
    const edited = review.change!.definitionText.replace("name: Reviewer", "name: Code reviewer");
    expect(edited).not.toBe(review.change!.definitionText);
    await expect(editStewardChange({ workspaceId: "wks", revision: 7, definitionText: edited, files: review.change!.files.map(({ path, text }) => ({ path, text })) }, fixture.ctx)).rejects.toThrow(/replaced/);
    const { revision } = await editStewardChange({ workspaceId: "wks", revision: 1, definitionText: edited, files: review.change!.files.map(({ path, text }) => ({ path, text })) }, fixture.ctx);
    expect(revision).toBe(2);
    const seen = JSON.parse((await call(STEWARD_CONTEXT_TOOL, {})).text!) as { pendingChange: { revision: number; editedBy: string; definition: { roles: Array<{ name: string }> } } };
    expect(seen.pendingChange).toMatchObject({ revision: 2, editedBy: "user" });
    expect(seen.pendingChange.definition.roles.map(role => role.name)).toContain("Code reviewer");

    await expect(approveStewardChange({ workspaceId: "wks", revision: 1 }, fixture.ctx)).rejects.toThrow(/replaced/);
    const createsBefore = fixture.creates.length;
    const result = await approveStewardChange({ workspaceId: "wks", revision: 2 }, fixture.ctx);
    expect(result.file).toBe(file);
    const saved = parse(await readFile(file, "utf8")) as { roles: Array<{ id: string; name: string }>; members: Array<{ id: string }> };
    expect(saved.roles.find(role => role.id === "reviewer")?.name).toBe("Code reviewer");
    expect(saved.members.map(member => member.id)).toEqual(["lead", "coder-a", "reviewer-1"]);
    expect(await readFile(join(fixture.root, "prompts/reviewer.md"), "utf8")).toBe("Review every change.");
    expect(await readFile(join(fixture.root, "prompts/anchor.md"), "utf8")).toContain("reviewer-1");
    // Only the new member gets a session; the Steward and existing members keep theirs.
    expect(fixture.creates.slice(createsBefore).map(entry => entry.labels[MEMBER_LABEL])).toEqual(["reviewer-1"]);
    expect(fixture.agents.find(entry => entry.id === steward.agentId)?.archivedAt).toBeNull();
    expect(existsSync(join(fixture.root, stewardChangeFile("research")))).toBe(false);
    expect((await readSteward({ workspaceId: "wks" }, fixture.ctx)).change).toBeNull();
  });

  it("marks a proposal stale when the saved swarm changes and refuses to approve it", async () => {
    const { fixture, call } = await savedSwarm();
    await call(STEWARD_PROPOSE_CHANGE_TOOL, { summary: "Edit anchor", definition: team(), files: [{ path: "prompts/anchor.md", text: "new anchor" }] });
    expect((await readSteward({ workspaceId: "wks" }, fixture.ctx)).change?.stale).toBe(false);
    await writeFile(join(fixture.root, "prompts/anchor.md"), "edited by hand");
    expect((await readSteward({ workspaceId: "wks" }, fixture.ctx)).change?.stale).toBe(true);
    await expect(approveStewardChange({ workspaceId: "wks", revision: 1 }, fixture.ctx)).rejects.toThrow(/changed after this proposal/);
    expect(await readFile(join(fixture.root, "prompts/anchor.md"), "utf8")).toBe("edited by hand");

    // A newer proposal replaces it; discarding checks the revision.
    await call(STEWARD_PROPOSE_CHANGE_TOOL, { summary: "Edit anchor again", definition: team(), files: [{ path: "prompts/anchor.md", text: "newer anchor" }] });
    await expect(discardStewardChange({ workspaceId: "wks", revision: 1 }, fixture.ctx)).rejects.toThrow(/replaced/);
    await discardStewardChange({ workspaceId: "wks", revision: 2 }, fixture.ctx);
    expect((await readSteward({ workspaceId: "wks" }, fixture.ctx)).change).toBeNull();
  });

  it("includes the Steward and its pending change in swarm deletion", async () => {
    const { fixture, file, steward, call } = await savedSwarm();
    await call(STEWARD_PROPOSE_CHANGE_TOOL, { summary: "Edit anchor", definition: team(), files: [{ path: "prompts/anchor.md", text: "new anchor" }] });
    const preview = await previewTeamDelete({ projectId: "prj_1", file: relative(fixture.root, file) }, fixture.ctx);
    expect(preview.sessions.memberIds).toContain("steward");
    expect(preview.configPaths.some(path => path.endsWith(stewardChangeFile("research")))).toBe(true);
    await deleteTeam({ projectId: "prj_1", file: relative(fixture.root, file) }, fixture.ctx);
    expect(fixture.agents.find(entry => entry.id === steward.agentId)?.archivedAt).toBeTruthy();
    expect(existsSync(join(fixture.root, stewardChangeFile("research")))).toBe(false);
  });

  it.skipIf(process.platform !== "linux")("keeps Steward file operations out of the protected Shadow control directory", async () => {
    const { fixture } = await savedSwarm();
    await withShadowControl(fixture, async runtime => {
      const changeDir = dirname(join(fixture.root, stewardChangeFile("research")));
      const protectedFile = join(runtime.control.paths.control, "research.json");
      await writeFile(protectedFile, "protected", { mode: 0o600 });
      await mkdir(dirname(changeDir), { recursive: true });
      await symlink(runtime.control.paths.control, changeDir);
      await expect(discardStewardChange({ workspaceId: "wks", revision: 1 }, fixture.ctx)).rejects.toThrow("not a regular Project path");
      expect(await readFile(protectedFile, "utf8")).toBe("protected");

      fixture.workspaces[0]!.projectRootPath = changeDir;
      await expect(discardStewardChange({ workspaceId: "wks", revision: 1 }, fixture.ctx)).rejects.toThrow("reserved for kernel control");
    });
  });

  it.skipIf(process.platform !== "linux")("retires Shadow placement when Destroy removes a swarm with a Steward", async () => {
    const { fixture, file, steward } = await savedSwarm();
    await withShadowControl(fixture, async runtime => {
      const projectId = fixture.projects[0]!.id;
      const definition = relative(fixture.root, file);
      const snapshot = runtime.control.snapshot();
      if (snapshot.state !== "ready") throw new Error("Shadow control did not initialize");
      const key = randomUUID();
      await runtime.control.update(fixture.ctx.paseo, snapshot.index.revision, { id: randomUUID(), action: "test" }, index => {
        index.enrolments.push({ key, projectId, workspaceId: "wks", teamId: "research", definition,
          placementRevision: 1, mode: "shadow", modeRevision: 1, nodeId, kernelProjectId: `proj_${suffix}`, swarmId,
          baselineRevision: 0, baselineTrusted: false });
      });
      const result = await deleteTeam({ projectId, file: definition }, fixture.ctx);
      expect(result.files).toEqual([definition]);
      expect(fixture.agents.find(entry => entry.id === steward.agentId)?.archivedAt).toBeTruthy();
      await vi.waitFor(() => expect(runtime.control.enrolment(key)).toMatchObject({ retired: true, placementRevision: 2 }));
    });
  });
});
