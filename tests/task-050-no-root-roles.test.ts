import { randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { generatedHash, generatedPromptFile, generatedStore, projectMigrationStore, type GeneratedIntent } from "../server/generated-layer";
import { applyGeneratedIntent, generatedMemberProfile } from "../server/generated-members";
import { cancelLegacyMemberMigration, confirmMemberMigration, memberMigrationTargets, previewMemberMigration } from "../server/member-migration";
import { confirmMemberPromotion, previewMemberPromotion } from "../server/member-promotion";
import { markMigration, migrationHash, writeMigration, type MigrationRecord } from "../server/migration-records";
import { applyResearch, readResearch } from "../server/research-team";
import { serializeTeamConfig } from "../server/team-config";
import { en, ja, ko, zh } from "../shared/messages";
import { MemberSelectionSchema } from "../shared/generated-receipt";
import type { SwarmGrant } from "../shared/swarm-grants";
import { teamPromptsDirectory, LEGACY_TEAM_STORAGE_ROOT } from "../shared/team-storage";
import { createServerFixture } from "./fixtures/team-server";
import { teamFixture } from "./fixtures/research";

const originalPaseoHome = process.env.PASEO_HOME;
const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  if (originalPaseoHome === undefined) delete process.env.PASEO_HOME;
  else process.env.PASEO_HOME = originalPaseoHome;
  await Promise.all(cleanups.splice(0).map(fn => fn()));
});

async function walkRelativeFiles(root: string, prefix = ""): Promise<string[]> {
  const dir = prefix ? join(root, prefix) : root;
  const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
  const files: string[] = [];
  for (const entry of entries) {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) files.push(...await walkRelativeFiles(root, rel));
    else files.push(rel);
  }
  return files.sort();
}

async function setupProject(opts: { packageDir?: string; teamId?: string; rootRolesRef?: boolean; multiPromptFiles?: boolean; legacyStore?: boolean } = {}) {
  const f = await createServerFixture();
  const paseoHome = await realpath(await mkdtemp(join(tmpdir(), "task-050-home-")));
  process.env.PASEO_HOME = paseoHome;
  cleanups.push(async () => {
    await f.cleanup();
    await rm(paseoHome, { recursive: true, force: true });
  });

  // Enable claude runtime checks cleanly on fake workspace host.
  const wrappedPaseo = {
    ...f.ctx.paseo,
    providers: {
      ...f.ctx.paseo.providers,
      snapshot: async () => {
        const base = await f.ctx.paseo.providers.snapshot();
        return {
          ...base,
          entries: [
            ...base.entries,
            {
              provider: "claude",
              enabled: true,
              status: "ready",
              modes: [{ id: "acceptEdits" }],
              models: [{ id: "claude-sonnet-4-5", label: "Sonnet", isSelectable: true, thinkingOptions: [{ id: "low" }] }],
            },
          ],
        };
      },
    },
  };
  const ctx = { ...f.ctx, paseo: wrappedPaseo } as typeof f.ctx;

  const teamId = opts.teamId ?? (opts.packageDir ? "pkg-team" : "research");
  const file = opts.packageDir ? `${opts.packageDir}/swarm.yaml` : `.agents/swarms/${teamId}.yaml`;
  const programmerFiles = opts.rootRolesRef
    ? ["roles/legacy-programmer.md"]
    : opts.multiPromptFiles
      ? [`prompts/part-1.md`, `prompts/part-2.md`]
      : [opts.packageDir ? "prompts/programmer.md" : "prompts/programmer.md"];
  const commonFiles = opts.packageDir ? ["prompts/common.md"] : ["prompts/common.md"];
  const anchorFiles = opts.packageDir ? ["prompts/anchor.md"] : ["prompts/anchor.md"];

  const writePrompt = async (ref: string, text: string) => {
    const dest = opts.packageDir && !ref.startsWith("roles/") ? `${opts.packageDir}/${ref}` : ref;
    await mkdir(dirname(join(f.root, dest)), { recursive: true });
    await writeFile(join(f.root, dest), text);
  };
  await writePrompt(commonFiles[0]!, "Common prompt.\n");
  await writePrompt(anchorFiles[0]!, "Anchor prompt.\n");
  for (const [idx, ref] of programmerFiles.entries()) {
    await writePrompt(ref, `Programmer part ${idx + 1}.\n`);
  }

  const base = teamFixture();
  const team = {
    ...base,
    id: teamId,
    workspace: "research",
    commonPromptFiles: commonFiles,
    roles: [
      { id: "anchor", name: "Anchor", promptFiles: anchorFiles, grants: [{ capability: "team.message" as const, scope: "*" as const }, { capability: "swarm.propose" as const }, { capability: "swarm.spawn" as const }] },
      { id: "programmer", name: "Programmer", promptFiles: programmerFiles },
    ],
  };
  if (opts.legacyStore) {
    await mkdir(join(f.root, `${LEGACY_TEAM_STORAGE_ROOT}/${teamId}/prompts`), { recursive: true });
  }
  await mkdir(dirname(join(f.root, file)), { recursive: true });
  await writeFile(join(f.root, file), serializeTeamConfig(file, team));
  await applyResearch({ workspaceId: "wks", team, bindings: {} }, ctx);

  const approveGenerated = async (roleId = "reviewer", memberId = "rev-1", body = "Generated reviewer prompt.") => {
    const store = await generatedStore(f.root, f.projects[0]!.id, team.id, true);
    const proposalId = randomUUID();
    const role = { id: roleId, name: "Reviewer", promptBody: body, grants: [{ capability: "team.message" as const, scope: ["lead"] }] satisfies SwarmGrant[] };
    const member = { id: memberId, name: "Reviewer 1", roleId, launchSnapshot: { provider: "claude", model: "claude-sonnet-4-5", modeId: "acceptEdits" } };
    const compiledMember = await generatedMemberProfile(ctx.paseo, { id: member.id, name: member.name, roleId }, member.launchSnapshot, role.grants);
    const selection = MemberSelectionSchema.parse({
      proposalId, sequence: 1, compositionId: "economy", overrides: {}, createdAt: "2026-12-07T00:00:00.000Z",
      proposalHash: generatedHash({ proposalId, roles: [role], members: [member] }),
    });
    const intent: GeneratedIntent = {
      projectId: f.projects[0]!.id, workspaceId: "wks", teamId: team.id, policyRevision: 1,
      proposalId, selection, selectionHash: generatedHash(selection), approvedAt: "2026-12-07T00:00:00.000Z", tier: "economy",
      orchestratorMemberId: team.orchestratorMemberId,
      roles: [{ id: roleId, name: role.name, grants: role.grants, promptFiles: [generatedPromptFile(store, roleId, `${proposalId}.1`)], promptHash: generatedHash(body) }],
      members: [compiledMember],
    };
    const { researchContext } = await import("../server/research-team");
    const rc = await researchContext({ workspaceId: "wks" }, ctx.paseo);
    await applyGeneratedIntent(rc, ctx.paseo, store, intent, new Map([[roleId, body]]), []);
  };

  return { f, ctx, team, file, approveGenerated };
}

describe("TASK-050 no Project-root roles/ on promote or migrate", () => {
  it("promotes non-package generated members into .agents/paseo-agent-swarm/<teamId>/prompts/ and never creates roles/", async () => {
    const h = await setupProject();
    await h.approveGenerated("reviewer", "rev-1", "Promote into managed prompts.");
    const beforeFiles = new Set(await walkRelativeFiles(h.f.root));

    const preview = await previewMemberPromotion({ workspaceId: "wks", members: [{ memberId: "rev-1" }] }, h.ctx);
    const expectedPath = `${teamPromptsDirectory(h.team.id)}/reviewer.md`;
    expect(preview.items[0]?.promptPath).toBe(expectedPath);
    expect(preview.items[0]?.role.promptFiles).toEqual([expectedPath]);

    await confirmMemberPromotion({
      workspaceId: "wks", promotionId: preview.promotionId, previewHash: preview.previewHash,
      members: [{ memberId: "rev-1" }],
    }, h.ctx);

    expect(existsSync(join(h.f.root, "roles"))).toBe(false);
    expect(await readFile(join(h.f.root, expectedPath), "utf8")).toBe("Promote into managed prompts.");
    const newFiles = (await walkRelativeFiles(h.f.root)).filter(file => !beforeFiles.has(file));
    expect(newFiles.every(file => file.startsWith(".agents/"))).toBe(true);
  });

  it("uses existing legacy team store when present and keeps package promotions inside the package directory", async () => {
    // 1. Existing legacy store (.agents/paseo-agent-team/<teamId>/) is respected without creating root roles/.
    const legacy = await setupProject({ legacyStore: true });
    await legacy.approveGenerated("reviewer", "rev-1", "Legacy store prompt.");
    const legPreview = await previewMemberPromotion({ workspaceId: "wks", members: [{ memberId: "rev-1" }] }, legacy.ctx);
    expect(legPreview.items[0]?.promptPath).toBe(`${teamPromptsDirectory(legacy.team.id, LEGACY_TEAM_STORAGE_ROOT)}/reviewer.md`);
    await confirmMemberPromotion({
      workspaceId: "wks", promotionId: legPreview.promotionId, previewHash: legPreview.previewHash,
      members: [{ memberId: "rev-1" }],
    }, legacy.ctx);
    expect(existsSync(join(legacy.f.root, "roles"))).toBe(false);

    // 2. Package promotion uses relative prompts/<roleId>.md inside the package directory.
    const pkgDir = ".agents/swarms/pkg-team";
    const pkg = await setupProject({ packageDir: pkgDir });
    await pkg.approveGenerated("reviewer", "rev-1", "Package prompt.");
    const beforeFiles = new Set(await walkRelativeFiles(pkg.f.root));
    const pkgPreview = await previewMemberPromotion({ workspaceId: "wks", members: [{ memberId: "rev-1" }] }, pkg.ctx);
    expect(pkgPreview.items[0]?.role.promptFiles).toEqual(["prompts/reviewer.md"]);
    expect(pkgPreview.items[0]?.promptPath).toBe(`${pkgDir}/prompts/reviewer.md`);
    await confirmMemberPromotion({
      workspaceId: "wks", promotionId: pkgPreview.promotionId, previewHash: pkgPreview.previewHash,
      members: [{ memberId: "rev-1" }],
    }, pkg.ctx);
    expect(existsSync(join(pkg.f.root, "roles"))).toBe(false);
    expect(await readFile(join(pkg.f.root, `${pkgDir}/prompts/reviewer.md`), "utf8")).toBe("Package prompt.");
    const newFiles = (await walkRelativeFiles(pkg.f.root)).filter(file => !beforeFiles.has(file));
    expect(newFiles.every(file => file.startsWith(`${pkgDir}/`))).toBe(true);
  });

  it("migrates single and multi-file prompts into .agents/paseo-agent-swarm/<teamId>/prompts/ with .N suffixes and preflights collisions", async () => {
    const h = await setupProject({ multiPromptFiles: true });
    const beforeFiles = new Set(await walkRelativeFiles(h.f.root));

    // Collision preflight: pre-existing destination path blocks and lists colliding paths.
    const collideDir = teamPromptsDirectory("target-swarm");
    await mkdir(join(h.f.root, collideDir), { recursive: true });
    await writeFile(join(h.f.root, `${collideDir}/programmer.md`), "Existing file\n");
    await writeFile(join(h.f.root, `${collideDir}/programmer.2.md`), "Existing file 2\n");
    const blocked = await previewMemberMigration({
      workspaceId: "wks",
      target: { kind: "new", name: "target-swarm", workspace: "target-ws" },
      members: [{ memberId: "coder-a" }],
    }, h.ctx);
    expect(blocked.conflicts).toEqual([
      `Target prompt ${collideDir}/programmer.md already exists. Choose a different Role ID.`,
      `Target prompt ${collideDir}/programmer.2.md already exists. Choose a different Role ID.`,
    ]);
    await rm(join(h.f.root, ".agents/paseo-agent-swarm/target-swarm"), { recursive: true, force: true });

    const preview = await previewMemberMigration({
      workspaceId: "wks",
      target: { kind: "new", name: "target-swarm", workspace: "target-ws" },
      members: [{ memberId: "coder-a" }],
    }, h.ctx);
    expect(preview.conflicts).toEqual([]);
    expect(preview.roles[0]?.promptPaths).toEqual([`${collideDir}/programmer.md`, `${collideDir}/programmer.2.md`]);
    expect(preview.roles[0]?.role.promptFiles).toEqual([`${collideDir}/programmer.md`, `${collideDir}/programmer.2.md`]);

    await confirmMemberMigration({
      workspaceId: "wks", target: { kind: "new", name: "target-swarm", workspace: "target-ws" },
      members: [{ memberId: "coder-a" }], migrationId: preview.migrationId, previewHash: preview.previewHash!,
    }, h.ctx);

    expect(existsSync(join(h.f.root, "roles"))).toBe(false);
    expect(await readFile(join(h.f.root, `${collideDir}/programmer.md`), "utf8")).toBe("Programmer part 1.\n");
    expect(await readFile(join(h.f.root, `${collideDir}/programmer.2.md`), "utf8")).toBe("Programmer part 2.\n");
    const newFiles = (await walkRelativeFiles(h.f.root)).filter(file => !beforeFiles.has(file));
    expect(newFiles.every(file => file.startsWith(".agents/"))).toBe(true);
  });

  it("preflights promotion collisions, preserves existing roles/... YAML references, and never moves user files", async () => {
    const h = await setupProject({ rootRolesRef: true });
    await h.approveGenerated("reviewer", "rev-1", "Promote without moving roles.");

    // Promotion destination collision is preflighted and listed.
    const dest = `${teamPromptsDirectory(h.team.id)}/reviewer.md`;
    await mkdir(dirname(join(h.f.root, dest)), { recursive: true });
    await writeFile(join(h.f.root, dest), "Existing custom prompt\n");
    await expect(previewMemberPromotion({ workspaceId: "wks", members: [{ memberId: "rev-1" }] }, h.ctx))
      .rejects.toThrow(dest);
    await rm(join(h.f.root, dest));

    // Existing roles/legacy-programmer.md still reads and stays untouched at original path on promote and migrate.
    const read = await readResearch({ workspaceId: "wks" }, h.ctx);
    expect(read.errors).toEqual([]);
    expect(read.team?.roles.find(r => r.id === "programmer")?.promptFiles).toEqual(["roles/legacy-programmer.md"]);

    const migPreview = await previewMemberMigration({
      workspaceId: "wks",
      target: { kind: "new", name: "clean-target", workspace: "clean-ws" },
      members: [{ memberId: "coder-a" }],
    }, h.ctx);
    await confirmMemberMigration({
      workspaceId: "wks", target: { kind: "new", name: "clean-target", workspace: "clean-ws" },
      members: [{ memberId: "coder-a" }], migrationId: migPreview.migrationId, previewHash: migPreview.previewHash!,
    }, h.ctx);

    expect(await readFile(join(h.f.root, "roles/legacy-programmer.md"), "utf8")).toBe("Programmer part 1.\n");
    expect(await readFile(join(h.f.root, `${teamPromptsDirectory("clean-target")}/programmer.md`), "utf8")).toBe("Programmer part 1.\n");
  });

  it("handles interrupted legacy migration receipts: blocks missing/mismatched root files, resumes matched files, and supports strict cancel", async () => {
    const h = await setupProject();
    const store = await projectMigrationStore(h.f.root, h.f.projects[0]!.id, true);
    if (!store) throw new Error("migration store missing");
    const sourceText = await readFile(join(h.f.root, h.file), "utf8");
    const targetFile = ".agents/swarms/legacy-target.yaml";
    const migrationId = randomUUID();
    const legacyDest = "roles/legacy-target/programmer.md";
    const promptBody = "Programmer part 1.\n";

    const nextSourceYaml = serializeTeamConfig(h.file, {
      ...h.team,
      members: h.team.members.filter(m => m.id !== "coder-a"),
    });
    const nextTargetYaml = serializeTeamConfig(targetFile, {
      ...h.team, id: "legacy-target", workspace: "legacy-ws", orchestratorMemberId: "coder-a",
      roles: [{ id: "programmer", name: "Programmer", promptFiles: [legacyDest] }],
      members: [{ id: "coder-a", roleId: "programmer", launchSnapshot: { provider: "test", model: "m" } }],
    });
    const previewHash = "a".repeat(64);

    const makeRecord = (id: string, hash: string): MigrationRecord => ({
      projectId: h.f.projects[0]!.id,
      sourceTeamId: h.team.id,
      request: {
        workspaceId: "wks",
        target: { kind: "new", name: "legacy-target", workspace: "legacy-ws" },
        members: [{ memberId: "coder-a" }],
        migrationId: id,
        previewHash,
      },
      preview: {
        migrationId: id,
        previewHash,
        sourceMembersRemoved: ["coder-a"],
        sourceRolesRemoved: [],
        target: { teamId: "legacy-target", file: targetFile, workspace: "legacy-ws", workspaceId: null },
        preselectedOrchestrator: true,
        orchestratorMemberId: "coder-a",
        roles: [{
          sourceRoleId: "programmer",
          role: { id: "programmer", name: "Programmer", promptFiles: [legacyDest] },
          promptPaths: [legacyDest],
          missingRecipients: [],
          allowedRecipients: [],
        }],
        sourceScopeChanges: [],
        items: [{ sourceMemberId: "coder-a", member: { id: "coder-a", roleId: "programmer", launchSnapshot: { provider: "test", model: "m" } } }],
        archives: [],
        conflicts: [],
      },
      source: { file: h.file, before: migrationHash(sourceText), after: migrationHash(nextSourceYaml), text: nextSourceYaml },
      target: { file: targetFile, before: null, after: migrationHash(nextTargetYaml), text: nextTargetYaml },
      prompts: [{ from: "prompts/programmer.md", to: legacyDest, hash }],
      generatedExits: [],
    });

    // 1. Missing root prompt lists conflict and rejects confirm before writing anything; cancel succeeds cleanly.
    const recCancel = makeRecord(migrationId, migrationHash(promptBody));
    await writeMigration(store, recCancel);
    const listed1 = await memberMigrationTargets({ workspaceId: "wks" }, h.ctx);
    expect(listed1.pending[0]).toMatchObject({ legacyPromptConflicts: [legacyDest], canCancel: true });
    await expect(confirmMemberMigration({
      workspaceId: "wks", target: recCancel.request.target, members: recCancel.request.members,
      migrationId, previewHash: recCancel.request.previewHash,
    }, h.ctx)).rejects.toThrow(legacyDest);
    expect(existsSync(join(h.f.root, targetFile))).toBe(false);
    expect(existsSync(join(h.f.root, legacyDest))).toBe(false);

    await cancelLegacyMemberMigration({ workspaceId: "wks", migrationId, previewHash: recCancel.request.previewHash }, h.ctx);
    expect((await memberMigrationTargets({ workspaceId: "wks" }, h.ctx)).pending).toEqual([]);
    await expect(confirmMemberMigration({
      workspaceId: "wks", target: recCancel.request.target, members: recCancel.request.members,
      migrationId, previewHash: recCancel.request.previewHash,
    }, h.ctx)).rejects.toThrow(/cancelled/i);

    // 2. When a publication step already started, canCancel=false and cancel rejects; verified matching root file permits resume.
    const idResume = randomUUID();
    const recResume = makeRecord(idResume, migrationHash(promptBody));
    await writeMigration(store, recResume);
    await markMigration(store, idResume, "workspace", "wks-legacy");
    const listed2 = await memberMigrationTargets({ workspaceId: "wks" }, h.ctx);
    expect(listed2.pending[0]).toMatchObject({ legacyPromptConflicts: [legacyDest], canCancel: false });
    await expect(cancelLegacyMemberMigration({ workspaceId: "wks", migrationId: idResume, previewHash: recResume.request.previewHash }, h.ctx))
      .rejects.toThrow(/cannot be cancelled|Only an interrupted legacy move/i);

    // Mismatched hash root file still blocks resume with conflict listed; verified matching root file permits resume.
    await mkdir(dirname(join(h.f.root, legacyDest)), { recursive: true });
    await writeFile(join(h.f.root, legacyDest), "Tampered root prompt\n");
    expect((await memberMigrationTargets({ workspaceId: "wks" }, h.ctx)).pending[0]?.legacyPromptConflicts).toEqual([legacyDest]);
    await expect(confirmMemberMigration({
      workspaceId: "wks", target: recResume.request.target, members: recResume.request.members,
      migrationId: idResume, previewHash: recResume.request.previewHash,
    }, h.ctx)).rejects.toThrow(legacyDest);

    await writeFile(join(h.f.root, legacyDest), promptBody);
    expect((await memberMigrationTargets({ workspaceId: "wks" }, h.ctx)).pending[0]?.legacyPromptConflicts).toBeUndefined();
    const resumed = await confirmMemberMigration({
      workspaceId: "wks", target: recResume.request.target, members: recResume.request.members,
      migrationId: idResume, previewHash: recResume.request.previewHash,
    }, h.ctx);
    expect(resumed.target.teamId).toBe("legacy-target");
    expect(await readFile(join(h.f.root, legacyDest), "utf8")).toBe(promptBody);
  });

  it("keeps package migration prompts inside the package directory and balances legacy migration cancel UI/locales", async () => {
    const pkgDir = ".agents/swarms/pkg-dest";
    const h = await setupProject();
    await mkdir(join(h.f.root, `${pkgDir}/prompts`), { recursive: true });
    await writeFile(join(h.f.root, `${pkgDir}/prompts/lead.md`), "Pkg lead.\n");
    const pkgTeam = {
      version: 2 as const,
      id: "pkg-dest",
      workspace: "pkg-dest-ws",
      goal: "",
      commonPromptFiles: [],
      orchestratorMemberId: "pkg-lead",
      roles: [{ id: "pkg-role", name: "Pkg Role", promptFiles: ["prompts/lead.md"] }],
      members: [{ id: "pkg-lead", roleId: "pkg-role", launchSnapshot: { provider: "test", model: "m" } }],
    };
    await writeFile(join(h.f.root, `${pkgDir}/swarm.yaml`), serializeTeamConfig(`${pkgDir}/swarm.yaml`, pkgTeam));
    h.f.addWorkspace({ id: "wks-pkg", title: "pkg-dest-ws" });
    await applyResearch({ workspaceId: "wks-pkg", team: pkgTeam, bindings: {} }, h.ctx);

    const beforeFiles = new Set(await walkRelativeFiles(h.f.root));
    const preview = await previewMemberMigration({
      workspaceId: "wks", target: { kind: "existing", teamId: "pkg-dest" }, members: [{ memberId: "coder-a" }],
    }, h.ctx);
    expect(preview.roles[0]?.role.promptFiles).toEqual(["prompts/programmer.md"]);
    expect(preview.roles[0]?.promptPaths).toEqual([`${pkgDir}/prompts/programmer.md`]);
    await confirmMemberMigration({
      workspaceId: "wks", target: { kind: "existing", teamId: "pkg-dest" },
      members: [{ memberId: "coder-a" }], migrationId: preview.migrationId, previewHash: preview.previewHash!,
    }, h.ctx);
    expect(existsSync(join(h.f.root, "roles"))).toBe(false);
    const newFiles = (await walkRelativeFiles(h.f.root)).filter(file => !beforeFiles.has(file));
    expect(newFiles.every(file => file.startsWith(`${pkgDir}/`))).toBe(true);

    const migUi = readFileSync(resolve(__dirname, "../client/MemberMigration.tsx"), "utf8");
    expect(migUi).toContain("researchMigrationCancelRpc");
    expect(migUi).toContain("legacyCancelNote");
    expect(migUi).toContain("legacyRestoreNote");
    for (const [code, res] of Object.entries({ ko, ja, zh })) {
      expect(Object.keys(res.migration).sort(), code).toEqual(Object.keys(en.migration).sort());
    }
  });
});
