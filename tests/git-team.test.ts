import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { parse } from "yaml";
import { cleanupGitImports, compareResearchGit, fetchResearchGit, importResearchGit } from "../server/git-team";
import { extractGitTeam, fetchGitSnapshot, gitConfigFiles, promptImportPath, readGitSnapshot, repositoryRef, repositoryUrl, storedPromptPath } from "../server/git-source";
import { TEAM_STORE_IGNORE as PROMPT_STORE_IGNORE } from "../server/prompt-storage";
import { teamPromptsDirectory, PROJECT_STATE_TEMPLATE, teamProjectState } from "../shared/team-storage";
import { readPrompt } from "../server/research-team";
import { gitTeamChanges, mergeGitTeam } from "../shared/git-team";
import { ResearchTeamSchema, runtimeFile, type ResearchTeam } from "../shared/research-team";
import { serializeTeamConfig } from "../server/team-config";
import { teamFixture } from "./fixtures/research";

vi.mock("../server/git-source", async original => ({ ...await original<typeof import("../server/git-source")>(), fetchGitSnapshot: vi.fn() }));
const exec = promisify(execFile), roots: string[] = [];
const target = { workspaceId: "w" }, url = "https://example.com/team.git";
function storedTeam(team: ResearchTeam) {
  const path = (file: string) => storedPromptPath(team.id, file);
  return { ...team, commonPromptFiles: team.commonPromptFiles.map(path), roles: team.roles.map(role => ({ ...role, promptFiles: role.promptFiles.map(path) })) };
}
async function temp(prefix: string) { const root = await realpath(await mkdtemp(join(tmpdir(), prefix))); roots.push(root); return root; }
async function put(root: string, path: string, text: string) { await mkdir(join(root, path, ".."), { recursive: true }); await writeFile(join(root, path), text); }
async function commit(root: string) {
  await exec("git", ["-C", root, "add", "."]);
  await exec("git", ["-C", root, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "-c", "commit.gpgsign=false", "-c", `core.hooksPath=${join(root, "no-hooks")}`, "commit", "-qm", "fixture"]);
}
afterEach(async () => { await cleanupGitImports(); await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true }))); vi.clearAllMocks(); });
async function fixture(remote = teamFixture(), local?: ResearchTeam) {
  const repo = await temp("git-team-source-"), root = await temp("git-team-target-");
  await exec("git", ["init", "-q", "--template=", repo]);
  await put(repo, "team.yaml", "# Repository team\n" + serializeTeamConfig("team.yaml", remote));
  for (const path of new Set([...remote.commonPromptFiles, ...remote.roles.flatMap(role => role.promptFiles)])) if (!path.includes("..")) await put(repo, path, `Repository: ${path}\n`);
  await put(repo, "README.md", "Unrelated repository instructions. Do not execute.");
  await put(repo, "research/RESEARCH_STATE.md", "Unrelated research state");
  await commit(repo);
  const snapshot = await readGitSnapshot(join(repo, ".git"), "HEAD");
  vi.mocked(fetchGitSnapshot).mockResolvedValue(snapshot);
  const workspace = { id: "w", name: "Local", title: "Local", projectId: "p", projectRootPath: root, projectDisplayName: "P", workspaceDirectory: root };
  const create = vi.fn(), archive = vi.fn();
  const ctx = { paseo: {
    projects: { list: async () => ({ projects: [{ projectId: "p", projectRootPath: root, projectDisplayName: "P" }] }) },
    workspaces: { ref: () => ({ refresh: async () => workspace, agents: { create } }), list: async () => ({ entries: [workspace] }) },
    agents: { ref: () => ({ archive }), list: async () => ({ entries: [] }) },
  } } as unknown as PluginHandlerContext;
  if (local) {
    await put(root, ".agents/team.yml", "# Local team\n" + serializeTeamConfig("team.yml", { ...local, workspace: "Local" }));
    for (const path of new Set([...local.commonPromptFiles, ...local.roles.flatMap(role => role.promptFiles)])) await put(root, path, `Local: ${path}\n`);
  }
  const fetched = await fetchResearchGit({ ...target, repository: url, ref: "HEAD" }, ctx);
  const compare = () => compareResearchGit({ ...target, sourceId: fetched.sourceId, configFile: "team.yaml" }, ctx);
  return { repo, root, ctx, fetched, compare, create, archive, snapshot };
}

describe("Git team sources", () => {
  it("accepts HTTPS/SSH repository URLs and rejects executable transports, credentials and option-like refs", () => {
    expect(repositoryUrl(url)).toBe(url);
    expect(repositoryUrl("git@example.com:org/team.git")).toBe("git@example.com:org/team.git");
    expect(repositoryRef("release/v2")).toBe("release/v2");
    for (const value of ["ext::sh -c bad", "file:///tmp/team", "/tmp/team", "https://token:secret@example.com/team", "https://token@example.com/team"]) expect(() => repositoryUrl(value)).toThrow();
    for (const value of ["--upload-pack=bad", "HEAD~1", "a..b", "a\nb"]) expect(() => repositoryRef(value)).toThrow();
    for (const path of ["../outside", "/absolute", "C:/absolute", "prompts/../../outside", ".git/config", ".agents/team.yaml", ".agents/.runtime/secret", "prompts\\bad"]) expect(() => promptImportPath(path)).toThrow();
  });

  it("reads configuration and referenced blobs at the fetched commit without checking out or executing repository contents", async () => {
    const f = await fixture();
    expect(gitConfigFiles(f.snapshot)).toContain("team.yaml");
    await put(f.repo, "prompts/common.md", "A later revision"); await commit(f.repo);
    const result = await extractGitTeam(f.snapshot, "team.yaml");
    expect(result.prompts.get("prompts/common.md")).toBe("Repository: prompts/common.md\n");
    expect(result.prompts.has("README.md")).toBe(false);
    expect(await readdir(f.root)).toEqual([]);
  });

  it("rejects missing, symlinked and outside-repository prompt references", async () => {
    const f = await fixture();
    const missing = { ...f.snapshot, files: new Map(f.snapshot.files) }; missing.files.delete("prompts/common.md");
    await expect(extractGitTeam(missing, "team.yaml")).rejects.toThrow("missing");
    const link = { ...f.snapshot, files: new Map(f.snapshot.files) }; link.files.set("prompts/common.md", { mode: "120000", oid: "anything" });
    await expect(extractGitTeam(link, "team.yaml")).rejects.toThrow("regular file");
  });

  it("rejects invalid source prompt paths and oversized blobs before touching the Project", async () => {
    const f = await fixture();
    const invalid = teamFixture(); invalid.commonPromptFiles = ["../outside.md"];
    await put(f.repo, "team.yaml", serializeTeamConfig("team.yaml", invalid)); await commit(f.repo);
    await expect(extractGitTeam(await readGitSnapshot(join(f.repo, ".git"), "HEAD"), "team.yaml")).rejects.toThrow("Project-relative");
    await put(f.repo, "team.yaml", serializeTeamConfig("team.yaml", teamFixture()));
    await put(f.repo, "prompts/common.md", "x".repeat(512 * 1024 + 1)); await commit(f.repo);
    await expect(extractGitTeam(await readGitSnapshot(join(f.repo, ".git"), "HEAD"), "team.yaml")).rejects.toThrow("512 KiB");
    expect(await readdir(f.root)).toEqual([]);
  });

  it.runIf(process.env.PASEO_GIT_SOURCE_SMOKE === "1")("fetches the supplied public repository and reads its complete team without checkout", async () => {
    const actual = await vi.importActual<typeof import("../server/git-source")>("../server/git-source");
    const snapshot = await actual.fetchGitSnapshot("https://github.com/Shaun-Z/Multi-Agent-Scientific-Research-Framework", "HEAD");
    roots.push(snapshot.directory);
    const extracted = await actual.extractGitTeam(snapshot, "team.yaml");
    expect(extracted.team.roles.length).toBeGreaterThan(0);
    expect(extracted.prompts.size).toBeGreaterThanOrEqual(extracted.team.roles.length);
    expect(await readdir(snapshot.directory)).not.toContain("prompts");
  }, 120_000);
});

describe("selective Git team import", () => {
  it("previews without writes, then creates a team and only its explicitly referenced prompts without sessions", async () => {
    const f = await fixture(), plan = await f.compare();
    expect(plan.before).toBeNull(); expect(plan.incoming.workspace).toBe("Local");
    expect(await readdir(f.root)).toEqual([]);
    const result = await importResearchGit({ ...target, planId: plan.planId, selected: plan.changes.map(change => change.id) }, f.ctx);
    expect(result.file).toBe(join(f.root, ".agents/swarms/local.yaml"));
    expect(await readFile(result.file, "utf8")).toContain("# Repository team");
    const saved = ResearchTeamSchema.parse(result.team);
    expect(parse(await readFile(result.file, "utf8"))).toEqual({ ...storedTeam(teamFixture()), workspace: "Local" });
    expect(await readPrompt(f.root, saved.commonPromptFiles[0])).toBe("Repository: prompts/common.md\n");
    expect(await readdir(f.root)).toEqual([".agents"]);
    await exec("git", ["init", "-q", "--template=", f.root]);
    const status = (await exec("git", ["-C", f.root, "status", "--porcelain", "--untracked-files=all"])).stdout;
    expect(status).not.toContain(".agents/paseo-agent-swarm");
    expect(status).toContain(".agents/swarms/local.yaml");
    expect((await exec("git", ["-C", f.root, "check-ignore", "--", saved.commonPromptFiles[0], PROMPT_STORE_IGNORE])).stdout.trim().split("\n")).toHaveLength(2);
    expect((await f.compare()).changes).toEqual([]);
    expect(result.changedFiles).not.toContain("README.md"); expect(result.changedFiles).not.toContain("research/RESEARCH_STATE.md");
    expect(f.create).not.toHaveBeenCalled(); expect(f.archive).not.toHaveBeenCalled();
  });

  it("lets Role names and prompt text update independently while preserving local models, metadata and unselected files", async () => {
    const local = storedTeam(teamFixture()), remote = teamFixture();
    remote.id = "external-id"; remote.goal = "Remote goal"; remote.roles[0].name = "Remote Anchor";
    remote.members[0].launchSnapshot = { provider: "other", model: "remote-model", thinkingOptionId: "low" };
    const f = await fixture(remote, local), plan = await f.compare();
    const selected = plan.changes.filter(change => change.kind === "role" && change.key === "anchor" || change.kind === "prompt" && change.key === local.commonPromptFiles[0]).map(change => change.id);
    const result = await importResearchGit({ ...target, planId: plan.planId, selected }, f.ctx);
    const saved = parse(await readFile(result.file, "utf8"));
    expect(saved.roles[0].name).toBe("Remote Anchor"); expect(saved.members).toEqual(local.members);
    expect(saved.id).toBe(local.id); expect(saved.goal).toBe(local.goal); expect(saved.workspace).toBe("Local");
    expect(await readFile(result.file, "utf8")).toContain("# Local team");
    expect(await readFile(join(f.root, local.roles[0].promptFiles[0]), "utf8")).toBe(`Local: ${local.roles[0].promptFiles[0]}\n`);
    expect(await readFile(join(f.root, local.commonPromptFiles[0]), "utf8")).toBe("Repository: prompts/common.md\n");
  });

  it("selects thinking separately and drops only changed launch snapshots' source Profile bindings", async () => {
    const local = storedTeam(teamFixture()), remote = teamFixture();
    remote.members[1].launchSnapshot.model = "remote-model";
    remote.members[1].launchSnapshot.thinkingOptionId = "low";
    const f = await fixture(remote, local);
    const runtime = { workspaceId: "w", bindings: { lead: "p1", "coder-a": "p2" }, members: [{ id: "coder-a", agentId: "existing", fingerprint: "old" }] };
    await put(f.root, runtimeFile(local.id), JSON.stringify(runtime));
    const plan = await f.compare();
    const thinking = plan.changes.find(change => change.kind === "member" && change.key === "coder-a" && change.field.at(-1) === "thinkingOptionId")!;
    await importResearchGit({ ...target, planId: plan.planId, selected: [thinking.id] }, f.ctx);
    const saved = parse(await readFile(join(f.root, ".agents/team.yml"), "utf8"));
    expect(saved.members[1].launchSnapshot).toEqual({ ...local.members[1].launchSnapshot, thinkingOptionId: "low" });
    expect(JSON.parse(await readFile(join(f.root, runtimeFile(local.id)), "utf8"))).toEqual({ ...runtime, bindings: { lead: "p1" } });
    expect(f.archive).not.toHaveBeenCalled();
  });

  it("seeds PROJECT_STATE from its template, preserves env references verbatim, and never overwrites working progress", async () => {
    const f = await fixture();
    const prompt = "Read $PASEO_TEAM_STATE_DIR/PROJECT_STATE.md. Prompts: $PASEO_TEAM_PROMPTS_DIR.\n";
    await put(f.repo, "prompts/common.md", prompt);
    await put(f.repo, PROJECT_STATE_TEMPLATE, "# State template v1\n");
    await put(f.repo, "docs/unrelated.md", "Must not be imported");
    await commit(f.repo);
    vi.mocked(fetchGitSnapshot).mockResolvedValue(await readGitSnapshot(join(f.repo, ".git"), "HEAD"));
    const source = await fetchResearchGit({ ...target, repository: url, ref: "HEAD" }, f.ctx);
    const compare = () => compareResearchGit({ ...target, sourceId: source.sourceId, configFile: "team.yaml" }, f.ctx);
    const first = await compare();
    expect(first.changes.filter(change => change.kind === "record").map(change => change.key)).toEqual([teamProjectState("research")]);
    const result = await importResearchGit({ ...target, planId: first.planId, selected: first.changes.map(change => change.id) }, f.ctx);
    expect(await readFile(join(f.root, storedPromptPath("research", "prompts/common.md")), "utf8")).toBe(prompt);
    expect(await readFile(join(f.root, teamProjectState("research")), "utf8")).toBe("# State template v1\n");
    expect(result.changedFiles.some(file => file.startsWith("docs/") || file.startsWith("templates/"))).toBe(false);
    await put(f.root, teamProjectState("research"), "# Actual progress\n".repeat(60_000));
    const second = await compare();
    expect(second.changes.some(change => change.kind === "record")).toBe(false);
    await put(f.root, teamProjectState("research"), "# Newer progress\n");
    expect((await compare()).changes).toEqual([]);
  });

  it("preserves a state file created after comparison while importing the remaining selected files", async () => {
    const f = await fixture(); await put(f.repo, PROJECT_STATE_TEMPLATE, "# Initial seed\n"); await commit(f.repo);
    vi.mocked(fetchGitSnapshot).mockResolvedValue(await readGitSnapshot(join(f.repo, ".git"), "HEAD"));
    const source = await fetchResearchGit({ ...target, repository: url, ref: "HEAD" }, f.ctx);
    const plan = await compareResearchGit({ ...target, sourceId: source.sourceId, configFile: "team.yaml" }, f.ctx);
    await put(f.root, teamProjectState("research"), "# Progress created in parallel\n");
    await importResearchGit({ ...target, planId: plan.planId, selected: plan.changes.map(change => change.id) }, f.ctx);
    expect(await readFile(join(f.root, teamProjectState("research")), "utf8")).toBe("# Progress created in parallel\n");
  });

  it("rewrites accepted repository prompt references while leaving original Project files and root ignore rules untouched", async () => {
    const local = teamFixture(); local.id = "local-team";
    const f = await fixture(teamFixture(), local);
    await put(f.root, ".gitignore", "# Project rules\nbuild/\n");
    await put(f.root, PROMPT_STORE_IGNORE, "# Existing local rules\n!keep.md\n");
    const otherPrompt = storedPromptPath("other-team", "prompts/common.md");
    await put(f.root, otherPrompt, "Another team's prompt");
    const plan = await f.compare();
    const result = await importResearchGit({ ...target, planId: plan.planId, selected: plan.changes.map(change => change.id) }, f.ctx);
    const saved = ResearchTeamSchema.parse(result.team);
    expect(saved.commonPromptFiles).toEqual([storedPromptPath(local.id, "prompts/common.md")]);
    expect(saved.roles.every(role => role.promptFiles.every(path => path.startsWith(`${teamPromptsDirectory(local.id)}/`)))).toBe(true);
    expect(await readFile(join(f.root, "prompts/common.md"), "utf8")).toBe("Local: prompts/common.md\n");
    expect(await readFile(join(f.root, ".gitignore"), "utf8")).toBe("# Project rules\nbuild/\n");
    expect(await readFile(join(f.root, otherPrompt), "utf8")).toBe("Another team's prompt");
    expect(await readFile(join(f.root, PROMPT_STORE_IGNORE), "utf8")).toContain("# Existing local rules");
    expect((await f.compare()).changes).toEqual([]);
  });

  it("keeps local-only members unless selected and rejects broken Role dependencies before writing", async () => {
    const local = storedTeam(teamFixture()), remote = teamFixture(); remote.members = remote.members.slice(0, 1); remote.roles = remote.roles.slice(0, 1);
    const f = await fixture(remote, local), plan = await f.compare();
    const removal = plan.changes.find(change => change.kind === "role" && change.status === "removed")!;
    const before = await readFile(join(f.root, ".agents/team.yml"), "utf8");
    await expect(importResearchGit({ ...target, planId: plan.planId, selected: [removal.id] }, f.ctx)).rejects.toThrow("unknown role");
    expect(await readFile(join(f.root, ".agents/team.yml"), "utf8")).toBe(before);
    const selected = plan.changes.filter(change => change.status === "removed").map(change => change.id);
    await importResearchGit({ ...target, planId: plan.planId, selected }, f.ctx);
    expect(parse(await readFile(join(f.root, ".agents/team.yml"), "utf8")).members).toHaveLength(1);
    expect(await readFile(join(f.root, local.roles[1].promptFiles[0]), "utf8")).toContain("Local:");
    expect(f.archive).not.toHaveBeenCalled();
  });

  it("does not create a configuration if a required new prompt was skipped", async () => {
    const f = await fixture(), plan = await f.compare();
    await expect(importResearchGit({ ...target, planId: plan.planId, selected: plan.changes.filter(change => change.kind !== "prompt").map(change => change.id) }, f.ctx)).rejects.toThrow("Required prompt is missing");
    expect(await readdir(f.root)).toEqual([]);
  });

  it("supports the project-level creation entry without creating a Workspace or choosing a Profile", async () => {
    const f = await fixture(), project = { projectId: "p" };
    const source = await fetchResearchGit({ ...project, repository: url, ref: "HEAD" }, f.ctx);
    const plan = await compareResearchGit({ ...project, sourceId: source.sourceId, configFile: "team.yaml", workspaceName: "Project research" }, f.ctx);
    const result = await importResearchGit({ ...project, planId: plan.planId, selected: plan.changes.map(change => change.id) }, f.ctx);
    expect(result.team.workspace).toBe("Project research");
    expect(result.file).toBe(join(f.root, ".agents/swarms/project-research.yaml"));
    expect(f.create).not.toHaveBeenCalled();
  });

  it.each(["prompt", "configuration"])("refuses stale %s comparisons without overwriting new local edits", async kind => {
    const f = await fixture(teamFixture(), storedTeam(teamFixture())), plan = await f.compare();
    const path = kind === "prompt" ? storedPromptPath("research", "prompts/common.md") : ".agents/team.yml";
    const before = await readFile(join(f.root, path), "utf8"); await put(f.root, path, before + "\n# New local edit\n");
    await expect(importResearchGit({ ...target, planId: plan.planId, selected: plan.changes.map(change => change.id) }, f.ctx)).rejects.toThrow(/changed after comparison/);
    expect(await readFile(join(f.root, path), "utf8")).toBe(before + "\n# New local edit\n");
  });

  it("refuses symlink ancestors before preview can read or overwrite external files", async () => {
    const f = await fixture(), outside = await temp("git-team-outside-");
    await put(outside, "common.md", "external"); await mkdir(join(f.root, ".agents")); await symlink(outside, join(f.root, ".agents/paseo-agent-swarm"));
    await expect(f.compare()).rejects.toThrow("regular Project path");
    expect(await readFile(join(outside, "common.md"), "utf8")).toBe("external");

    const legacy = await fixture(), legacyOutside = await temp("git-team-legacy-outside-");
    await put(legacyOutside, "research/prompts/common.md", "legacy external");
    await mkdir(join(legacy.root, ".agents"));
    await symlink(legacyOutside, join(legacy.root, ".agents/paseo-agent-team"));
    await expect(legacy.compare()).rejects.toThrow("regular Project path");
    expect(await readFile(join(legacyOutside, "research/prompts/common.md"), "utf8")).toBe("legacy external");
  });

  it("rejects another Workspace's source and unknown change IDs", async () => {
    const f = await fixture(), plan = await f.compare();
    await expect(compareResearchGit({ workspaceId: "another", sourceId: f.fetched.sourceId, configFile: "team.yaml" }, f.ctx)).rejects.toThrow("another Workspace");
    await expect(importResearchGit({ ...target, planId: plan.planId, selected: ["invented"] }, f.ctx)).rejects.toThrow("Unknown Git change");
    expect(await readdir(f.root)).toEqual([]);
  });

  it("compares and imports for a bound Workspace during a half-applied title swap without colliding on the shared YAML workspace name", async () => {
    const remote = { ...teamFixture(), id: "team-a", goal: "Updated goal" };
    const f = await fixture(remote);
    const localA = { ...teamFixture(), id: "team-a", workspace: "TitleB" };
    const localB = { ...teamFixture(), id: "team-b", workspace: "TitleB" };
    await put(f.root, ".agents/swarms/a.yaml", serializeTeamConfig("a.yaml", localA));
    await put(f.root, ".agents/swarms/b.yaml", serializeTeamConfig("b.yaml", localB));
    for (const path of new Set([...localA.commonPromptFiles, ...localA.roles.flatMap(r => r.promptFiles)])) {
      await put(f.root, path, `Local: ${path}\n`);
    }
    await mkdir(join(f.root, ".agents/.runtime/paseo-agent-swarm"), { recursive: true });
    await writeFile(join(f.root, runtimeFile("team-a")), JSON.stringify({ workspaceId: "w", bindings: {}, members: [] }));
    await writeFile(join(f.root, runtimeFile("team-b")), JSON.stringify({ workspaceId: "w2", bindings: {}, members: [] }));
    const wsA = { id: "w", name: "TitleB", title: "TitleB", projectId: "p", projectRootPath: f.root, projectDisplayName: "P", workspaceDirectory: f.root };
    const wsB = { id: "w2", name: "TitleA", title: "TitleA", projectId: "p", projectRootPath: f.root, projectDisplayName: "P", workspaceDirectory: f.root };
    const swapCtx = { paseo: {
      projects: { list: async () => ({ projects: [{ projectId: "p", projectRootPath: f.root, projectDisplayName: "P" }] }) },
      workspaces: { ref: (id: string) => ({ refresh: async () => (id === "w2" ? wsB : wsA), agents: { create: f.create } }), list: async () => ({ entries: [wsA, wsB] }) },
      agents: { ref: () => ({ archive: f.archive }), list: async () => ({ entries: [] }) },
    } } as unknown as PluginHandlerContext;

    const fetched = await fetchResearchGit({ workspaceId: "w", repository: url, ref: "HEAD" }, swapCtx);
    const plan = await compareResearchGit({ workspaceId: "w", sourceId: fetched.sourceId, configFile: "team.yaml" }, swapCtx);
    const goalChange = plan.changes.find(c => c.kind === "team" && c.key === "goal")!;
    const imported = await importResearchGit({ workspaceId: "w", planId: plan.planId, selected: [goalChange.id] }, swapCtx);
    expect(imported.file).toBe(join(f.root, ".agents/swarms/a.yaml"));
    expect(imported.team.goal).toBe("Updated goal");
    expect((parse(await readFile(join(f.root, ".agents/swarms/b.yaml"), "utf8")) as { id: string }).id).toBe("team-b");
  });
});

describe("Git field selection preview", () => {
  it("preserves false feature values and removes only explicitly selected optional fields", () => {
    const local = teamFixture(), remote = teamFixture();
    delete remote.members[1].launchSnapshot.modeId;
    remote.members[1].launchSnapshot.featureValues = { enabled: false, budget: 0 };
    const changes = gitTeamChanges(local, remote);
    expect(mergeGitTeam(local, remote, changes, []).members).toEqual(local.members);
    const merged = mergeGitTeam(local, remote, changes, changes.map(change => change.id));
    expect(merged.members[1].launchSnapshot).not.toHaveProperty("modeId");
    expect(merged.members[1].launchSnapshot.featureValues).toEqual({ enabled: false, budget: 0 });
  });

  it("compares, applies and clears optional member colors", () => {
    const local = teamFixture(), remote = teamFixture();
    remote.members[0]!.color = "orchid";
    const addChanges = gitTeamChanges(local, remote);
    const colorAdd = addChanges.find(change => change.kind === "member" && change.key === local.members[0]!.id && change.field.at(-1) === "color")!;
    expect(colorAdd.status).toBe("added");
    const withColor = mergeGitTeam(local, remote, addChanges, [colorAdd.id]);
    expect(withColor.members[0]!.color).toBe("orchid");

    const clearChanges = gitTeamChanges(withColor, local);
    const colorClear = clearChanges.find(change => change.kind === "member" && change.key === local.members[0]!.id && change.field.at(-1) === "color")!;
    expect(colorClear.status).toBe("removed");
    const cleared = mergeGitTeam(withColor, local, clearChanges, [colorClear.id]);
    expect(cleared.members[0]).not.toHaveProperty("color");
  });
});

describe("Git import of a backup launch (REQ-1e)", () => {
  it("offers the backup as its own field and warns when its mode allows more than the primary's", async () => {
    const remote = teamFixture();
    const backup = { launch: { provider: "other", model: "m", modeId: "full" }, when: { failure: { usageLimitOver: "2h" } } };
    const incoming = ResearchTeamSchema.parse({ ...remote, members: remote.members.map(member => member.id === "lead" ? { ...member, backup } : member) });
    const f = await fixture(incoming, teamFixture());
    (f.ctx.paseo as unknown as { providers: unknown }).providers = { snapshot: async () => ({ entries: [
      { provider: "test", enabled: true, status: "ready", modes: [{ id: "plan" }, { id: "ask" }] },
      { provider: "other", enabled: true, status: "ready", modes: [{ id: "safe" }, { id: "full", isUnattended: true }] },
    ] }) };
    const plan = await f.compare();
    const change = plan.changes.find(entry => entry.kind === "member" && entry.key === "lead" && entry.field[0] === "backup")!;
    expect(change).toMatchObject({ field: ["backup"], status: "added", allowsMore: true });
    // Not selected: the member keeps no backup.
    const without = await importResearchGit({ ...target, planId: plan.planId, selected: plan.changes.filter(entry => entry.id !== change.id).map(entry => entry.id) }, f.ctx);
    expect(without.team.members.find(member => member.id === "lead")).not.toHaveProperty("backup");
    const again = await f.compare();
    const selected = again.changes.find(entry => entry.field[0] === "backup")!;
    const imported = await importResearchGit({ ...target, planId: again.planId, selected: [selected.id] }, f.ctx);
    expect(imported.team.members.find(member => member.id === "lead")!.backup).toEqual(backup);
    expect((parse(await readFile(imported.file, "utf8")) as ResearchTeam).members.find(member => member.id === "lead")!.backup).toEqual(backup);
  });

  it.each([
    // The primary as [provider, mode] here and in the repository, the backup here and in the repository, and the marked fields.
    ["a stricter incoming primary", ["test", "yolo"], ["test", "ask"], null, "full", ["backup"]],
    ["a stricter local primary", ["test", "ask"], ["test", "yolo"], null, "full", ["backup"]],
    ["only a mix of both primaries", ["test", "yolo"], ["third", "free"], null, "full", ["backup"]],
    ["a stricter primary beside a backup that stays", ["test", "yolo"], ["test", "ask"], "full", "full", ["launchSnapshot.modeId"]],
    ["no case, as both primaries run unattended", ["test", "yolo"], ["test", "wild"], null, "full", []],
    ["no case, as the backup asks too", ["test", "yolo"], ["test", "ask"], null, "safe", []],
  ] as const)("warns for %s", async (_name, here, there, localBackup, nextBackup, marked) => {
    const lead = ([provider, modeId]: readonly [string, string], mode: string | null) => ResearchTeamSchema.parse({ ...teamFixture(), members: teamFixture().members.map(member =>
      member.id === "lead" ? { ...member, launchSnapshot: { provider, model: "m", modeId }, ...mode ? { backup: { launch: { provider: "other", model: "m", modeId: mode } } } : {} } : member) });
    const f = await fixture(lead(there, nextBackup), lead(here, localBackup));
    (f.ctx.paseo as unknown as { providers: unknown }).providers = { snapshot: async () => ({ entries: [
      { provider: "test", enabled: true, status: "ready", modes: [{ id: "ask" }, { id: "yolo", isUnattended: true }, { id: "wild", isUnattended: true }] },
      { provider: "third", enabled: true, status: "ready", modes: [{ id: "free", isUnattended: true }] },
      { provider: "other", enabled: true, status: "ready", modes: [{ id: "safe" }, { id: "full", isUnattended: true }] },
    ] }) };
    const { changes } = await f.compare();
    expect(changes.filter(change => change.allowsMore).map(change => change.field.join("."))).toEqual(marked);
  });

  it("does not warn when the host cannot say which modes run unattended", async () => {
    const remote = teamFixture();
    const incoming = ResearchTeamSchema.parse({ ...remote, members: remote.members.map(member => member.id === "lead" ? { ...member, backup: { launch: { provider: "other", model: "m" } } } : member) });
    const f = await fixture(incoming, teamFixture());
    const plan = await f.compare();
    expect(plan.changes.find(entry => entry.field[0] === "backup")).toMatchObject({ allowsMore: false });
  });
});

it("warns when importing both the primary mode and a more permissive backup", async () => {
  const local = teamFixture(), remote = teamFixture();
  local.members[0]!.launchSnapshot.modeId = "full";
  remote.members[0]!.backup = { launch: { provider: "other", model: "m", modeId: "full" } };
  const f = await fixture(remote, local);
  (f.ctx.paseo as unknown as { providers: unknown }).providers = { snapshot: async () => ({ entries: [
    { provider: "test", enabled: true, status: "ready", modes: [{ id: "plan" }, { id: "full", isUnattended: true }] },
    { provider: "other", enabled: true, status: "ready", modes: [{ id: "full", isUnattended: true }] },
  ] }) };
  const plan = await f.compare();
  const selected = plan.changes.map(change => change.id);
  const proposed = mergeGitTeam(plan.before ? ResearchTeamSchema.parse(plan.before) : null, ResearchTeamSchema.parse(plan.incoming), plan.changes, selected);
  expect(proposed.members[0]!.launchSnapshot.modeId).toBe("plan");
  expect(proposed.members[0]!.backup?.launch.modeId).toBe("full");
  expect(plan.changes.find(change => change.field[0] === "backup")?.allowsMore).toBe(true);
});
