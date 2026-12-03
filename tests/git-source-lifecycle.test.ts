import { existsSync } from "node:fs";
import { mkdtemp, realpath, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanupGitImports, compareResearchGit, fetchResearchGit, importResearchGit } from "../server/git-team";
import { extractGitTeam, fetchGitSnapshot } from "../server/git-source";
import { applyResearch } from "../server/research-team";
import { serializeTeamConfig } from "../server/team-config";
import { teamFixture } from "./fixtures/research";
import { createServerFixture, type ServerFixture } from "./fixtures/team-server";
import { flush, hold, track, type Hold } from "./fixtures/async";

vi.mock("../server/git-source", async original => {
  const actual = await original<typeof import("../server/git-source")>();
  return { ...actual, fetchGitSnapshot: vi.fn(), extractGitTeam: vi.fn() };
});

const url = "https://example.com/team.git";
const fixtures: ServerFixture[] = [], directories: string[] = [];
let extraction: Hold | undefined;

/** Each fetch gets its own real directory so deletion is observable, without network or child processes. */
vi.mocked(fetchGitSnapshot).mockImplementation(async () => {
  const directory = await realpath(await mkdtemp(join(tmpdir(), "paseo-git-source-")));
  directories.push(directory);
  return { directory, commit: `commit-${directories.length}`, files: new Map() };
});
function extractionPayload() {
  const team = teamFixture();
  const paths = [...team.commonPromptFiles, ...team.roles.flatMap(role => role.promptFiles)];
  return { source: serializeTeamConfig("team.yaml", team), team, prompts: new Map(paths.map(path => [path, `Repository: ${path}\n`])), records: new Map() };
}
async function extractionMock() {
  // Park inside Git extraction: the source is leased and must not be evicted.
  extraction?.markReached();
  await extraction?.wait;
  return extractionPayload();
}
vi.mocked(extractGitTeam).mockImplementation(extractionMock);

afterEach(async () => {
  await cleanupGitImports();
  await Promise.all(directories.splice(0).map(directory => rm(directory, { recursive: true, force: true })));
  await Promise.all(fixtures.splice(0).map(fixture => fixture.cleanup()));
  extraction = undefined;
  vi.mocked(extractGitTeam).mockImplementation(extractionMock);
  vi.useRealTimers();
});

async function fixture() {
  const f = await createServerFixture();
  fixtures.push(f);
  return f;
}
/**
 * One Project whose Workspace refreshes report a symlinked root while projects.list reports
 * the canonical root; both paths must share the Project write lock.
 */
async function aliasWorkspace(f: ServerFixture) {
  const alias = join(f.root, "project-alias");
  await symlink(f.root, alias);
  f.workspaces.find(workspace => workspace.id === "wks")!.title = "original";
  f.addWorkspace({ id: "wks_alias", projectId: "prj_1", title: "research", rootPath: alias, directory: alias });
}
const fetchSource = (f: ServerFixture) => fetchResearchGit({ projectId: "prj_1", repository: url, ref: "HEAD" }, f.ctx);

const compare = (f: ServerFixture, sourceId: string) => compareResearchGit({ projectId: "prj_1", sourceId, configFile: "team.yaml" }, f.ctx);
const directoryOf = (index: number) => directories[index]!;

describe("#4 Git preview sources", () => {
  it("keeps an in-use source past the size cap and evicts it once it is the oldest unused", async () => {
    const f = await fixture();
    const first = await fetchSource(f);
    const inUse = directoryOf(0);
    const gate = hold();
    extraction = gate;
    const comparing = track(compare(f, first.sourceId));
    await gate.reached;
    expect(comparing.state.done).toBe(false);

    for (let index = 0; index < 11; index++) await fetchSource(f);

    expect(existsSync(inUse)).toBe(true);

    gate.release();
    await comparing.promise;
    // Released but within the retained capacity, so it is not evicted on release alone.
    expect(existsSync(inUse)).toBe(true);

    await fetchSource(f);
    // The next fetch pushes the cache over its cap and evicts the oldest unused source.
    expect(existsSync(inUse)).toBe(false);
  }, 15000);

  it("keeps an expired source that is in use and removes it after release", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const start = Date.now();
    const f = await fixture();
    const first = await fetchSource(f);
    const inUse = directoryOf(0);
    const gate = hold();
    extraction = gate;
    const comparing = track(compare(f, first.sourceId));
    await gate.reached;
    expect(comparing.state.done).toBe(false);

    vi.setSystemTime(start + 21 * 60_000);
    await fetchSource(f);

    expect(existsSync(inUse)).toBe(true);

    gate.release();
    await comparing.promise;
    expect(existsSync(inUse)).toBe(false);
  }, 15000);

  it("cannot acquire an expired source for a new comparison", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const start = Date.now();
    const f = await fixture();
    const first = await fetchSource(f);

    vi.setSystemTime(start + 19 * 60_000);
    await expect(compare(f, first.sourceId)).resolves.toMatchObject({ configFile: "team.yaml" });

    vi.setSystemTime(start + 21 * 60_000);
    await expect(compare(f, first.sourceId)).rejects.toThrow(/expired/);
    expect(existsSync(directoryOf(0))).toBe(false);
  }, 15000);

  it("evicts the oldest unused sources when more than ten are retained", async () => {
    const f = await fixture();
    const sourceIds: string[] = [];
    for (let index = 0; index < 12; index++) sourceIds.push((await fetchSource(f)).sourceId);

    expect(existsSync(directoryOf(0))).toBe(false);
    expect(existsSync(directoryOf(1))).toBe(false);
    expect(existsSync(directoryOf(11))).toBe(true);
    await expect(compare(f, sourceIds[0]!)).rejects.toThrow(/expired/);
    await expect(compare(f, sourceIds[11]!)).resolves.toMatchObject({ configFile: "team.yaml" });
  }, 15000);

  it("rejects an eleventh fetch while all ten slots are leased, then recovers after a release", async () => {
    const f = await fixture();
    const ids: string[] = [];
    for (let index = 0; index < 10; index++) ids.push((await fetchSource(f)).sourceId);
    const active = directories.slice();

    // Every slot is leased: ten comparisons parked inside Git extraction. Gates are keyed by the
    // source directory because extraction arrival order need not match comparison submission order.
    const gates = new Map(active.map(directory => [directory, hold()]));
    vi.mocked(extractGitTeam).mockImplementation(async (snapshot: { directory: string }) => {
      const gate = gates.get(snapshot.directory);
      gate?.markReached();
      await gate?.wait;
      return extractionPayload();
    });
    const comparing = active.map((_, index) => track(compare(f, ids[index]!)));
    await Promise.all([...gates.values()].map(gate => gate.reached));
    expect(comparing.every(entry => !entry.state.done)).toBe(true);

    const rejected = await fetchSource(f).then((value: { sourceId?: string }) => value, (error: Error) => error);

    // No source ID is handed out, and the error says the cache is full.
    expect(rejected).toBeInstanceOf(Error);
    expect(rejected).not.toHaveProperty("sourceId");
    expect(rejected instanceof Error ? rejected.message : "").toMatch(/git previews|in use/i);
    // Only the newly fetched idle snapshot is removed; every leased snapshot survives untouched.
    expect(directories).toHaveLength(11);
    expect(existsSync(directories[10]!)).toBe(false);
    expect(active.every(directory => existsSync(directory))).toBe(true);

    // Releasing one lease frees the slot; a new fetch succeeds and its id is usable.
    gates.get(directories[0]!)!.release();
    await comparing[0]!.promise;
    const fetched = await fetchSource(f);
    await expect(compare(f, fetched.sourceId)).resolves.toMatchObject({ configFile: "team.yaml" });

    // The ten originally leased sources are still usable: their comparisons complete and
    // a retained ID can be compared again afterwards.
    for (const gate of gates.values()) gate.release();
    await expect(Promise.all(comparing.map(entry => entry.promise))).resolves.toHaveLength(10);
    await expect(compare(f, ids[5]!)).resolves.toMatchObject({ configFile: "team.yaml" });
  }, 20000);

  it("still removes every retained source on plugin cleanup", async () => {
    const f = await fixture();
    const first = await fetchSource(f);
    const directory = directoryOf(0);

    await cleanupGitImports();

    expect(existsSync(directory)).toBe(false);
    await expect(compare(f, first.sourceId)).rejects.toThrow(/expired/);
  }, 15000);
});

describe("#1 Git writes share the Project write lock", () => {
  it("waits for an Apply through the symlinked root before comparing", async () => {
    const f = await fixture();
    await aliasWorkspace(f);
    const first = await fetchSource(f);

    const applyGate = f.hold("providersSnapshot");
    const applying = track(applyResearch({ workspaceId: "wks_alias", team: teamFixture(), bindings: {} }, f.ctx));
    await applyGate.reached;

    const comparing = track(compare(f, first.sourceId));
    await flush();
    expect(comparing.state.done).toBe(false);

    applyGate.release();
    await applying.promise;
    const plan = await comparing.promise;
    // The comparison read the Project after the Apply saved its definition.
    expect(plan.before?.id).toBe("research");
  }, 15000);

  it("waits for an Apply before validating a Git import against the saved definition", async () => {
    const f = await fixture();
    await aliasWorkspace(f);
    const first = await fetchSource(f);
    const plan = await compare(f, first.sourceId);
    expect(plan.before).toBeNull();

    const applyGate = f.hold("providersSnapshot");
    const applying = track(applyResearch({ workspaceId: "wks_alias", team: teamFixture(), bindings: {} }, f.ctx));
    await applyGate.reached;

    const importing = track(importResearchGit({ projectId: "prj_1", planId: plan.planId, selected: plan.changes.map(change => change.id) }, f.ctx));
    await flush();
    expect(importing.state.done).toBe(false);

    applyGate.release();
    await applying.promise;
    // The stale preview must be refused, not written over the definition the Apply just saved.
    await expect(importing.promise).rejects.toThrow(/changed after comparison/);
  }, 15000);
});
