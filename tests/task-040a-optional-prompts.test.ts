import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it, vi } from "vitest";
import { parse } from "yaml";
import { renameEditorTeam, createTeamEditorDraft, serializeTeamEditorDraft, updateEditorRole } from "../client/team-editor-draft";
import { extractGitTeam, fetchGitSnapshot, readGitSnapshot, storedPromptPath } from "../server/git-source";
import { cleanupGitImports, compareResearchGit, fetchResearchGit, importResearchGit } from "../server/git-team";
import { applyResearch, compiled, exportResearch, loadResearch, readResearch } from "../server/research-team";
import { parseTeamConfig, serializeTeamConfig } from "../server/team-config";
import { deleteTeam, previewTeamDelete, projectTeams } from "../server/team-directory";
import { gitTeamChanges, mergeGitTeam } from "../shared/git-team";
import { en, ja, ko, zh } from "../shared/messages";
import {
  CONFIG_LABEL,
  memberPrompt,
  PackageResearchTeamSchema,
  ResearchRoleSchema,
  ResearchTeamSchema,
  type ResearchTeam,
} from "../shared/research-team";
import { LEGACY_TEAM_STORAGE_ROOT, TEAM_STORAGE_ROOT } from "../shared/team-storage";
import { teamFixture } from "./fixtures/research";
import { createServerFixture, type ServerFixture } from "./fixtures/team-server";

vi.mock("../server/git-source", async original => ({
  ...await original<typeof import("../server/git-source")>(),
  fetchGitSnapshot: vi.fn(),
}));

const exec = promisify(execFile);
const fixtures: ServerFixture[] = [];
const extraDirs: string[] = [];

afterEach(async () => {
  await cleanupGitImports();
  await Promise.all([
    ...fixtures.splice(0).map(fixture => fixture.cleanup()),
    ...extraDirs.splice(0).map(dir => rm(dir, { recursive: true, force: true })),
  ]);
  vi.clearAllMocks();
});

async function put(root: string, path: string, text: string) {
  await mkdir(join(root, dirname(path)), { recursive: true });
  await writeFile(join(root, path), text, "utf8");
}

async function tempDir(prefix: string) {
  const dir = await realpath(await mkdtemp(join(tmpdir(), prefix)));
  extraDirs.push(dir);
  return dir;
}

async function commitGit(root: string) {
  await exec("git", ["-C", root, "add", "."]);
  await exec("git", [
    "-C", root,
    "-c", "user.name=Test",
    "-c", "user.email=test@example.invalid",
    "-c", "commit.gpgsign=false",
    "-c", `core.hooksPath=${join(root, "no-hooks")}`,
    "commit", "-qm", "fixture",
  ]);
}

function emptyPromptTeam(overrides: Partial<ResearchTeam> = {}): ResearchTeam {
  return {
    version: 2,
    id: "empty-prompts",
    goal: "Run without prompt files",
    workspace: "research",
    commonPromptFiles: [],
    orchestratorMemberId: "lead",
    roles: [
      { id: "anchor", name: "Anchor", promptFiles: [] },
      { id: "worker", name: "Worker", promptFiles: [] },
    ],
    members: [
      { id: "lead", roleId: "anchor", launchSnapshot: { provider: "test", model: "m", modeId: "plan" } },
      { id: "helper", roleId: "worker", launchSnapshot: { provider: "other", model: "m" } },
    ],
    ...overrides,
  };
}

describe("TASK-040A 1 & 2. Schema, optional common/Role promptFiles, and path validation", () => {
  it("accepts empty and omitted promptFiles in ResearchRoleSchema, ResearchTeamSchema, and PackageResearchTeamSchema", () => {
    expect(ResearchRoleSchema.parse({ id: "anchor", name: "Anchor", promptFiles: [] }).promptFiles).toEqual([]);
    expect(ResearchRoleSchema.parse({ id: "anchor", name: "Anchor" }).promptFiles).toEqual([]);

    const base = emptyPromptTeam();
    const withOneEmpty = {
      ...base,
      roles: [
        { id: "anchor", name: "Anchor", promptFiles: [] },
        { id: "worker", name: "Worker", promptFiles: ["prompts/worker.md"] },
      ],
    };

    for (const schema of [ResearchTeamSchema, PackageResearchTeamSchema]) {
      expect(schema.parse(base).roles.every(role => role.promptFiles.length === 0)).toBe(true);
      expect(schema.parse(withOneEmpty).roles.map(role => role.promptFiles)).toEqual([[], ["prompts/worker.md"]]);

      const omitted = {
        version: 2,
        id: "omitted-prompts",
        workspace: "research",
        orchestratorMemberId: "lead",
        roles: [{ id: "anchor", name: "Anchor" }],
        members: [{ id: "lead", roleId: "anchor", launchSnapshot: { provider: "test", model: "m" } }],
      };
      const parsedOmitted = schema.parse(omitted);
      expect(parsedOmitted.commonPromptFiles).toEqual([]);
      expect(parsedOmitted.roles[0]?.promptFiles).toEqual([]);
    }
  });

  it.each([
    "",
    "   ",
    ".",
    "..",
    "../outside.md",
    "prompts/../../outside.md",
    "/abs/prompt.md",
    "C:\\abs\\prompt.md",
    "\\\\host\\share\\prompt.md",
    "prompts/",
    "prompts\\",
  ])("still rejects illegal non-empty path %j in commonPromptFiles and roles[].promptFiles", badPath => {
    const base = emptyPromptTeam();
    for (const schema of [ResearchTeamSchema, PackageResearchTeamSchema]) {
      expect(schema.safeParse({ ...base, commonPromptFiles: [badPath] }).success).toBe(false);
      expect(schema.safeParse({
        ...base,
        roles: [{ id: "anchor", name: "Anchor", promptFiles: [badPath] }, base.roles[1]!],
      }).success).toBe(false);
    }
  });

  it("still rejects record aliases, PROJECT_STATE.md, and foreign team storage paths", () => {
    const base = emptyPromptTeam({ recordFiles: ["./notes/state.md"] });
    for (const schema of [ResearchTeamSchema, PackageResearchTeamSchema]) {
      expect(schema.safeParse({
        ...base,
        roles: [{ id: "anchor", name: "Anchor", promptFiles: ["notes/../notes/state.md"] }, base.roles[1]!],
      }).success).toBe(false);
      expect(schema.safeParse({
        ...base,
        roles: [{ id: "anchor", name: "Anchor", promptFiles: ["templates/PROJECT_STATE.md"] }, base.roles[1]!],
      }).success).toBe(false);
    }

    expect(ResearchTeamSchema.safeParse({
      ...base,
      roles: [{ id: "anchor", name: "Anchor", promptFiles: [`${TEAM_STORAGE_ROOT}/other-team/prompts/anchor.md`] }, base.roles[1]!],
    }).success).toBe(false);
  });

  it("parses and discovers YAML and JSON configs with neither common nor Role prompt files", async () => {
    const f = await createServerFixture();
    fixtures.push(f);

    const yamlSource = [
      "version: 2",
      "id: no-prompts-yaml",
      "workspace: research",
      "orchestratorMemberId: lead",
      "roles:",
      "  - id: anchor",
      "    name: Anchor",
      "members:",
      "  - id: lead",
      "    roleId: anchor",
      "    launchSnapshot:",
      "      provider: test",
      "      model: m",
      "",
    ].join("\n");
    const jsonSource = JSON.stringify({
      version: 2,
      id: "no-prompts-json",
      workspace: "pkg-ws",
      orchestratorMemberId: "lead",
      roles: [{ id: "anchor", name: "Anchor", promptFiles: [] }],
      members: [{ id: "lead", roleId: "anchor", launchSnapshot: { provider: "test", model: "m" } }],
    });

    await put(f.root, ".agents/swarms/research.yaml", yamlSource);
    await put(f.root, ".agents/swarms/pkg/swarm.json", jsonSource);

    const listing = await projectTeams({ id: "prj_1", name: "Demo", root: f.root });
    expect(listing.errors).toEqual([]);
    expect(listing.teams).toHaveLength(2);
    expect(listing.teams.every(entry => entry.team.commonPromptFiles.length === 0)).toBe(true);
    expect(listing.teams.every(entry => entry.team.roles.every(role => role.promptFiles.length === 0))).toBe(true);

    const loaded = await readResearch({ workspaceId: "wks" }, f.ctx);
    expect(loaded.errors).toEqual([]);
    expect(loaded.team?.id).toBe("no-prompts-yaml");
    expect(loaded.team?.commonPromptFiles).toEqual([]);
    expect(loaded.team?.roles[0]?.promptFiles).toEqual([]);
  });
});

describe("TASK-040A 3. Prompt rendering and deterministic fingerprints for empty Roles", () => {
  it("renders shared swarm instructions without empty headings or extra separators", () => {
    const team = emptyPromptTeam();
    const lead = team.members[0]!;
    const renderedBothEmpty = memberPrompt(team, lead, ".agents/swarms/research.yaml", "", "");
    expect(renderedBothEmpty.startsWith("## Paseo swarm coordination")).toBe(true);
    expect(renderedBothEmpty).toContain("## Swarm storage environment");
    expect(renderedBothEmpty).toContain("Swarm: empty-prompts. Your member ID: lead. Your role: anchor.");
    expect(renderedBothEmpty).toContain("You are the Orchestrator.");
    expect(renderedBothEmpty).not.toMatch(/\n{3,}/);
    expect(renderedBothEmpty).not.toMatch(/^#+\s*$/m);

    const renderedCommonOnly = memberPrompt(team, lead, ".agents/swarms/research.yaml", "Common guidance", "");
    expect(renderedCommonOnly.startsWith("Common guidance\n\n## Paseo swarm coordination")).toBe(true);
    expect(renderedCommonOnly).not.toMatch(/\n{3,}/);
    expect(renderedCommonOnly).not.toMatch(/^#+\s*$/m);

    const renderedRoleOnly = memberPrompt(team, lead, ".agents/swarms/research.yaml", "", "Role guidance");
    expect(renderedRoleOnly.startsWith("Role guidance\n\n## Paseo swarm coordination")).toBe(true);
    expect(renderedRoleOnly).not.toMatch(/\n{3,}/);
    expect(renderedRoleOnly).not.toMatch(/^#+\s*$/m);

    const helper = team.members[1]!;
    const teamWithRecords: ResearchTeam = { ...team, recordFiles: ["notes/state.md"] };
    const renderedHelper = memberPrompt(teamWithRecords, helper, ".agents/swarms/research.yaml", "", "");
    expect(renderedHelper.startsWith("## Paseo swarm coordination")).toBe(true);
    expect(renderedHelper).toContain("Collaborate directly with other members.");
    expect(renderedHelper).toContain("## Shared swarm records");
    expect(renderedHelper).not.toMatch(/\n{3,}/);
    expect(renderedHelper).not.toMatch(/^#+\s*$/m);
  });

  it("computes deterministic fingerprints that change when prompt files are added or removed", async () => {
    const f = await createServerFixture();
    fixtures.push(f);
    const file = ".agents/swarms/research.yaml";
    const emptyTeam = emptyPromptTeam();

    const first = await compiled(f.root, emptyTeam, file);
    const second = await compiled(f.root, emptyTeam, file);
    expect(first.get("lead")?.fingerprint).toMatch(/^[0-9a-f]{64}$/);
    expect(first.get("lead")?.fingerprint).toBe(second.get("lead")?.fingerprint);
    expect(first.get("helper")?.fingerprint).toBe(second.get("helper")?.fingerprint);
    expect(first.get("lead")?.systemPrompt.startsWith("## Paseo swarm coordination")).toBe(true);
    expect(first.get("lead")?.systemPrompt).not.toMatch(/\n{3,}/);

    // Apply with empty prompts: idle sessions are created and readResearch marks none pending.
    await applyResearch({ workspaceId: "wks", team: emptyTeam, bindings: {} }, f.ctx);
    expect(f.creates).toHaveLength(2);
    expect(String(f.creates[0]?.config.systemPrompt).startsWith("## Paseo swarm coordination")).toBe(true);
    expect(String(f.creates[0]?.config.systemPrompt)).not.toMatch(/\n{3,}/);
    expect(f.agents.find(agent => agent.labels["paseo-agent-team.member"] === "lead")?.labels[CONFIG_LABEL]).toBe(first.get("lead")?.fingerprint);

    const afterApply = await readResearch({ workspaceId: "wks" }, f.ctx);
    expect(afterApply.errors).toEqual([]);
    expect(afterApply.members.map(member => member.pending)).toEqual([false, false]);

    // Adding a prompt file to the worker role changes only the worker member's fingerprint.
    await put(f.root, "prompts/worker-added.md", "Worker role specifics\n");
    const withWorkerPrompt: ResearchTeam = {
      ...emptyTeam,
      roles: [emptyTeam.roles[0]!, { ...emptyTeam.roles[1]!, promptFiles: ["prompts/worker-added.md"] }],
    };
    const withWorkerCompiled = await compiled(f.root, withWorkerPrompt, file);
    expect(withWorkerCompiled.get("lead")?.fingerprint).toBe(first.get("lead")?.fingerprint);
    expect(withWorkerCompiled.get("helper")?.fingerprint).not.toBe(first.get("helper")?.fingerprint);

    await put(f.root, file, serializeTeamConfig(file, withWorkerPrompt));
    const afterWorkerAdd = await readResearch({ workspaceId: "wks" }, f.ctx);
    expect(afterWorkerAdd.members.map(member => [member.id, member.pending])).toEqual([["lead", false], ["helper", true]]);

    // Adding a common prompt file changes all members' fingerprints.
    await put(f.root, "prompts/common-added.md", "Common team specifics\n");
    const withCommonPrompt: ResearchTeam = { ...withWorkerPrompt, commonPromptFiles: ["prompts/common-added.md"] };
    const withCommonCompiled = await compiled(f.root, withCommonPrompt, file);
    expect(withCommonCompiled.get("lead")?.fingerprint).not.toBe(first.get("lead")?.fingerprint);
    expect(withCommonCompiled.get("helper")?.fingerprint).not.toBe(withWorkerCompiled.get("helper")?.fingerprint);

    // Removing the added files restores the original fingerprints.
    const restored = await compiled(f.root, emptyTeam, file);
    expect(restored.get("lead")?.fingerprint).toBe(first.get("lead")?.fingerprint);
    expect(restored.get("helper")?.fingerprint).toBe(first.get("helper")?.fingerprint);
  });

  it("compiles and applies a swarm package whose Roles have no prompt files", async () => {
    const f = await createServerFixture();
    fixtures.push(f);
    const pkgFile = ".agents/swarms/pkg/swarm.yaml";
    const pkgTeam = emptyPromptTeam({ id: "pkg-empty" });
    await put(f.root, pkgFile, serializeTeamConfig(pkgFile, pkgTeam));

    await applyResearch({ workspaceId: "wks", team: pkgTeam, bindings: {} }, f.ctx);
    expect(f.creates).toHaveLength(2);
    expect(String(f.creates[0]?.config.systemPrompt).startsWith("## Paseo swarm coordination")).toBe(true);
    const read = await readResearch({ workspaceId: "wks" }, f.ctx);
    expect(read.errors).toEqual([]);
    expect(read.members.every(member => !member.pending)).toBe(true);
  });
});

describe("TASK-040A 4. Export, Load, Git import/compare, and prompt-import rewrite", () => {
  it("exports and reloads swarms with empty common and Role promptFiles across YAML and JSON", async () => {
    const f = await createServerFixture();
    fixtures.push(f);
    const team = emptyPromptTeam();
    await applyResearch({ workspaceId: "wks", team, bindings: {} }, f.ctx);

    const yamlExport = await exportResearch({ workspaceId: "wks", path: "exports/team.yaml", overwrite: false }, f.ctx);
    const jsonExport = await exportResearch({ workspaceId: "wks", path: "exports/team.json", overwrite: false }, f.ctx);
    expect(parse(await readFile(yamlExport.file, "utf8"))).toMatchObject({
      id: "empty-prompts",
      commonPromptFiles: [],
      roles: [
        { id: "anchor", promptFiles: [] },
        { id: "worker", promptFiles: [] },
      ],
    });
    expect(JSON.parse(await readFile(jsonExport.file, "utf8"))).toMatchObject({
      id: "empty-prompts",
      commonPromptFiles: [],
      roles: [
        { id: "anchor", promptFiles: [] },
        { id: "worker", promptFiles: [] },
      ],
    });

    // Load into Project draft and into Workspace (both flat and swarm package).
    const draftLoad = await loadResearch({ projectId: "prj_1", path: "exports/team.json" }, f.ctx);
    const draftTeam = PackageResearchTeamSchema.parse(draftLoad.team);
    expect(draftTeam.commonPromptFiles).toEqual([]);
    expect(draftTeam.roles.every(role => role.promptFiles.length === 0)).toBe(true);

    const wsLoad = await loadResearch({ workspaceId: "wks", path: "exports/team.json" }, f.ctx);
    const wsTeam = ResearchTeamSchema.parse(wsLoad.team);
    expect(wsTeam.commonPromptFiles).toEqual([]);
    expect(wsTeam.roles.every(role => role.promptFiles.length === 0)).toBe(true);

    // Load a YAML file that omits commonPromptFiles and roles[].promptFiles altogether.
    await put(f.root, "exports/omitted.yaml", [
      "version: 2",
      "id: omitted-load",
      "workspace: Other",
      "orchestratorMemberId: lead",
      "roles:",
      "  - id: anchor",
      "    name: Anchor",
      "members:",
      "  - id: lead",
      "    roleId: anchor",
      "    launchSnapshot:",
      "      provider: test",
      "      model: m",
      "",
    ].join("\n"));
    const omittedLoad = await loadResearch({ workspaceId: "wks", path: "exports/omitted.yaml" }, f.ctx);
    const omittedTeam = ResearchTeamSchema.parse(omittedLoad.team);
    expect(omittedTeam.commonPromptFiles).toEqual([]);
    expect(omittedTeam.roles[0]?.promptFiles).toEqual([]);

    f.addWorkspace({ id: "wks-pkg", title: "pkg-ws" });
    await put(f.root, ".agents/swarms/pkg/swarm.yaml", serializeTeamConfig("swarm.yaml", emptyPromptTeam({ id: "pkg-id", workspace: "pkg-ws" })));
    const pkgLoad = await loadResearch({ workspaceId: "wks-pkg", path: "exports/team.yaml" }, f.ctx);
    const pkgTeam = PackageResearchTeamSchema.parse(pkgLoad.team);
    expect(pkgTeam.id).toBe("pkg-id");
    expect(pkgTeam.roles.every(role => role.promptFiles.length === 0)).toBe(true);
  });

  it("extracts, compares, and imports Git swarms with empty Roles without throwing", async () => {
    const repo = await tempDir("git-empty-prompts-src-");
    const f = await createServerFixture();
    fixtures.push(f);

    await exec("git", ["init", "-q", "--template=", repo]);
    const remoteYaml = [
      "version: 2",
      "id: git-empty",
      "workspace: Remote",
      "goal: Git empty prompt swarm",
      "orchestratorMemberId: lead",
      "roles:",
      "  - id: anchor",
      "    name: Anchor",
      "  - id: worker",
      "    name: Worker",
      "    promptFiles: []",
      "members:",
      "  - id: lead",
      "    roleId: anchor",
      "    launchSnapshot:",
      "      provider: test",
      "      model: m",
      "  - id: helper",
      "    roleId: worker",
      "    launchSnapshot:",
      "      provider: other",
      "      model: m",
      "",
    ].join("\n");
    await put(repo, "team.yaml", remoteYaml);
    await commitGit(repo);

    const snapshot = await readGitSnapshot(join(repo, ".git"), "HEAD");
    const extracted = await extractGitTeam(snapshot, "team.yaml");
    expect(extracted.prompts.size).toBe(0);
    expect(extracted.team.commonPromptFiles).toEqual([]);
    expect(extracted.team.roles.map(role => role.promptFiles)).toEqual([[], []]);

    vi.mocked(fetchGitSnapshot).mockResolvedValue(snapshot);
    const fetched = await fetchResearchGit({ workspaceId: "wks", repository: "https://example.com/empty.git", ref: "HEAD" }, f.ctx);
    const plan = await compareResearchGit({ workspaceId: "wks", sourceId: fetched.sourceId, configFile: "team.yaml" }, f.ctx);
    expect(plan.changes.some(change => change.kind === "prompt")).toBe(false);

    const imported = await importResearchGit({
      workspaceId: "wks",
      planId: plan.planId,
      selected: plan.changes.map(change => change.id),
    }, f.ctx);
    const importedTeam = ResearchTeamSchema.parse(imported.team);
    expect(importedTeam.commonPromptFiles).toEqual([]);
    expect(importedTeam.roles.map(role => role.promptFiles)).toEqual([[], []]);
    expect(existsSync(join(f.root, ".agents/swarms/research.yaml"))).toBe(true);
    expect((await compareResearchGit({ workspaceId: "wks", sourceId: fetched.sourceId, configFile: "team.yaml" }, f.ctx)).changes).toEqual([]);

    // Also verify gitTeamChanges / mergeGitTeam when clearing an existing Role's prompts in an update.
    const localWithPrompt: ResearchTeam = {
      ...importedTeam,
      roles: [
        { id: "anchor", name: "Anchor", promptFiles: ["prompts/anchor.md"] },
        { id: "worker", name: "Worker", promptFiles: [] },
      ],
    };
    const changes = gitTeamChanges(localWithPrompt, importedTeam);
    expect(changes).toHaveLength(1);
    expect(changes[0]).toMatchObject({ kind: "role", key: "anchor", field: ["promptFiles"], status: "changed" });
    const merged = mergeGitTeam(localWithPrompt, importedTeam, changes, changes.map(change => change.id));
    expect(merged.roles[0]?.promptFiles).toEqual([]);

    // And compare/import on the server when local had a prompt file and remote clears it.
    await put(f.root, ".agents/swarms/research.yaml", serializeTeamConfig("research.yaml", localWithPrompt));
    const updatePlan = await compareResearchGit({ workspaceId: "wks", sourceId: fetched.sourceId, configFile: "team.yaml" }, f.ctx);
    const updated = await importResearchGit({
      workspaceId: "wks",
      planId: updatePlan.planId,
      selected: updatePlan.changes.map(change => change.id),
    }, f.ctx);
    expect(updated.team.roles[0]?.promptFiles).toEqual([]);

    // Mixed Git import: one empty Role and one prompt-backed Role (prompt-import rewrite keeps empty Role as []).
    const mixedRemote: ResearchTeam = {
      ...emptyPromptTeam({ id: "git-mixed", goal: "Mixed prompts" }),
      roles: [
        { id: "anchor", name: "Anchor", promptFiles: [] },
        { id: "worker", name: "Worker", promptFiles: ["prompts/worker.md"] },
      ],
    };
    await put(repo, "mixed.yaml", serializeTeamConfig("mixed.yaml", mixedRemote));
    await put(repo, "prompts/worker.md", "Worker prompt from Git\n");
    await commitGit(repo);
    vi.mocked(fetchGitSnapshot).mockResolvedValue(await readGitSnapshot(join(repo, ".git"), "HEAD"));
    const fetchedMixed = await fetchResearchGit({ workspaceId: "wks", repository: "https://example.com/mixed.git", ref: "HEAD" }, f.ctx);
    const mixedPlan = await compareResearchGit({ workspaceId: "wks", sourceId: fetchedMixed.sourceId, configFile: "mixed.yaml" }, f.ctx);
    const importedMixed = await importResearchGit({
      workspaceId: "wks",
      planId: mixedPlan.planId,
      selected: mixedPlan.changes.map(change => change.id),
    }, f.ctx);
    const importedMixedTeam = ResearchTeamSchema.parse(importedMixed.team);
    expect(importedMixedTeam.roles[0]?.promptFiles).toEqual([]);
    expect(importedMixedTeam.roles[1]?.promptFiles).toEqual([storedPromptPath(importedMixedTeam.id, "prompts/worker.md")]);
    expect(await readFile(join(f.root, importedMixedTeam.roles[1]!.promptFiles[0]!), "utf8")).toBe("Worker prompt from Git\n");
  });

  it("handles prompt-import rewrite, storage rename migration, and delete planning with empty Roles", async () => {
    // Editor draft prompt-import rewrite (renameEditorTeam / updateEditorRole)
    const oldId = "old-swarm", newId = "new-swarm";
    const draft = createTeamEditorDraft({
      ...emptyPromptTeam({ id: oldId }),
      roles: [
        { id: "anchor", name: "Anchor", promptFiles: [] },
        { id: "worker", name: "Worker", promptFiles: [`${TEAM_STORAGE_ROOT}/${oldId}/prompts/worker.md`] },
      ],
    }, {}, true, true);

    const renamed = renameEditorTeam(draft, newId);
    expect(renamed.commonPromptFiles).toEqual([]);
    expect(renamed.roles.map(role => role.promptFiles)).toEqual([
      [],
      [`${TEAM_STORAGE_ROOT}/${newId}/prompts/worker.md`],
    ]);
    const cleared = updateEditorRole(renamed, renamed.roles[1]!.rowKey, { promptFiles: [] });
    expect(serializeTeamEditorDraft(cleared).team.roles.map(role => role.promptFiles)).toEqual([[], []]);

    // Server rename migration with empty commonPromptFiles and an empty Role alongside a storage-backed Role.
    const f = await createServerFixture();
    fixtures.push(f);
    const saved = {
      ...emptyPromptTeam({ id: oldId }),
      roles: [
        { id: "anchor", name: "Anchor", promptFiles: [] },
        { id: "worker", name: "Worker", promptFiles: [`${LEGACY_TEAM_STORAGE_ROOT}/${oldId}/prompts/worker.md`] },
      ],
    };
    await put(f.root, ".agents/swarms/research.yaml", serializeTeamConfig("research.yaml", saved));
    await put(f.root, `${LEGACY_TEAM_STORAGE_ROOT}/${oldId}/prompts/worker.md`, "Migrated worker prompt\n");

    const renamedServerTeam = serializeTeamEditorDraft(renameEditorTeam(createTeamEditorDraft({
      ...saved,
      roles: [
        { id: "anchor", name: "Anchor", promptFiles: [] },
        { id: "worker", name: "Worker", promptFiles: [`${TEAM_STORAGE_ROOT}/${oldId}/prompts/worker.md`] },
      ],
    }, {}, true, true), newId)).team;
    // Also check real legacy->new rename on server:
    const applied = await applyResearch({
      workspaceId: "wks",
      team: {
        ...saved,
        id: newId,
        roles: [
          { id: "anchor", name: "Anchor", promptFiles: [] },
          { id: "worker", name: "Worker", promptFiles: [`${TEAM_STORAGE_ROOT}/${newId}/prompts/worker.md`] },
        ],
      },
      bindings: {},
    }, f.ctx);
    expect(applied.emptyPromptRoles).toEqual(["Anchor"]);
    expect(await readFile(join(f.root, `${TEAM_STORAGE_ROOT}/${newId}/prompts/worker.md`), "utf8")).toBe("Migrated worker prompt\n");
    expect(renamedServerTeam.roles[0]?.promptFiles).toEqual([]);

    // Delete preview and delete with empty Roles and empty commonPromptFiles.
    const preview = await previewTeamDelete({ projectId: "prj_1", file: ".agents/swarms/research.yaml" }, f.ctx);
    expect(preview.externalPaths).toEqual([]);
    const deleted = await deleteTeam({ projectId: "prj_1", file: ".agents/swarms/research.yaml", keepRecords: false }, f.ctx);
    expect(deleted.failures).toEqual([]);
    expect(deleted.fileFailures).toEqual([]);
  });
});

describe("TASK-040A 5. Non-blocking Apply and 4-language warning messages", () => {
  it("applies without blocking and returns emptyPromptRoles for Roles without prompt files", async () => {
    const f = await createServerFixture();
    fixtures.push(f);

    const mixedTeam = emptyPromptTeam({
      roles: [
        { id: "anchor", name: "Anchor", promptFiles: [] },
        { id: "worker", name: "Worker", promptFiles: ["prompts/programmer.md"] },
      ],
    });
    const mixedResult = await applyResearch({ workspaceId: "wks", team: mixedTeam, bindings: {} }, f.ctx);
    expect(mixedResult.emptyPromptRoles).toEqual(["Anchor"]);
    expect(f.creates).toHaveLength(2);

    // Updating the same swarm so all Roles have prompts clears emptyPromptRoles.
    const fullTeam = { ...teamFixture(), id: mixedTeam.id };
    const fullResult = await applyResearch({ workspaceId: "wks", team: fullTeam, bindings: {} }, f.ctx);
    expect(fullResult.emptyPromptRoles ?? []).toEqual([]);
  });

  it("defines the empty-role-prompts warning in en, ko, ja, and zh with matching {{role}} placeholder", () => {
    const resources = { en, ko, ja, zh };
    for (const [locale, resource] of Object.entries(resources)) {
      const value = resource.research.emptyRolePrompts;
      expect(typeof value, `${locale}.research.emptyRolePrompts`).toBe("string");
      expect(value.trim().length, `${locale}.research.emptyRolePrompts`).toBeGreaterThan(0);
      expect(value, `${locale}.research.emptyRolePrompts`).toContain("{{role}}");
    }
    for (const locale of ["ko", "ja", "zh"] as const) {
      expect(resources[locale].research.emptyRolePrompts).not.toBe(en.research.emptyRolePrompts);
    }
  });
});
