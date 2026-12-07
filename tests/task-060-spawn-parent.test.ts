import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  finishGeneratedApproval,
  GENERATED_LABEL,
  GENERATED_POLICY,
  generatedHash,
  generatedKey,
  generatedPromptFile,
  generatedStore,
  reserveGeneratedSession,
  writeGeneratedIntent,
  writeGeneratedMirror,
} from "../server/generated-layer";
import { generatedMemberProfile } from "../server/generated-members";
import { applyResearch, readResearch } from "../server/research-team";
import { removeGeneratedMember } from "../server/swarm-spawn";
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

describe("TASK-060 research.read spawnParentMemberId", () => {
  it("exposes spawnParentMemberId from the current approval receipt and removes it on termination", async () => {
    const f = await createServerFixture();
    cleanups.push(f.cleanup);
    const paseoHome = await realpath(await mkdtemp(join(tmpdir(), "paseo-home-060-")));
    cleanups.push(() => rm(paseoHome, { recursive: true, force: true }));
    process.env.PASEO_HOME = paseoHome;

    f.setProvidersSnapshot({
      entries: [
        { provider: "test", enabled: true, status: "ready", modes: [{ id: "plan" }], models: [{ id: "m", label: "M", isSelectable: true }] },
        { provider: "other", enabled: true, status: "ready", modes: [{ id: "auto" }], models: [{ id: "m", label: "Other", isSelectable: true }] },
        { provider: "claude", enabled: true, status: "ready", modes: [{ id: "default" }], models: [{ id: "sonnet", label: "Sonnet", isSelectable: true }] },
      ],
    });
    await mkdir(join(f.root, "prompts"), { recursive: true });
    for (const name of ["common", "anchor", "programmer"]) await writeFile(join(f.root, `prompts/${name}.md`), name);

    const team = teamFixture();
    await applyResearch({ workspaceId: "wks", team, bindings: {} }, f.ctx);
    const leadAgent = f.agents.find(agent => agent.labels[MEMBER_LABEL] === "lead")!;

    const store = await generatedStore(f.root, f.projects[0]!.id, team.id, true);
    const proposalId = randomUUID();
    const createdAt = new Date().toISOString();
    const roleId = "child-role";
    const prompt = "Helper prompt";
    const member = await generatedMemberProfile(
      f.ctx.paseo,
      { id: "gen-helper", name: "Helper", roleId },
      { provider: "claude", model: "sonnet", modeId: "default" },
      [],
    );
    const promptFile = generatedPromptFile(store, roleId);
    await mkdir(dirname(join(f.root, promptFile)), { recursive: true });
    await writeFile(join(f.root, promptFile), prompt);
    const selection = {
      proposalId,
      sequence: 1,
      compositionId: "spawn",
      overrides: {},
      createdAt,
      proposalHash: generatedHash({ kind: "spawn", proposalId }),
    };
    const intent = {
      projectId: f.projects[0]!.id,
      workspaceId: "wks",
      teamId: team.id,
      policyRevision: GENERATED_POLICY,
      proposalId,
      parent: { memberId: "lead", agentId: leadAgent.id, depth: 1 },
      selection,
      selectionHash: generatedHash(selection),
      approvedAt: createdAt,
      tier: "custom" as const,
      orchestratorMemberId: team.orchestratorMemberId,
      roles: [{ id: roleId, name: roleId, grants: [], promptFiles: [promptFile], promptHash: generatedHash(prompt) }],
      members: [member],
    };
    await writeGeneratedIntent(store, intent as never);
    await finishGeneratedApproval(store, generatedKey(intent as never), "approved");
    await writeGeneratedMirror(f.root, store, intent as never, "approved");
    const childAgentId = await reserveGeneratedSession(f.root, f.projects[0]!.id, team.id, generatedKey(intent as never), "gen-helper");
    f.addAgent({
      id: childAgentId,
      workspaceId: "wks",
      labels: { [TEAM_LABEL]: team.id, [MEMBER_LABEL]: "gen-helper", [GENERATED_LABEL]: generatedKey(intent as never) },
    });

    const activeRead = await readResearch({ workspaceId: "wks" }, f.ctx);
    expect(activeRead.members.find(entry => entry.id === "lead")?.spawnParentMemberId).toBeUndefined();
    expect(activeRead.members.find(entry => entry.id === "gen-helper")?.spawnParentMemberId).toBe("lead");
    expect(activeRead.generatedMembers?.map(entry => entry.id)).toContain("gen-helper");

    await removeGeneratedMember({ workspaceId: "wks", memberId: "gen-helper" }, f.ctx);
    const afterRemove = await readResearch({ workspaceId: "wks" }, f.ctx);
    expect(afterRemove.members.find(entry => entry.id === "gen-helper")).toBeUndefined();
    expect(afterRemove.generatedMembers?.map(entry => entry.id) ?? []).not.toContain("gen-helper");
  });
});
