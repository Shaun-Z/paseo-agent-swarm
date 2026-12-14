import { randomUUID } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { GENERATED_LABEL, GENERATED_POLICY, finishGeneratedApproval, generatedHash, generatedKey, generatedPromptFile, generatedStore, reserveGeneratedSession,
  writeGeneratedIntent, writeGeneratedMirror, type GeneratedIntent } from "../../server/generated-layer";
import { generatedMemberProfile } from "../../server/generated-members";
import { existingRuntimeFile } from "../../server/swarm-paths";
import { MEMBER_LABEL, TEAM_LABEL } from "../../shared/research-team";
import type { ServerFixture } from "./team-server";

/** An approved member that `lead` spawned in "wks", with a Role of its own, as a finished spawn leaves it. Needs PASEO_HOME. */
export async function addGeneratedMember(f: ServerFixture, teamId: string, memberId: string, roleId = `${memberId}-role`) {
  const store = await generatedStore(f.root, "prj_1", teamId, true);
  const { entries } = await (f.ctx.paseo.providers as unknown as { snapshot(): Promise<{ entries: object[] }> }).snapshot();
  f.setProvidersSnapshot({ entries: [...entries, { provider: "claude", enabled: true, status: "ready", modes: [{ id: "default" }], models: [{ id: "sonnet", label: "Sonnet", isSelectable: true }] }] });
  const lead = f.agents.find(agent => !agent.archivedAt && agent.labels[TEAM_LABEL] === teamId && agent.labels[MEMBER_LABEL] === "lead")!;
  const proposalId = randomUUID(), approvedAt = new Date().toISOString(), prompt = "Helper prompt";
  const selection = { proposalId, sequence: 1, compositionId: "spawn", overrides: {}, createdAt: approvedAt, proposalHash: generatedHash({ kind: "spawn", proposalId }) };
  const key = `${proposalId}.1`, promptFile = generatedPromptFile(store, roleId, key);
  await mkdir(dirname(join(f.root, promptFile)), { recursive: true });
  await writeFile(join(f.root, promptFile), prompt);
  const intent = { projectId: "prj_1", workspaceId: "wks", teamId, policyRevision: GENERATED_POLICY, orchestratorMemberId: "lead", proposalId, selection,
    selectionHash: generatedHash(selection), approvedAt, tier: "custom", parent: { memberId: "lead", agentId: lead.id, depth: 1 },
    roles: [{ id: roleId, name: roleId, grants: [], promptFiles: [promptFile], promptHash: generatedHash(prompt) }],
    members: [await generatedMemberProfile(f.ctx.paseo, { id: memberId, name: memberId, roleId }, { provider: "claude", model: "sonnet", modeId: "default" }, [])],
  } as unknown as GeneratedIntent;
  if (generatedKey(intent) !== key) throw new Error("The fixture has another receipt key.");
  await writeGeneratedIntent(store, intent);
  const agentId = await reserveGeneratedSession(f.root, "prj_1", teamId, key, memberId);
  f.addAgent({ id: agentId, workspaceId: "wks", labels: { [TEAM_LABEL]: teamId, [MEMBER_LABEL]: memberId, [GENERATED_LABEL]: key } });
  Object.assign(f.agents.at(-1)!, { provider: "claude", model: "sonnet", currentModeId: "default" });
  await finishGeneratedApproval(store, key, "approved");
  await writeGeneratedMirror(f.root, store, intent, "approved");
  const runtimeFile = join(f.root, (await existingRuntimeFile(f.root, teamId))!);
  const runtime = JSON.parse(await readFile(runtimeFile, "utf8"));
  await writeFile(runtimeFile, JSON.stringify({ ...runtime, members: [...runtime.members, { id: memberId, agentId, fingerprint: "spawned" }] }, null, 2));
  return { key, agentId, roleId, memberId, receipt: join(store.home, store.dir, `${key}.json`),
    /** What a hand-back leaves of a member that ended under the kernel. */
    retire: () => finishGeneratedApproval(store, key, `removed.${memberId}`) };
}
