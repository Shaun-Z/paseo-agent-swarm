import { randomUUID } from "node:crypto";
import { realpath } from "./guarded-files";
import { observedDefinitionChange } from "./shadow/runtime";
import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import type { RpcInput, RpcOutput } from "@getpaseo/plugin";
import { CONFIG_LABEL, PackageResearchTeamSchema, ResearchTeamSchema, type ResearchTeam } from "../shared/research-team";
import { swarmPackageDirectory } from "../shared/swarm-paths";
import type { researchPromotionConfirmRpc, researchPromotionPreviewRpc } from "../shared/research-rpc";
import { activeGenerated, effectiveGenerated, generatedHash, generatedStore } from "./generated-layer";
import { assertNoPendingMigration } from "./migration-guard";
import { assertNativeOwned } from "./shadow/native-guard";
import { generatedAgents } from "./generated-members";
import { projectImportText, writeProjectFile } from "./project-files";
import { commitPromotion, promotionCommitted, readPromotion, writePromotion, type PromotionRecord } from "./promotion-records";
import { compiled, readResearchRuntimeFile, researchContext, withProjectWriteLock } from "./research-team";
import { existingRuntimeFile, managedRolePromptDirectory } from "./swarm-paths";
import { parseTeamConfig, serializeTeamConfig } from "./team-config";
import { projectOf, teamFileErrors } from "./team-directory";

type Api = PluginHandlerContext["paseo"];
type Request = RpcInput<typeof researchPromotionPreviewRpc>;
type PreviewItem = RpcOutput<typeof researchPromotionPreviewRpc>["items"][number];

async function promotionContext(input: Request, paseo: Api, project: Awaited<ReturnType<typeof projectOf>>) {
  const { own, workspace, listing } = await researchContext({ workspaceId: input.workspaceId }, paseo, project);
  if (!own || !workspace || teamFileErrors(listing, own.file).length ||
      await realpath(workspace.workspaceDirectory).catch(() => null) !== project.root) {
    throw new Error("Promote members only in a valid Swarm in the Project checkout.");
  }
  await assertNoPendingMigration(project.root, project.id, own.team.id);
  const store = await generatedStore(project.root, project.id, own.team.id, true);
  const source = await projectImportText(project.root, own.file);
  if (source === null) throw new Error("The Swarm definition disappeared.");
  const schema = swarmPackageDirectory(own.file) ? PackageResearchTeamSchema : ResearchTeamSchema;
  if (generatedHash(schema.parse(parseTeamConfig(own.file, source))) !== generatedHash(own.team)) {
    throw new Error("The Swarm definition changed. Preview the promotion again.");
  }
  return { own, project, store, source };
}

async function planPromotion(input: Request, paseo: Api, context: Awaited<ReturnType<typeof promotionContext>>, retry = false) {
  const { workspaceId, members } = input;
  const { own, project: { root, id: projectId }, source } = context;
  const entries = await activeGenerated(root, projectId, own.team, workspaceId);
  const effective = effectiveGenerated(own.team, entries);
  const before = generatedHash(source);
  const originals = new Set(members.map(row => row.memberId));
  if (originals.size !== members.length) throw new Error("Select each generated member once.");
  const memberIds = new Set(effective.team.members.filter(member => !originals.has(member.id)).map(member => member.id.toLowerCase()));
  const reservedRoles = new Set([
    ...own.team.roles.map(role => role.id.toLowerCase()),
    ...effective.members.filter(member => !originals.has(member.id)).map(member => member.roleId.toLowerCase()),
  ]);
  const prompts = new Map<string, { path: string; body: string; sourceRole: string; role: ResearchTeam["roles"][number] }>();
  const items: PreviewItem[] = [];
  const bindings: PromotionRecord["items"] = [];
  const packageDir = swarmPackageDirectory(own.file);
  const promptDirectory = await managedRolePromptDirectory(root, own.team.id, own.file);
  const fingerprints = await compiled(root, effective.team, own.file, undefined, effective);

  for (const row of members) {
    const launch = effective.launch.get(row.memberId);
    if (!launch) throw new Error(`Generated member ${row.memberId} is unavailable for promotion.`);
    const entry = entries.find(item => item.key === launch.key)!;
    const live = (await generatedAgents(paseo, root, entry.intent)).filter(agent => !agent.archivedAt && entry.sessions.get(agent.id) === row.memberId);
    if (live.length !== 1) throw new Error(`Generated member ${row.memberId} must have exactly one active session.`);
    const agent = live[0]!;
    const memberId = row.specMemberId ?? row.memberId;
    if (memberIds.has(memberId.toLowerCase())) throw new Error(`Member ID ${memberId} already exists. Choose a different ID.`);
    memberIds.add(memberId.toLowerCase());
    if (memberId !== row.memberId) {
      const children: string[] = [];
      for (const [id, child] of effective.launch) {
        if (originals.has(id) || child.parent?.memberId !== row.memberId || child.parent.agentId !== agent.id) continue;
        const candidate = entries.find(item => item.key === child.key)!;
        if ((await generatedAgents(paseo, root, candidate.intent)).some(agent => !agent.archivedAt && child.sessions.get(agent.id) === id)) {
          children.push(id);
        }
      }
      if (children.length) {
        throw new Error(`Cannot rename ${row.memberId} while children depend on it: ${children.sort().join(", ")}. Keep the ID, promote the children in the same group, or terminate them first.`);
      }
    }

    const originalRole = effective.team.roles.find(role => role.id === launch.member.roleId)!;
    const roleId = row.specRoleId ?? originalRole.id;
    const roleKey = roleId.toLowerCase();
    if (reservedRoles.has(roleKey)) throw new Error(`Role ID ${roleId} already exists or is shared by an unselected member. Choose a different Role ID.`);
    const existing = prompts.get(roleKey);
    if (existing && (existing.sourceRole !== originalRole.id || existing.role.id !== roleId)) {
      throw new Error(`Role ID ${roleId} collides with another selected Role.`);
    }
    const promptFile = `${promptDirectory.reference}/${roleId}.md`;
    const path = `${promptDirectory.project}/${roleId}.md`;
    const role = { ...originalRole, id: roleId, promptFiles: [promptFile], grants: launch.member.grants };
    if (!existing) {
      const fromGenerated = effective.roleIds.has(originalRole.id);
      const parts = await Promise.all(originalRole.promptFiles.map(async file => {
        const sourcePath = !fromGenerated && packageDir ? `${packageDir}/${file}` : file;
        const content = await projectImportText(root, sourcePath);
        if (content === null || (fromGenerated && generatedHash(content) !== effective.promptHashes.get(file))) {
          throw new Error("The promotion source Role prompt could not be verified.");
        }
        return content;
      }));
      const body = parts.join("\n\n");
      const present = await projectImportText(root, path);
      if (present !== null && (!retry || present !== body)) throw new Error(`The promotion prompt destination already exists: ${path}`);
      prompts.set(roleKey, { path, body, sourceRole: originalRole.id, role });
    }
    const member = { id: memberId, roleId, name: launch.member.name, launchSnapshot: launch.member.launchSnapshot };
    items.push({ memberId: row.memberId, member, role, promptPath: path, keepsSession: memberId === row.memberId });
    bindings.push({ key: launch.key, agentId: agent.id, memberId: row.memberId, specMemberId: memberId,
      oldFingerprint: agent.labels[CONFIG_LABEL] ?? "", specConfigHash: generatedHash([member, role]), newFingerprint: null });
  }

  const team = (packageDir ? PackageResearchTeamSchema : ResearchTeamSchema).parse({
    ...own.team, roles: [...own.team.roles, ...[...prompts.values()].map(prompt => prompt.role)],
    members: [...own.team.members, ...items.map(item => item.member)],
  });
  const projected = effectiveGenerated(team, entries.map(entry => ({
    ...entry, removed: [...entry.removed, ...bindings.filter(binding => binding.key === entry.key).map(binding => binding.memberId)],
  })));
  const copies = new Map([...prompts.values()].map(prompt => [prompt.role.promptFiles[0]!, Buffer.from(prompt.body)]));
  const nextFingerprints = await compiled(root, projected.team, own.file, copies, projected);
  for (const binding of bindings) {
    if (binding.memberId === binding.specMemberId && binding.oldFingerprint === fingerprints.get(binding.memberId)?.fingerprint) {
      binding.newFingerprint = nextFingerprints.get(binding.specMemberId)?.fingerprint ?? null;
    }
  }
  const definition = serializeTeamConfig(own.file, team, source);
  const after = generatedHash(team);
  const previewHash = generatedHash({ before, after, bindings, prompts: [...prompts.values()].map(({ path, body }) => [path, generatedHash(body)]) });
  return { items, bindings, definition, prompts, before, after, previewHash };
}

export async function previewMemberPromotion(input: Request, { paseo }: PluginHandlerContext) {
  const project = await projectOf(paseo, { workspaceId: input.workspaceId });
  const root = await realpath(project.root);
  return withProjectWriteLock(root, async () => {
    const plan = await planPromotion(input, paseo, await promotionContext(input, paseo, { ...project, root }));
    return { promotionId: randomUUID(), previewHash: plan.previewHash, items: plan.items };
  });
}

export async function confirmMemberPromotion(input: RpcInput<typeof researchPromotionConfirmRpc>, { paseo }: PluginHandlerContext) {
  const project = await projectOf(paseo, { workspaceId: input.workspaceId });
  const root = await realpath(project.root);
  return withProjectWriteLock(root, async () => {
    const context = await promotionContext(input, paseo, { ...project, root });
    const { store, own, source } = context;
    const { promotionId, previewHash, workspaceId } = input;
    await assertNativeOwned(paseo, { projectId: project.id, workspaceId, teamId: own.team.id, definition: own.file });
    const requestHash = generatedHash(input.members);
    let record = await readPromotion(store, promotionId);
    if (record && (record.workspaceId !== workspaceId || record.previewHash !== previewHash || record.requestHash !== requestHash)) {
      throw new Error("The promotion does not match the reviewed changes.");
    }
    if (!record || (record.after !== generatedHash(own.team) && !await promotionCommitted(store, promotionId))) {
      if (record && record.before !== generatedHash(source)) throw new Error("The Swarm definition changed. Preview the promotion again.");
      const plan = await planPromotion(input, paseo, context, true);
      if (plan.previewHash !== previewHash) throw new Error("The promotion changed. Preview it again.");
      for (const { path, body } of plan.prompts.values()) {
        if (!await writeProjectFile(root, path, body, false) && await projectImportText(root, path) !== body) {
          throw new Error(`The promotion prompt destination already exists: ${path}`);
        }
      }
      if (!record) {
        record = { projectId: project.id, teamId: own.team.id, workspaceId, promotionId, requestHash, previewHash,
          before: plan.before, after: plan.after, items: plan.bindings };
        if (!await writePromotion(store, record)) throw new Error("The promotion is already being saved. Retry it.");
      }
      if (await projectImportText(root, own.file) !== source) throw new Error("The Swarm definition changed. Preview the promotion again.");
      await writeProjectFile(root, own.file, plan.definition);
      observedDefinitionChange(paseo, { projectId: project.id, workspaceId, teamId: own.team.id }, "promotion");
    }
    await commitPromotion(store, promotionId);
    const runtimePath = await existingRuntimeFile(root, own.team.id);
    const runtime = runtimePath && await readResearchRuntimeFile(root, runtimePath);
    if (runtimePath && runtime && runtime.workspaceId === workspaceId) {
      const byAgent = new Map(record.items.map(item => [item.agentId, item]));
      const members = runtime.members.flatMap(member => {
        const item = byAgent.get(member.agentId);
        if (!item || item.memberId !== member.id) return [member];
        if (item.memberId !== item.specMemberId) return [];
        return [{ ...member, fingerprint: item.newFingerprint ?? member.fingerprint }];
      });
      if (generatedHash(members) !== generatedHash(runtime.members)) {
        await writeProjectFile(root, runtimePath, JSON.stringify({ ...runtime, members }, null, 2) + "\n");
      }
    }
    for (const item of record.items) {
      if (item.memberId === item.specMemberId) continue;
      const ref = paseo.agents.ref(item.agentId);
      if ((await ref.refresh())?.agent.archivedAt === null) await ref.archive();
    }
    return { memberIds: record.items.map(item => item.specMemberId) };
  });
}
