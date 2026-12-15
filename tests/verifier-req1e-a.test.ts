import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { generatedEntries, generatedStore } from "../server/generated-layer";
import { applyResearch, exportResearch, loadResearch } from "../server/research-team";
import { parseTeamConfig, serializeTeamConfig } from "../server/team-config";
import { ResearchTeamSchema } from "../shared/research-team";
import { addGeneratedMember } from "./fixtures/generated-member";
import { teamFixture } from "./fixtures/research";
import { createServerFixture } from "./fixtures/team-server";

const backup = {
  launch: { provider: "other", model: "m", modeId: "full" },
  when: { quota: { remainingAtMost: 17, resetsLaterThan: "3h" }, failure: { signedOutAfter: "11m" } },
};

it("keeps the configured backup through Project and Workspace Load and both Export formats", async () => {
  const fixture = await createServerFixture();
  try {
    const team = teamFixture();
    team.members[0]!.backup = backup;
    await writeFile(join(fixture.root, "incoming.yaml"), serializeTeamConfig("incoming.yaml", team));
    const draft = await loadResearch({ projectId: "prj_1", path: "incoming.yaml" }, fixture.ctx);
    expect(draft.team.members[0]!.backup).toEqual(backup);
    const saved = await loadResearch({ workspaceId: "wks", path: "incoming.yaml" }, fixture.ctx);
    expect(saved.team.members[0]!.backup).toEqual(backup);
    await mkdir(join(fixture.root, "exports"));
    for (const path of ["exports/team.yaml", "exports/team.json"]) {
      const { file } = await exportResearch({ workspaceId: "wks", path, overwrite: false }, fixture.ctx);
      const restored = ResearchTeamSchema.parse(parseTeamConfig(file, await readFile(file, "utf8")));
      expect(restored.members[0]!.backup).toEqual(backup);
      expect(restored.members[0]!.launchSnapshot).toEqual(team.members[0]!.launchSnapshot);
      expect(restored.members[1]).not.toHaveProperty("backup");
    }
    expect(fixture.creates).toEqual([]);
    expect(fixture.reloads).toEqual([]);
  } finally {
    await fixture.cleanup();
  }
});

it("refuses a backup found inside a previously readable generated member receipt", async () => {
  const fixture = await createServerFixture();
  const home = await mkdtemp(join(tmpdir(), "req1e-receipts-"));
  vi.stubEnv("PASEO_HOME", home);
  try {
    const team = teamFixture();
    await applyResearch({ workspaceId: "wks", team, bindings: {} }, fixture.ctx);
    const { receipt } = await addGeneratedMember(fixture, team.id, "helper");
    const store = await generatedStore(fixture.root, "prj_1", team.id, true);
    await expect(generatedEntries(store)).resolves.toHaveLength(1);
    const record = JSON.parse(await readFile(receipt, "utf8"));
    record.members[0].backup = backup;
    await writeFile(receipt, JSON.stringify(record));
    await expect(generatedEntries(store)).rejects.toThrow(/approval file is invalid/i);
  } finally {
    vi.unstubAllEnvs();
    await fixture.cleanup();
    await rm(home, { recursive: true, force: true });
  }
});
