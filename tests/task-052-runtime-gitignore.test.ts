import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import { applyResearch, dismissResearchHint, loadResearch, resetResearchMember } from "../server/research-team";
import { serializeTeamConfig } from "../server/team-config";
import { runtimeFile } from "../shared/research-team";
import { hintPreferencesFile, LEGACY_RUNTIME_ROOT } from "../shared/swarm-paths";
import { teamFixture } from "./fixtures/research";
import { createServerFixture, type ServerFixture } from "./fixtures/team-server";

const exec = promisify(execFile);
const fixtures: ServerFixture[] = [];

afterEach(async () => {
  await Promise.all(fixtures.splice(0).map(fixture => fixture.cleanup()));
});

async function git(root: string, ...args: string[]): Promise<string> {
  const { stdout } = await exec("git", args, { cwd: root });
  return stdout;
}

async function initGitRepo(root: string) {
  await git(root, "init");
  await git(root, "config", "user.email", "tester@example.com");
  await git(root, "config", "user.name", "Tester");
  await git(root, "add", ".");
  await git(root, "commit", "-m", "initial");
}

describe("TASK-052 runtime self-ignore without modifying root .gitignore", () => {
  it("never creates root .gitignore on Apply or hint dismissal and writes create-only .agents/.runtime/.gitignore", async () => {
    const f = await createServerFixture();
    fixtures.push(f);
    const team = teamFixture();
    await initGitRepo(f.root);

    await applyResearch({ workspaceId: "wks", team, bindings: {} }, f.ctx);
    await dismissResearchHint({ workspaceId: "wks", teamId: team.id, hintId: "spawn-roles", roleIds: ["programmer"] }, f.ctx);
    await resetResearchMember({ workspaceId: "wks", memberId: "coder-a" }, f.ctx);

    expect(existsSync(join(f.root, ".gitignore"))).toBe(false);
    expect(existsSync(join(f.root, runtimeFile(team.id)))).toBe(true);
    expect(existsSync(join(f.root, hintPreferencesFile(team.id)))).toBe(true);
    expect(await readFile(join(f.root, ".agents/.runtime/.gitignore"), "utf8")).toBe("*\n");

    const porcelain = await git(f.root, "status", "--porcelain");
    expect(porcelain.split(/\r?\n/).filter(line => line.includes(".agents/.runtime"))).toEqual([]);
  });

  it("leaves existing root .gitignore byte-identical (old rules untouched) and never overwrites a differing .agents/.runtime/.gitignore", async () => {
    const f = await createServerFixture();
    fixtures.push(f);
    const team = teamFixture();
    const rootContent = "dist/\r\n# legacy rule preserved without trailing newline\r\n/.agents/.runtime/paseo-agent-team/";
    const customRuntimeIgnore = "# user rule\n*.tmp\n!keep.json\n";
    await writeFile(join(f.root, ".gitignore"), rootContent);
    await mkdir(join(f.root, ".agents/.runtime"), { recursive: true });
    await writeFile(join(f.root, ".agents/.runtime/.gitignore"), customRuntimeIgnore);
    await initGitRepo(f.root);

    await applyResearch({ workspaceId: "wks", team, bindings: { lead: "profile-1" } }, f.ctx);
    await dismissResearchHint({ workspaceId: "wks", teamId: team.id, hintId: "spawn-roles", roleIds: ["programmer"] }, f.ctx);

    expect(await readFile(join(f.root, ".gitignore"), "utf8")).toBe(rootContent);
    expect(await readFile(join(f.root, ".agents/.runtime/.gitignore"), "utf8")).toBe(customRuntimeIgnore);

    const status = await git(f.root, "status", "--porcelain");
    expect(status.split(/\r?\n/).some(line => line.endsWith(" .gitignore"))).toBe(false);
  });

  it("keeps tracked .agents/.runtime files tracked and ignores untracked legacy/swarm runtime writes in real git", async () => {
    const f = await createServerFixture();
    fixtures.push(f);
    const team = teamFixture();
    const legacyPath = `${LEGACY_RUNTIME_ROOT}/${team.id}.json`;
    const trackedPath = ".agents/.runtime/tracked-note.json";
    await mkdir(join(f.root, ".agents/.runtime/paseo-agent-team"), { recursive: true });
    await mkdir(join(f.root, ".agents/swarms"), { recursive: true });
    await writeFile(join(f.root, trackedPath), JSON.stringify({ keep: true }) + "\n");
    await writeFile(join(f.root, legacyPath), JSON.stringify({ workspaceId: "wks", bindings: {}, members: [] }, null, 2) + "\n");
    await writeFile(join(f.root, ".agents/swarms/research.yaml"), serializeTeamConfig(".agents/swarms/research.yaml", team));
    await writeFile(join(f.root, ".gitignore"), "/.agents/.runtime/paseo-agent-team/\n");
    await initGitRepo(f.root);

    await applyResearch({ workspaceId: "wks", team, bindings: { "coder-a": "profile-2" } }, f.ctx);
    await dismissResearchHint({ workspaceId: "wks", teamId: team.id, hintId: "spawn-roles", roleIds: ["programmer"] }, f.ctx);
    await writeFile(join(f.root, "incoming.yaml"), serializeTeamConfig("incoming.yaml", {
      ...team,
      members: team.members.map(member => member.id === "coder-a" ? { ...member, launchSnapshot: { provider: "other", model: "alternative" } } : member),
    }));
    await loadResearch({ workspaceId: "wks", path: "incoming.yaml" }, f.ctx);

    expect(await readFile(join(f.root, ".gitignore"), "utf8")).toBe("/.agents/.runtime/paseo-agent-team/\n");
    expect(await readFile(join(f.root, ".agents/.runtime/.gitignore"), "utf8")).toBe("*\n");
    expect(existsSync(join(f.root, runtimeFile(team.id)))).toBe(false);
    expect(JSON.parse(await readFile(join(f.root, legacyPath), "utf8")).bindings).toEqual({});

    const tracked = (await git(f.root, "ls-files", trackedPath)).trim();
    expect(tracked).toBe(trackedPath);

    const porcelain = await git(f.root, "status", "--porcelain");
    expect(porcelain.split(/\r?\n/).filter(line => line.startsWith("?? .agents/.runtime"))).toEqual([]);
    expect(porcelain.split(/\r?\n/).filter(line => line.includes(hintPreferencesFile(team.id)))).toEqual([]);
  });
});
