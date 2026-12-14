import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, onTestFinished } from "vitest";
import type { HandbackRecord } from "../../server/primary/downgrade";
import { DefinitionRefused, mirrorDefinition, writeMirroredDefinition } from "../../server/primary/definition-mirror";
import { policyProjection } from "../../server/shadow/policy";
import { parseTeamConfig } from "../../server/team-config";
import { ResearchTeamSchema, type ResearchTeam } from "../../shared/research-team";

type Policy = HandbackRecord["handback"]["policy"];
const file = ".agents/swarms/fixture.yaml";
const source = `# The team of this Project.
version: 2
id: team
workspace: fixture
orchestratorMemberId: lead # runs the show
roles:
  - id: anchor
    name: Anchor
  # Writes code.
  - id: coder
    name: Coder
    grants:
      - capability: team.message # talk to anyone
      - capability: shell
members:
  - id: lead
    roleId: anchor
    launchSnapshot: { provider: claude, model: big }
  - id: worker
    roleId: coder
    launchSnapshot:
      provider: codex
      model: small # cheap
concurrency:
  perProvider: { codex: 2 }
spawnPolicy:
  autoApprove: true # spawn freely
  maxDepth: 3
`;
const parse = (text: string) => ResearchTeamSchema.parse(parseTeamConfig(file, text));
/** The record of a kernel that holds this definition and its spawn policy. */
function recordOf(text: string, change: (policy: Policy) => void = () => {}): Policy {
  const { spawnPolicy } = parse(text);
  const policy = { ...structuredClone(policyProjection(parse(text)).policy), ...(spawnPolicy && { spawn_policy: {
    auto_approve: spawnPolicy.autoApprove, max_generated_members: spawnPolicy.maxGeneratedMembers, max_depth: spawnPolicy.maxDepth,
    allowed_providers: spawnPolicy.allowedProviders,
  } }) } as Policy;
  change(policy);
  return policy;
}
const edit = (text: string, ...changes: [string, string][]) => changes.reduce((value, [from, to]) => {
  expect(value).toContain(from);
  return value.replace(from, () => to);
}, text);
const stopAll = (policy: Policy) => { policy.spawn_policy!.auto_approve = false; };
const mirror = (text: string | null, record: Policy, published: string | undefined = source, approved = published) =>
  mirrorDefinition(file, text, record, { published, approved });
function refusal(work: () => unknown) {
  try { work(); } catch (error) {
    if (!(error instanceof DefinitionRefused)) throw error;
    return { reason: error.reason, fields: error.fields };
  }
  throw new Error("The comparison did not refuse.");
}

describe("definition mirror", () => {
  it("writes nothing when the kernel changed nothing, whatever the user changed", () => {
    const edited = edit(source, ["orchestratorMemberId: lead", "orchestratorMemberId: worker"], ["capability: shell", "capability: web.search"],
      ["roleId: coder", "roleId: anchor"], ["provider: codex", "provider: pi"], ["codex: 2", "codex: 9"], ["autoApprove: true", "autoApprove: false"]);
    for (const text of [source, edited]) {
      expect(mirror(text, recordOf(source))).toMatchObject({ text, changes: [], spawningStopped: false, unpublishedApply: false });
    }
  });

  it("switches spawning off after a Stop All, and keeps comments and the user's other edits", () => {
    const edited = edit(source, ["maxDepth: 3", "maxDepth: 4"], ["model: small", "model: medium"]);
    const result = mirror(edited, recordOf(source, stopAll));
    expect(result).toMatchObject({ changes: ["spawnPolicy.autoApprove"], spawningStopped: true, aliasesWrittenOut: false });
    expect(result.text).toBe(edit(edited, ["autoApprove: true", "autoApprove: false"]));
    // A repeat on its own result has nothing left to do.
    expect(mirror(result.text, recordOf(source, stopAll)).changes).toEqual([]);
  });

  it("switches spawning off against a hand edit even if the kernel already had it off", () => {
    const off = edit(source, ["autoApprove: true", "autoApprove: false"]);
    for (const record of [recordOf(off), recordOf(off, policy => { delete policy.spawn_policy; })]) {
      const edited = edit(source, ["maxDepth: 3", "maxDepth: 4"]);
      const result = mirror(edited, record, off);
      expect(result).toMatchObject({ changes: ["spawnPolicy.autoApprove"], spawningStopped: true });
      expect(result.text).toBe(edit(edited, ["autoApprove: true", "autoApprove: false"]));
      expect(mirror(result.text, record, off).changes).toEqual([]);
    }
  });

  it("keeps spawning off when only the user switched it off", () => {
    const off = edit(source, ["autoApprove: true", "autoApprove: false"]);
    expect(mirror(off, recordOf(source))).toMatchObject({ text: off, changes: [], spawningStopped: false });
  });

  it("without a saved copy refuses to decide about spawning that the file has on and the record off", () => {
    expect(refusal(() => mirrorDefinition(file, source, recordOf(source, stopAll), {})))
      .toEqual({ reason: "definition_copy_missing", fields: ["spawnPolicy.autoApprove"] });
  });

  describe("a Role that only the record has", () => {
    const added = (policy: Policy) => { policy.roles.push({ role_id: "helper", grants: [{ capability: "team.message" }] } as never); };
    const compare = (record: Policy, generatedRoles: string[], copies: { published?: string; approved?: string } = { published: source, approved: source }) =>
      mirrorDefinition(file, source, record, { ...copies, generatedRoles });
    const refused = { reason: "definition_copy_missing", fields: ["roles.helper"] };

    it("is left out if it came with a generated member, also without any saved copy", () => {
      expect(compare(recordOf(source, added), ["helper"])).toMatchObject({ text: source, changes: [], spawningStopped: false });
      expect(compare(recordOf(source, added), ["helper"], {})).toMatchObject({ text: source, changes: [] });
      const off = compare(recordOf(source, policy => { added(policy); stopAll(policy); }), ["other", "helper"]);
      expect(off.changes).toEqual(["spawnPolicy.autoApprove"]);
      expect(off.text).toBe(edit(source, ["autoApprove: true", "autoApprove: false"]));
    });

    it("is refused without a receipt, or while a member of the record uses it", () => {
      expect(refusal(() => compare(recordOf(source, added), ["Helper", "other"]))).toEqual(refused);
      expect(refusal(() => compare(recordOf(source, policy => { added(policy); policy.members[1]!.role_id = "helper"; }), ["helper"]))).toEqual(refused);
    });

    it("stays an entry of the definition if the file or a copy has it", () => {
      const own = edit(source, ["members:\n", "  - { id: helper, name: Helper, grants: [{ capability: team.message }] }\nmembers:\n"]);
      // An approved Apply added it, and the file never got it.
      expect(compare(recordOf(own), ["helper"], { published: source, approved: own }).changes).toEqual(["roles.helper"]);
      // The user removed it meanwhile.
      expect(compare(recordOf(own), ["helper"], { published: own, approved: own }).changes).toEqual([]);
      const changed = recordOf(own, policy => { policy.roles.find(role => role.role_id === "helper")!.grants = []; });
      expect(refusal(() => compare(changed, ["helper"], { published: own, approved: own }))).toEqual({ reason: "definition_conflict", fields: ["roles.helper"] });
    });
  });

  it("counts an absent native setting as its default", () => {
    const plain = source.slice(0, source.indexOf("spawnPolicy:"));
    const record = recordOf(source, stopAll);
    record.spawn_policy!.max_depth = 2;
    const result = mirror(plain, record, plain);
    expect(result.changes).toEqual(["spawnPolicy.autoApprove"]);
    expect((parseTeamConfig(file, result.text) as ResearchTeam).spawnPolicy).toEqual({ autoApprove: false });
  });

  it("treats a record without a spawn policy as spawning off and leaves the limits alone", () => {
    const result = mirror(source, recordOf(source, policy => { delete policy.spawn_policy; }));
    expect(result).toMatchObject({ changes: ["spawnPolicy.autoApprove"], spawningStopped: true });
    expect(parse(result.text).spawnPolicy).toMatchObject({ autoApprove: false, maxDepth: 3 });
  });

  const recorded: [string, (policy: Policy) => void, [string, string], [string, string]][] = [
    ["orchestratorMemberId", policy => { policy.orchestrator_member_id = "worker"; },
      ["orchestratorMemberId: lead", "orchestratorMemberId: worker"], ["orchestratorMemberId: lead", "orchestratorMemberId: other"]],
    ["roles.coder.grants", policy => { policy.roles[1]!.grants = [{ capability: "team.message" }]; },
      ["      - capability: shell\n", ""], ["capability: shell", "capability: web.search"]],
    ["members.worker.roleId", policy => { policy.members[1]!.role_id = "anchor"; }, ["roleId: coder", "roleId: anchor"], ["roleId: coder", "roleId: third"]],
    ["concurrency", policy => { policy.concurrency.per_provider = { codex: 1 }; }, ["codex: 2", "codex: 1"], ["codex: 2", "codex: 5"]],
    ["spawnPolicy.maxDepth", policy => { policy.spawn_policy!.max_depth = 1; }, ["maxDepth: 3", "maxDepth: 1"], ["maxDepth: 3", "maxDepth: 5"]],
  ];
  it.each(recorded)("compares %s on three sides", (field, change, wanted, other) => {
    const third = ["  # Writes code.\n", "  - id: third\n    name: Third\n  # Writes code.\n"] as [string, string];
    const member = ["  - id: worker\n", "  - id: other\n    roleId: anchor\n    launchSnapshot: { provider: pi, model: x }\n  - id: worker\n"] as [string, string];
    const record = recordOf(source, change);
    const written = mirror(source, record);
    expect(written.changes).toEqual([field]);
    expect(policyProjection(parse(written.text)).policy).toMatchObject({ orchestrator_member_id: record.orchestrator_member_id,
      roles: record.roles, members: record.members, concurrency: record.concurrency });
    expect(mirror(edit(source, wanted), record).changes).toEqual([]);
    expect(refusal(() => mirror(edit(source, third, member, other), record))).toEqual({ reason: "definition_conflict", fields: [field] });
  });

  it("names every conflict at once and refuses a missing or invalid definition", () => {
    const record = recordOf(source, policy => { stopAll(policy); policy.concurrency.per_provider = { codex: 1 }; policy.spawn_policy!.max_depth = 1; });
    expect(refusal(() => mirror(edit(source, ["codex: 2", "codex: 3"], ["maxDepth: 3", "maxDepth: 4"]), record)))
      .toEqual({ reason: "definition_conflict", fields: ["concurrency", "spawnPolicy.maxDepth"] });
    for (const text of [null, "version: 2\n", "roles: [", ""]) {
      expect(refusal(() => mirror(text, recordOf(source)))).toEqual({ reason: "definition_unreadable", fields: [] });
    }
  });

  it("without a saved copy accepts only a file that already agrees with the record", () => {
    const compare = (record: Policy) => mirrorDefinition(file, source, record, {});
    expect(compare(recordOf(source)).changes).toEqual([]);
    expect(refusal(() => compare(recordOf(source, policy => {
      stopAll(policy);
      policy.members[1]!.provider = "pi";
      policy.members.push({ member_id: "added", role_id: "coder", provider: "pi" });
    })))).toEqual({ reason: "definition_copy_missing", fields: ["spawnPolicy.autoApprove", "members.worker.launchSnapshot", "members.added"] });
  });

  it("narrows one Role without changing another that shares its anchor, and keeps comments", () => {
    const shared = edit(source, ["    name: Anchor\n", "    name: Anchor\n    grants: &chat\n      - capability: team.message # talk\n      - capability: shell\n"],
      [`    grants:
      - capability: team.message # talk to anyone
      - capability: shell
`, "    grants: *chat\n"]);
    for (const index of [0, 1]) {
      const record = recordOf(shared, policy => { policy.roles[index]!.grants = [{ capability: "team.message" }]; });
      const result = mirror(shared, record, shared);
      const { roles } = parse(result.text);
      expect(roles[index]!.grants).toEqual([{ capability: "team.message" }]);
      expect(roles[1 - index]!.grants).toEqual([{ capability: "team.message" }, { capability: "shell" }]);
      expect(result.aliasesWrittenOut).toBe(true);
      for (const comment of ["# The team of this Project.", "# runs the show", "# Writes code.", "# cheap", "# talk"]) expect(result.text).toContain(comment);
    }
  });

  it("keeps aliases that the change does not touch", () => {
    const shared = edit(source, ["launchSnapshot: { provider: claude, model: big }", "launchSnapshot: &launch { provider: claude, model: big }"],
      ["    launchSnapshot:\n      provider: codex\n      model: small # cheap\n", "    launchSnapshot: *launch\n"]);
    const result = mirror(shared, recordOf(shared, stopAll), shared);
    expect(result.text).toBe(edit(shared, ["autoApprove: true", "autoApprove: false"]));
    expect(result.aliasesWrittenOut).toBe(false);
  });

  describe("after an Apply that never reached the file", () => {
    const approved = edit(source, ["      - capability: shell\n", ""], ["provider: codex\n      model: small", "provider: pi\n      model: fast"],
      ["members:\n", "  - id: tester\n    name: Tester\nmembers:\n  - id: checker\n    roleId: tester\n    launchSnapshot: { provider: pi, model: y }\n"]);
    const record = recordOf(approved);

    it("writes the approved values instead of the older, wider ones", () => {
      const result = mirror(source, record, source, approved);
      expect(result).toMatchObject({ unpublishedApply: true,
        changes: ["roles.coder.grants", "roles.tester", "members.checker", "members.worker.launchSnapshot"] });
      const written = parse(result.text), wanted = parse(approved);
      const byId = (items: { id: string }[]) => [...items].sort((left, right) => left.id.localeCompare(right.id));
      expect({ ...written, roles: byId(written.roles), members: byId(written.members) })
        .toEqual({ ...wanted, roles: byId(wanted.roles), members: byId(wanted.members) });
      // The same decision holds if the publish did reach the file and only its result was lost.
      expect(mirror(approved, record, source, approved).changes).toEqual([]);
    });

    it("names a launch that the user changed meanwhile, in any setting", () => {
      expect(refusal(() => mirror(edit(source, ["model: small", "model: other"]), record, source, approved)))
        .toEqual({ reason: "definition_conflict", fields: ["members.worker.launchSnapshot"] });
    });

    it("refuses without the approved copy, which alone has the whole launch and the new entries", () => {
      expect(refusal(() => mirrorDefinition(file, source, record, { published: source })))
        .toEqual({ reason: "definition_copy_missing", fields: ["roles.tester", "members.checker", "members.worker.launchSnapshot"] });
    });

    it("removes an entry that the Apply removed, unless the user changed it", () => {
      const back = recordOf(source);
      const removed = mirror(approved, back, approved, source);
      expect(parse(removed.text).members.map(({ id }) => id)).toEqual(["lead", "worker"]);
      expect(parse(removed.text).roles.map(({ id }) => id)).toEqual(["anchor", "coder"]);
      expect(refusal(() => mirror(edit(approved, ["model: y", "model: z"]), back, approved, source)))
        .toEqual({ reason: "definition_conflict", fields: ["members.checker"] });
    });

    it("refuses a combination that is not a valid Swarm", () => {
      const dependent = edit(approved, ["members:\n", "members:\n  - id: mine\n    roleId: tester\n    launchSnapshot: { provider: pi, model: y }\n"]);
      expect(refusal(() => mirror(dependent, recordOf(source), approved, source)).reason).toBe("definition_invalid");
    });
  });

  it("keeps an entry that the user removed, unless the kernel changed it", () => {
    const worker = source.slice(source.indexOf("  - id: worker\n"), source.indexOf("concurrency:"));
    const without = edit(source, [worker, ""]);
    expect(mirror(without, recordOf(source)).changes).toEqual([]);
    expect(refusal(() => mirror(without, recordOf(source, policy => { policy.members[1]!.role_id = "anchor"; }))))
      .toEqual({ reason: "definition_conflict", fields: ["members.worker"] });
  });

  it("names the value that each refused field needs", () => {
    const record = recordOf(source, policy => { policy.concurrency.per_provider = { codex: 1 }; policy.members[1]!.provider = "pi"; });
    const edited = edit(source, ["codex: 2", "codex: 3"], ["model: small", "model: other"]);
    let error: unknown;
    try { mirror(edited, record); } catch (reason) { error = reason; }
    expect(error).toMatchObject({ kernelValues: { concurrency: { per_provider: { codex: 1 }, expiry_minutes: 30 },
      "members.worker.launchSnapshot": { provider: "pi" } } });
    // The user can always continue by putting those values into the file.
    expect(mirror(edit(edited, ["codex: 3", "codex: 1"], ["provider: codex", "provider: pi"]), record).changes).toEqual([]);
  });

  it("works on JSON and leaves out a spawn provider that the plugin does not know", () => {
    const json = JSON.stringify(parseTeamConfig(file, source));
    const result = mirrorDefinition(".agents/swarm.json", json, recordOf(source, stopAll), { published: json, approved: json });
    expect(JSON.parse(result.text)).toEqual({ ...JSON.parse(json), spawnPolicy: { autoApprove: false, maxDepth: 3 } });
    const other = mirror(source, recordOf(source, policy => { policy.spawn_policy!.allowed_providers = ["unknown", "pi"]; }));
    expect(parse(other.text).spawnPolicy!.allowedProviders).toEqual(["pi"]);
  });

  it("writes only over the compared text, repeats safely and leaves a later edit alone", async () => {
    const root = await mkdtemp(join(tmpdir(), "definition-mirror-"));
    onTestFinished(() => rm(root, { recursive: true, force: true }));
    const path = join(root, file);
    await mkdir(join(root, ".agents/swarms"), { recursive: true });
    const plan = mirror(source, recordOf(source, stopAll));
    expect(await writeMirroredDefinition(root, plan)).toBe("changed");
    await writeFile(path, source);
    for (let attempt = 0; attempt < 2; attempt++) {
      expect(await writeMirroredDefinition(root, plan)).toBe("written");
      expect(await readFile(path, "utf8")).toBe(plan.text);
    }
    const later = source + "# mine\n";
    await writeFile(path, later);
    expect(await writeMirroredDefinition(root, plan)).toBe("changed");
    expect(await readFile(path, "utf8")).toBe(later);
    await expect(writeMirroredDefinition(root, { ...plan, text: source })).rejects.toMatchObject({ reason: "definition_copy_damaged" });
  });
});
