import { readFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { z } from "zod";
import { CreateEditorDraftSchema } from "../shared/create-draft";
import {
  backupAllowsMore, backupDurationMs, BackupWhenSchema, quotaWindows, readableQuotaProviders, sameLaunch,
} from "../shared/member-backup";
import { MemberSchema, ResearchTeamSchema, validateResearch, type ResearchTeam } from "../shared/research-team";
import { SpawnMemberInputSchema } from "../shared/swarm-spawn";
import { SwarmDraftSchema } from "../shared/swarm-draft";
import { gitTeamChanges, mergeGitTeam } from "../shared/git-team";
import { parseTeamConfig, serializeTeamConfig } from "../server/team-config";
import { createTeamEditorDraft, fillTeamEditorDraft, serializeTeamEditorDraft, updateEditorMember } from "../client/team-editor-draft";
import { applyResearch } from "../server/research-team";
import { teamFixture } from "./fixtures/research";
import { createServerFixture } from "./fixtures/team-server";

const backup = { launch: { provider: "other", model: "m" }, when: { failure: { usageLimitOver: "2h", signedOutAfter: "10m" }, quota: { remainingAtMost: 10, resetsLaterThan: "1h" } } };
const withBackup = (value: unknown = backup, index = 0): unknown => {
  const team = teamFixture();
  return { ...team, members: team.members.map((member, i) => i === index ? { ...member, backup: value } : member) };
};

describe("member backup schema", () => {
  it("reads times from 1 minute to 7 days in m, h or d", () => {
    expect(backupDurationMs("10m")).toBe(600_000);
    expect(backupDurationMs(" 2h ")).toBe(7_200_000);
    expect(backupDurationMs("1d")).toBe(86_400_000);
    for (const text of ["0m", "1s", "1.5h", "-1h", "h", "10", "1w", "01m", ""]) expect(backupDurationMs(text)).toBeUndefined();
    const when = (time: string) => BackupWhenSchema.safeParse({ failure: { runtimeLostAfter: time } });
    for (const time of ["1m", "7d", "168h", "10080m"]) expect(when(time).success).toBe(true);
    for (const time of ["0m", "7d1h", "8d", "169h", "10081m", "1s"]) {
      const result = when(time);
      expect(result.success).toBe(false);
      expect(result.error!.issues[0]).toMatchObject({ path: ["failure", "runtimeLostAfter"], params: { kind: "backupDuration" } });
    }
  });

  it("takes a remaining-quota percent from 1 to 50 as a whole number", () => {
    const quota = (remainingAtMost: unknown) => BackupWhenSchema.safeParse({ quota: { remainingAtMost } });
    for (const value of [1, 10, 50]) expect(quota(value).success).toBe(true);
    for (const value of [0, 51, 10.5, "10", null]) expect(quota(value).success).toBe(false);
  });

  it("needs at least one condition and refuses unknown keys", () => {
    for (const when of [{}, { failure: {} }]) {
      const result = BackupWhenSchema.safeParse(when);
      expect(result.success).toBe(false);
      expect(result.error!.issues[0]).toMatchObject({ params: { kind: "backupNoCondition" } });
    }
    expect(BackupWhenSchema.safeParse({ failure: { usageLimitOver: "2h", other: "1h" } }).success).toBe(false);
    expect(BackupWhenSchema.safeParse({ quota: { remainingAtMost: 10, window: "5h" } }).success).toBe(false);
    expect(BackupWhenSchema.safeParse({ failure: { signedOutAfter: "10m" }, later: true }).success).toBe(false);
    expect(MemberSchema.safeParse({ ...teamFixture().members[0], backup: { ...backup, extra: 1 } }).success).toBe(false);
  });

  it("allows a backup without conditions, which only the button uses", () => {
    expect(ResearchTeamSchema.safeParse(withBackup({ launch: backup.launch })).success).toBe(true);
  });

  it("refuses a backup with the primary's provider, model and mode", () => {
    // `lead` runs test/m in mode plan.
    const same = ResearchTeamSchema.safeParse(withBackup({ launch: { provider: " test", model: "m ", modeId: "plan", thinkingOptionId: "high" } }));
    expect(same.success).toBe(false);
    expect(same.error!.issues).toEqual([expect.objectContaining({ path: ["members", 0, "backup", "launch"], params: { kind: "backupSameLaunch" } })]);
    expect(ResearchTeamSchema.safeParse(withBackup({ launch: { provider: "test", model: "m", modeId: "ask" } })).success).toBe(true);
    expect(ResearchTeamSchema.safeParse(withBackup({ launch: { provider: "test", model: "alternative", modeId: "plan" } })).success).toBe(true);
    // No mode on either side is the same mode.
    expect(sameLaunch({ provider: "other", model: "m" }, { provider: "other", model: "m", modeId: "" })).toBe(true);
    expect(ResearchTeamSchema.safeParse(withBackup({ launch: { provider: "other", model: "m" } }, 2)).success).toBe(false);
  });

  it("checks the backup launch against the host catalog like the primary", () => {
    const team = ResearchTeamSchema.parse(withBackup({ launch: { provider: "missing", model: "x" } })) as ResearchTeam;
    const entries = [{ provider: "test", enabled: true, status: "ready", models: [{ id: "m", label: "M" }] },
      { provider: "other", enabled: true, status: "ready", models: [{ id: "m", label: "M" }] }];
    expect(validateResearch(team, entries)).toEqual(["lead (backup): provider missing is unknown on this host"]);
    const model = ResearchTeamSchema.parse(withBackup({ launch: { provider: "other", model: "x" } })) as ResearchTeam;
    expect(validateResearch(model, entries)).toEqual(["lead (backup): model x is not available"]);
    expect(validateResearch(ResearchTeamSchema.parse(withBackup()) as ResearchTeam, entries)).toEqual([]);
  });
});

describe("generated members", () => {
  it("cannot ask for a backup launch when spawned", () => {
    const input = { memberId: "helper", role: { id: "helper", name: "Helper", promptBody: "Help.", grants: [] }, launchSnapshot: { provider: "test", model: "m" } };
    const base = SpawnMemberInputSchema.safeParse(input);
    // The rest of the spawn input is valid; only the backup is refused, with a clear reason.
    if (!base.success) throw new Error(base.error.message);
    const refused = SpawnMemberInputSchema.safeParse({ ...input, backup });
    expect(refused.success).toBe(false);
    expect(refused.error!.issues.map(issue => issue.message)).toContain("Generated members cannot have a backup launch in this version.");
  });
});

describe("modes and quota readings", () => {
  const entries = [
    { provider: "test", defaultModeId: "ask", modes: [{ id: "ask" }, { id: "plan" }, { id: "yolo", isUnattended: true }] },
    { provider: "other", defaultModeId: "full", modes: [{ id: "safe" }, { id: "full", colorTier: "dangerous" }] },
  ];
  it("warns when only the backup runs without asking", () => {
    expect(backupAllowsMore(entries, { provider: "test", model: "m", modeId: "plan" }, { provider: "other", model: "m" })).toBe(true);
    expect(backupAllowsMore(entries, { provider: "test", model: "m" }, { provider: "test", model: "x", modeId: "yolo" })).toBe(true);
    expect(backupAllowsMore(entries, { provider: "test", model: "m", modeId: "yolo" }, { provider: "other", model: "m" })).toBe(false);
    expect(backupAllowsMore(entries, { provider: "test", model: "m" }, { provider: "other", model: "m", modeId: "safe" })).toBe(false);
    // An unknown provider or mode does not count as unattended.
    expect(backupAllowsMore(entries, { provider: "test", model: "m" }, { provider: "new", model: "m" })).toBe(false);
  });

  it("reads quota only from exactly one available entry with that exact provider ID", () => {
    const usage = { providers: [
      { providerId: "claude", status: "available", windows: [{ remainingPct: 40 }, { usedPct: 10 }, {}] },
      { providerId: "codex", status: "available", windows: [{ usedPct: 95 }] },
      { providerId: "codex", status: "available", windows: [{ usedPct: 5 }] },
      { providerId: "pi", status: "unavailable" },
      { providerId: "opencode", status: "available", windows: [{ remainingPct: null, usedPct: null }] },
    ] };
    expect(quotaWindows(usage, "claude")).toEqual([{ remainingPct: 40 }, { usedPct: 10 }]);
    expect(quotaWindows(usage, "claude-work")).toBeUndefined();
    expect(quotaWindows(usage, "codex")).toBeUndefined();
    expect(quotaWindows(usage, "pi")).toBeUndefined();
    expect(quotaWindows(usage, "opencode")).toBeUndefined();
    expect(readableQuotaProviders(usage, Date.now())).toEqual(["claude"]);
  });
});

describe("definition files", () => {
  it("keeps the backup through YAML and JSON round trips", () => {
    const team = ResearchTeamSchema.parse(withBackup());
    for (const file of ["team.yaml", "team.json"]) {
      const text = serializeTeamConfig(file, team);
      expect(ResearchTeamSchema.parse(parseTeamConfig(file, text))).toEqual(team);
    }
    const source = "# Team\n" + serializeTeamConfig("team.yaml", team);
    const edited = { ...team, goal: "New goal" };
    const text = serializeTeamConfig("team.yaml", edited, source);
    expect(text.startsWith("# Team\n")).toBe(true);
    expect((parse(text) as ResearchTeam).members[0]!.backup).toEqual(backup);
  });

  it("an older plugin reads the definition and drops the backup only when it writes it again", () => {
    // Released plugins (v0.5.17 and earlier) parse members with a non-strict object that has no `backup` key.
    const OldMemberSchema = MemberSchema.omit({ backup: true });
    const team = ResearchTeamSchema.parse(withBackup());
    const source = serializeTeamConfig("team.yaml", team);
    const old = z.object({ members: z.array(OldMemberSchema) }).loose().parse(parseTeamConfig("team.yaml", source)) as unknown as ResearchTeam;
    expect(old.members[0]).not.toHaveProperty("backup");
    expect(old.members[0]!.launchSnapshot).toEqual(team.members[0]!.launchSnapshot);
    // An Apply from the older plugin writes its parsed definition over the file, so the backup is removed.
    const rewritten = parse(serializeTeamConfig("team.yaml", old, source)) as ResearchTeam;
    expect(rewritten.members[0]).not.toHaveProperty("backup");
    expect(rewritten.members[0]!.launchSnapshot).toEqual(team.members[0]!.launchSnapshot);
  });
});

describe("Git import", () => {
  it("offers a backup as its own change and applies it only when selected", () => {
    const local = teamFixture(), incoming = ResearchTeamSchema.parse(withBackup()) as ResearchTeam;
    const changes = gitTeamChanges(local, incoming);
    const change = changes.find(entry => entry.kind === "member" && entry.key === "lead")!;
    expect(change).toMatchObject({ field: ["backup"], status: "added", before: null });
    expect(JSON.parse(change.after!)).toEqual(backup);
    expect(mergeGitTeam(local, incoming, changes, []).members[0]).not.toHaveProperty("backup");
    expect(mergeGitTeam(local, incoming, changes, [change.id]).members[0]!.backup).toEqual(backup);
  });

  it("separates a new member's backup from the member", () => {
    const local = teamFixture(), team = teamFixture();
    const incoming = ResearchTeamSchema.parse({ ...team, members: [...team.members,
      { id: "coder-c", roleId: "programmer", launchSnapshot: { provider: "test", model: "m" }, backup }] }) as ResearchTeam;
    const changes = gitTeamChanges(local, incoming).filter(entry => entry.key === "coder-c");
    expect(changes.map(entry => entry.field)).toEqual([[], ["backup"]]);
    expect(JSON.parse(changes[0]!.after!)).not.toHaveProperty("backup");
    expect(mergeGitTeam(local, incoming, changes, [changes[0]!.id]).members.at(-1)).not.toHaveProperty("backup");
    expect(mergeGitTeam(local, incoming, changes, changes.map(entry => entry.id)).members.at(-1)!.backup).toEqual(backup);
    // The backup alone has no member to belong to.
    expect(() => mergeGitTeam(local, incoming, changes, [changes[1]!.id])).toThrow(/Missing member: coder-c/);
  });
});

describe("editor", () => {
  it("keeps an unfinished backup in a resumable draft and removes the key with the backup", () => {
    const draft = createTeamEditorDraft(ResearchTeamSchema.parse(withBackup()) as ResearchTeam);
    expect(serializeTeamEditorDraft(draft).team.members[0]!.backup).toEqual(backup);
    const unfinished = updateEditorMember(draft, draft.members[0]!.rowKey, { backup: { launch: { provider: "", model: "" },
      when: { failure: { usageLimitOver: "2" }, quota: { remainingAtMost: 0, resetsLaterThan: "" } } } });
    expect(CreateEditorDraftSchema.safeParse(unfinished).success).toBe(true);
    expect(ResearchTeamSchema.safeParse(serializeTeamEditorDraft(unfinished).team).success).toBe(false);
    const removed = updateEditorMember(unfinished, draft.members[0]!.rowKey, { backup: undefined });
    expect(removed.members[0]).not.toHaveProperty("backup");
    expect(serializeTeamEditorDraft(removed).team.members[0]).not.toHaveProperty("backup");
  });

  it("turns only a whole number from 1 to 50 into a threshold and refuses everything else as typed", () => {
    const draft = createTeamEditorDraft(ResearchTeamSchema.parse(withBackup()) as ResearchTeam);
    const typed = (remainingAtMost: string | number) => {
      const next = updateEditorMember(draft, draft.members[0]!.rowKey, { backup: { launch: backup.launch, when: { quota: { remainingAtMost } } } });
      // The draft is saved and opened again exactly as typed; an older draft holds a number.
      expect(CreateEditorDraftSchema.parse(JSON.parse(JSON.stringify(next))).members[0]!.backup!.when!.quota!.remainingAtMost).toBe(remainingAtMost);
      return ResearchTeamSchema.safeParse(serializeTeamEditorDraft(next).team);
    };
    for (const [text, value] of [["1", 1], ["50", 50], [" 10 ", 10], [10, 10]] as const) expect(typed(text).data!.members[0]!.backup!.when!.quota!.remainingAtMost).toBe(value);
    for (const text of ["", "0", "51", "1.5", "-1", "+5", "10%", "1e1", "0x10", "010", "2a5", "٥", 0, 1.5]) {
      const result = typed(text);
      expect(result.success, String(text)).toBe(false);
      expect(result.error!.issues[0]!.path).toEqual(["members", 0, "backup", "when", "quota", "remainingAtMost"]);
    }
  });

  it("is never filled by the Swarm drafter", () => {
    const draft = { roles: [{ id: "anchor", name: "Anchor", promptText: "Lead." }], members: [{ id: "lead", roleId: "anchor", launch: { provider: "test", model: "m" } }], orchestratorMemberId: "lead", rationale: "r" };
    const parsed = SwarmDraftSchema.safeParse(draft);
    if (!parsed.success) throw new Error(parsed.error.message);
    expect(SwarmDraftSchema.safeParse({ ...draft, members: [{ ...draft.members[0], backup }] }).success).toBe(false);
    const filled = fillTeamEditorDraft(createTeamEditorDraft({ ...teamFixture(), members: [], roles: [], orchestratorMemberId: "" }, {}, false), parsed.data);
    expect(filled.members.every(member => !("backup" in member))).toBe(true);
  });
});

describe("Apply", () => {
  it("saves a backup without reloading or recreating sessions, and checks its launch on this host", async () => {
    const fixture = await createServerFixture();
    try {
      const team = ResearchTeamSchema.parse({ version: 2, id: "research", workspace: "research", commonPromptFiles: [], orchestratorMemberId: "lead",
        roles: [{ id: "anchor", name: "Anchor", promptFiles: [] }], members: [{ id: "lead", roleId: "anchor", launchSnapshot: { provider: "test", model: "m" } }] }) as ResearchTeam;
      const first = await applyResearch({ workspaceId: "wks", team, bindings: {} }, fixture.ctx);
      const creates = fixture.creates.length, reloads = fixture.reloads.length;
      const added = { ...team, members: [{ ...team.members[0]!, backup: { launch: { provider: "other", model: "alternative" }, when: { failure: { signedOutAfter: "10m" } } } }] };
      const second = await applyResearch({ workspaceId: "wks", team: added, bindings: {} }, fixture.ctx);
      expect(fixture.creates.length).toBe(creates);
      expect(fixture.reloads.length).toBe(reloads);
      expect(second.liveUpdates ?? []).toEqual([]);
      expect((parse(await readFile(second.file, "utf8")) as ResearchTeam).members[0]!.backup).toEqual(added.members[0]!.backup);
      expect(first.file).toBe(second.file);
      const missing = { ...team, members: [{ ...team.members[0]!, backup: { launch: { provider: "missing", model: "m" } } }] };
      await expect(applyResearch({ workspaceId: "wks", team: missing, bindings: {} }, fixture.ctx)).rejects.toThrow(/lead \(backup\): provider missing/);
    } finally { await fixture.cleanup(); }
  });
});
