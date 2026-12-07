import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it, vi } from "vitest";
import { extractGitTeam, fetchGitSnapshot, readGitSnapshot } from "../server/git-source";
import { cleanupGitImports, compareResearchGit, fetchResearchGit } from "../server/git-team";
import { applyResearch, exportResearch, loadResearch, readResearch } from "../server/research-team";
import { parseTeamConfig, serializeTeamConfig } from "../server/team-config";
import { deleteTeam, previewTeamDelete, projectTeams, projectTeamsList, reconnectTeam, restoreTeam } from "../server/team-directory";
import { en, ja, ko, zh } from "../shared/messages";
import { CONFIG_LABEL, MEMBER_LABEL, packageRelativePath, type ResearchTeam } from "../shared/research-team";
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

function packageTeam(overrides: Partial<ResearchTeam> = {}): ResearchTeam {
  const base = teamFixture();
  return {
    ...base,
    id: "pkg-team",
    workspace: "research",
    commonPromptFiles: ["common/shared.md"],
    roles: [
      { id: "anchor", name: "Anchor", promptFiles: ["roles/anchor.md"] },
      { id: "programmer", name: "Programmer", promptFiles: ["roles/programmer.md"] },
    ],
    recordFiles: ["notes/state.md"],
    ...overrides,
  };
}

async function seedPackage(f: ServerFixture, pkgDir = ".agents/swarms/pkg", fileName = "swarm.yaml", team = packageTeam(), comment = "# Package comment\n") {
  const file = `${pkgDir}/${fileName}`;
  const isJson = fileName.endsWith(".json");
  await put(f.root, file, (isJson ? "" : comment) + serializeTeamConfig(file, team));
  await put(f.root, `${pkgDir}/common/shared.md`, "Package common prompt\n");
  await put(f.root, `${pkgDir}/roles/anchor.md`, "Package anchor prompt\n");
  await put(f.root, `${pkgDir}/roles/programmer.md`, "Package programmer prompt\n");
  await put(f.root, `${pkgDir}/notes/state.md`, "# Package notes\n");
  return file;
}

describe("TASK-013 1. Swarm package discovery and uniqueness", () => {
  it.each(["swarm.yaml", "swarm.yml", "swarm.json"])("discovers .agents/swarms/<name>/%s alongside flat and legacy layouts", async name => {
    const f = await createServerFixture();
    fixtures.push(f);
    const pkgFile = await seedPackage(f, ".agents/swarms/alpha", name);
    await put(f.root, ".agents/swarms/flat.yaml", serializeTeamConfig("flat.yaml", { ...teamFixture(), id: "flat-id", workspace: "flat-wks" }));
    await put(f.root, ".agents/teams/legacy.yaml", serializeTeamConfig("legacy.yaml", { ...teamFixture(), id: "legacy-id", workspace: "legacy-wks" }));
    // Non-package and v1 files inside package dirs are ignored.
    await put(f.root, ".agents/swarms/alpha/extra.yaml", "not: a-package-root\n");
    await put(f.root, ".agents/swarms/v1pkg/swarm.json", JSON.stringify({
      version: 1, goal: "Old", orchestrator: { workspace: "old", provider: "test", model: "m" }, roles: [],
    }));

    const listing = await projectTeams({ id: "prj_1", name: "Demo", root: f.root });
    expect(listing.errors).toEqual([]);
    expect(listing.teams.map(entry => entry.file).sort()).toEqual([
      pkgFile,
      ".agents/swarms/flat.yaml",
      ".agents/teams/legacy.yaml",
    ].sort());

    const listed = await projectTeamsList({}, f.ctx);
    expect(listed[0]?.teams.map(entry => entry.file).sort()).toEqual([
      pkgFile,
      ".agents/swarms/flat.yaml",
      ".agents/teams/legacy.yaml",
    ].sort());

    const read = await readResearch({ workspaceId: "wks" }, f.ctx);
    expect(read.file).toBe(pkgFile);
    expect(read.team?.id).toBe("pkg-team");
  });

  it("enforces Team ID and Workspace uniqueness across packages, flat swarm files, and legacy files", async () => {
    const f = await createServerFixture();
    fixtures.push(f);
    await seedPackage(f, ".agents/swarms/pkg-a", "swarm.yaml", packageTeam({ id: "SharedPkg", workspace: "wks-a" }));
    await put(f.root, ".agents/swarms/flat.yaml", serializeTeamConfig("flat.yaml", { ...teamFixture(), id: "sharedpkg", workspace: "wks-b" }));

    const idClash = await projectTeams({ id: "prj_1", name: "Demo", root: f.root });
    expect(idClash.errors.some(error => error.includes(".agents/swarms/pkg-a/swarm.yaml") && error.includes(".agents/swarms/flat.yaml") && /duplicate swarm ID/i.test(error))).toBe(true);

    await put(f.root, ".agents/swarms/flat.yaml", serializeTeamConfig("flat.yaml", { ...teamFixture(), id: "other-id", workspace: "WKS-A" }));
    const wksClash = await projectTeams({ id: "prj_1", name: "Demo", root: f.root });
    expect(wksClash.errors.some(error => error.includes(".agents/swarms/pkg-a/swarm.yaml") && error.includes(".agents/swarms/flat.yaml") && /workspace/i.test(error))).toBe(true);
  });

  it("isolates a broken package config from healthy teams", async () => {
    const f = await createServerFixture();
    fixtures.push(f);
    const pkgFile = await seedPackage(f);
    await put(f.root, ".agents/swarms/broken/swarm.yaml", "id: [\n");

    const read = await readResearch({ workspaceId: "wks" }, f.ctx);
    expect(read.file).toBe(pkgFile);
    expect(read.team?.id).toBe("pkg-team");
    expect(read.errors.some(error => error.includes(".agents/swarms/broken/swarm.yaml"))).toBe(true);
  });
});

describe("TASK-013 2. Package-relative path resolution and confinement", () => {
  it("resolves package-relative prompts for prompts, fingerprints, and missing-prompt validation", async () => {
    const f = await createServerFixture();
    fixtures.push(f);
    const pkgFile = await seedPackage(f);
    const team = packageTeam();

    await applyResearch({ workspaceId: "wks", team, bindings: {} }, f.ctx);
    expect(f.creates).toHaveLength(3);
    expect(String(f.creates[0]?.config.systemPrompt)).toContain("Package common prompt");
    expect(String(f.creates[0]?.config.systemPrompt)).toContain("Package anchor prompt");
    expect(String(f.creates[1]?.config.systemPrompt)).toContain("Package programmer prompt");

    const read = await readResearch({ workspaceId: "wks" }, f.ctx);
    expect(read.errors).toEqual([]);
    expect(read.members.every(member => !member.pending)).toBe(true);
    const lead = f.agents.find(agent => agent.labels[MEMBER_LABEL] === "lead")!;
    expect(lead.labels[CONFIG_LABEL]).toHaveLength(64);

    // Changing a package-relative prompt marks affected members pending.
    await put(f.root, ".agents/swarms/pkg/roles/programmer.md", "Updated programmer prompt\n");
    const afterEdit = await readResearch({ workspaceId: "wks" }, f.ctx);
    expect(afterEdit.members.map(member => member.pending)).toEqual([false, true, true]);

    // Missing package-relative prompt fails Apply.
    await put(f.root, pkgFile, serializeTeamConfig(pkgFile, packageTeam({ commonPromptFiles: ["common/missing.md"] })));
    await expect(applyResearch({ workspaceId: "wks", team: packageTeam({ commonPromptFiles: ["common/missing.md"] }), bindings: {} }, f.ctx)).rejects.toThrow();
  });

  it("rejects package-relative path escapes and symlinks leaving the package directory", async () => {
    const f = await createServerFixture();
    fixtures.push(f);
    await put(f.root, "prompts/outside.md", "Outside package\n");
    await seedPackage(f);

    const escaped = packageTeam({ commonPromptFiles: ["../outside.md"] });
    await expect(applyResearch({ workspaceId: "wks", team: escaped, bindings: {} }, f.ctx)).rejects.toThrow();

    const nestedEscape = packageTeam({
      roles: [
        { id: "anchor", name: "Anchor", promptFiles: ["roles/../../../prompts/common.md"] },
        { id: "programmer", name: "Programmer", promptFiles: ["roles/programmer.md"] },
      ],
    });
    await expect(applyResearch({ workspaceId: "wks", team: nestedEscape, bindings: {} }, f.ctx)).rejects.toThrow();

    await symlink(join(f.root, "prompts/common.md"), join(f.root, ".agents/swarms/pkg/common/link.md"));
    const linked = packageTeam({ commonPromptFiles: ["common/link.md"] });
    await expect(applyResearch({ workspaceId: "wks", team: linked, bindings: {} }, f.ctx)).rejects.toThrow();
  });

  it("interprets storage-like paths package-relative and never reads real storage files", async () => {
    const f = await createServerFixture();
    fixtures.push(f);
    await seedPackage(f);
    await put(f.root, ".agents/paseo-agent-swarm/pkg-team/prompts/common.md", "REAL STORAGE SECRET\n");
    await put(f.root, ".agents/paseo-agent-swarm/pkg-team/PROJECT_STATE.md", "REAL STATE SECRET\n");

    const storageLike = packageTeam({
      commonPromptFiles: [".agents/paseo-agent-swarm/pkg-team/prompts/common.md"],
      recordFiles: [".agents/paseo-agent-swarm/pkg-team/PROJECT_STATE.md"],
    });
    // Missing inside package dir -> rejected even though real storage file exists at Project root.
    await expect(applyResearch({ workspaceId: "wks", team: storageLike, bindings: {} }, f.ctx)).rejects.toThrow();
    expect(f.creates).toEqual([]);

    // Creating inside the package dir resolves to the package copy, never the real storage file.
    await put(f.root, ".agents/swarms/pkg/.agents/paseo-agent-swarm/pkg-team/prompts/common.md", "PACKAGE COPY\n");
    await applyResearch({ workspaceId: "wks", team: storageLike, bindings: {} }, f.ctx);
    expect(String(f.creates[0]?.config.systemPrompt)).toContain("PACKAGE COPY");
    expect(String(f.creates[0]?.config.systemPrompt)).not.toContain("REAL STORAGE SECRET");
  });
});

describe("TASK-013 4. Picker package-relative conversion and rejection", () => {
  it("converts paths inside the package to package-relative and rejects outside paths", () => {
    const pkg = ".agents/swarms/pkg";
    expect(packageRelativePath(pkg, ".agents/swarms/pkg/roles/anchor.md")).toBe("roles/anchor.md");
    expect(packageRelativePath(pkg, ".agents/swarms/pkg/roles/../common/shared.md")).toBe("common/shared.md");

    for (const outside of [
      "prompts/common.md",
      ".agents/swarms/pkg-extra/roles/anchor.md",
      ".agents/swarms/other/roles/anchor.md",
      "../outside.md",
      ".agents/paseo-agent-swarm/pkg-team/prompts/common.md",
    ]) {
      expect(packageRelativePath(pkg, outside)).toBeUndefined();
    }

    for (const resource of [en, ko, ja, zh]) {
      expect(resource.swarmPackage.hint.trim().length).toBeGreaterThan(0);
      expect(resource.swarmPackage.outside.trim().length).toBeGreaterThan(0);
    }
  });
});

describe("TASK-013 3. Apply, Load, Reconnect, Restore preserve package path, format, comments, and relative paths", () => {
  it.each(["swarm.yaml", "swarm.yml", "swarm.json"])("writes back to the same %s package file on Apply and Workspace Load", async name => {
    const f = await createServerFixture();
    fixtures.push(f);
    const pkgFile = await seedPackage(f, ".agents/swarms/pkg", name);
    const isJson = name.endsWith(".json");
    const updated = packageTeam({ goal: "Applied goal" });

    const applied = await applyResearch({ workspaceId: "wks", team: updated, bindings: {} }, f.ctx);
    expect(applied.file).toBe(join(f.root, pkgFile));
    const afterApply = await readFile(applied.file, "utf8");
    if (!isJson) expect(afterApply).toContain("# Package comment");
    expect((parseTeamConfig(pkgFile, afterApply) as ResearchTeam).commonPromptFiles).toEqual(["common/shared.md"]);
    expect((parseTeamConfig(pkgFile, afterApply) as ResearchTeam).goal).toBe("Applied goal");

    const incoming = packageTeam({ id: "other-id", workspace: "other-wks", goal: "Loaded goal" });
    await put(f.root, "incoming.yaml", "# Incoming comment\n" + serializeTeamConfig("incoming.yaml", incoming));
    const loaded = await loadResearch({ workspaceId: "wks", path: "incoming.yaml" }, f.ctx);
    expect(loaded.file).toBe(join(f.root, pkgFile));
    const afterLoad = await readFile(loaded.file, "utf8");
    const parsedLoad = parseTeamConfig(pkgFile, afterLoad) as ResearchTeam;
    expect(parsedLoad.id).toBe("pkg-team");
    expect(parsedLoad.workspace).toBe("research");
    expect(parsedLoad.goal).toBe("Loaded goal");
    expect(parsedLoad.commonPromptFiles).toEqual(["common/shared.md"]);
    if (isJson) expect(() => JSON.parse(afterLoad)).not.toThrow();

    f.addWorkspace({ id: "wks_2", projectId: "prj_1", title: "reconnected" });
    const reconnected = await reconnectTeam({ projectId: "prj_1", file: pkgFile, workspaceId: "wks_2" }, f.ctx);
    expect(reconnected).toEqual({ ok: true, files: [pkgFile] });
    const restored = await restoreTeam({ projectId: "prj_1", file: pkgFile }, f.ctx);
    expect(restored.file).toBe(join(f.root, pkgFile));
  });
});

describe("TASK-013 5. Export rejection and Destroy scope for Swarm packages", () => {
  it("rejects Export of a package team with a clear error", async () => {
    const f = await createServerFixture();
    fixtures.push(f);
    await seedPackage(f);
    await expect(exportResearch({ workspaceId: "wks", path: "exports/out.yaml", overwrite: true }, f.ctx)).rejects.toThrow(/package/i);
    expect(existsSync(join(f.root, "exports/out.yaml"))).toBe(false);
  });

  it("Destroy removes only swarm.yaml (plus storage/runtime) and lists package directory and direct entries as remaining", async () => {
    const f = await createServerFixture();
    fixtures.push(f);
    const pkgFile = await seedPackage(f);
    await put(f.root, ".agents/swarms/pkg/README.md", "Unreferenced package readme\n");
    await applyResearch({ workspaceId: "wks", team: packageTeam(), bindings: {} }, f.ctx);

    const preview = await previewTeamDelete({ projectId: "prj_1", file: pkgFile }, f.ctx);
    expect(preview.configPaths).toContain(pkgFile);
    expect(preview.configPaths).not.toContain(".agents/swarms/pkg/common/shared.md");
    // Per #54: package directory and its direct entries other than swarm.yaml are listed as remaining (not recursive), and externalPaths stays empty.
    expect(preview.externalPaths).toEqual([]);
    expect(preview.remainingPackagePaths).toEqual([
      ".agents/swarms/pkg",
      ".agents/swarms/pkg/README.md",
      ".agents/swarms/pkg/common",
      ".agents/swarms/pkg/notes",
      ".agents/swarms/pkg/roles",
    ]);

    const deleted = await deleteTeam({ projectId: "prj_1", file: pkgFile, keepRecords: false }, f.ctx);
    expect(deleted.files).toEqual([pkgFile]);
    expect(existsSync(join(f.root, pkgFile))).toBe(false);
    expect(existsSync(join(f.root, ".agents/paseo-agent-swarm/pkg-team"))).toBe(false);
    expect(existsSync(join(f.root, ".agents/.runtime/paseo-agent-swarm/pkg-team.json"))).toBe(false);
    // Other package files remain intact.
    for (const kept of [
      ".agents/swarms/pkg/README.md",
      ".agents/swarms/pkg/common/shared.md",
      ".agents/swarms/pkg/roles/anchor.md",
      ".agents/swarms/pkg/roles/programmer.md",
      ".agents/swarms/pkg/notes/state.md",
    ]) {
      expect(existsSync(join(f.root, kept))).toBe(true);
    }
  });

  it("rejects Git import from or into a Swarm package", async () => {
    const repo = await realpath(await mkdtemp(join(tmpdir(), "pkg-git-src-")));
    extraDirs.push(repo);
    await exec("git", ["init", "-q", "--template=", repo]);
    await put(repo, "swarm.yaml", serializeTeamConfig("swarm.yaml", teamFixture()));
    await put(repo, ".agents/swarms/remote/swarm.yaml", serializeTeamConfig("swarm.yaml", packageTeam()));
    for (const path of ["prompts/common.md", "prompts/anchor.md", "prompts/programmer.md"]) {
      await put(repo, path, `Repo ${path}\n`);
    }
    await exec("git", ["-C", repo, "add", "."]);
    await exec("git", ["-C", repo, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "-c", "commit.gpgsign=false", "commit", "-qm", "pkg"]);
    const snapshot = await readGitSnapshot(join(repo, ".git"), "HEAD");
    vi.mocked(fetchGitSnapshot).mockResolvedValue(snapshot);

    await expect(extractGitTeam(snapshot, ".agents/swarms/remote/swarm.yaml")).rejects.toThrow(/package/i);

    const f = await createServerFixture();
    fixtures.push(f);
    await seedPackage(f);
    const fetched = await fetchResearchGit({ workspaceId: "wks", repository: "https://example.com/pkg.git", ref: "HEAD" }, f.ctx);
    await expect(compareResearchGit({ workspaceId: "wks", sourceId: fetched.sourceId, configFile: ".agents/swarms/remote/swarm.yaml" }, f.ctx)).rejects.toThrow(/package/i);
    await expect(compareResearchGit({ workspaceId: "wks", sourceId: fetched.sourceId, configFile: "swarm.yaml" }, f.ctx)).rejects.toThrow(/package/i);
  });
});
