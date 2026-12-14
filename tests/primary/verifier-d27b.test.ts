import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { finishGeneratedApproval, generatedHash, generatedPromptFile, generatedStore, writeGeneratedIntent, type GeneratedIntent } from "../../server/generated-layer";
import { generatedMemberProfile } from "../../server/generated-members";
import { EffectsBlocked } from "../../server/primary/attachment";
import { paseoMirrorReader } from "../../server/primary/native-mirror";
import { applyResearch } from "../../server/research-team";
import { createServerFixture } from "../fixtures/team-server";
import { teamFixture } from "../fixtures/research";
import { addGeneratedMember } from "../fixtures/generated-member";
import { contentDigest } from "../../server/primary/content-bundles";
import { DefinitionRefused, mirrorDefinition } from "../../server/primary/definition-mirror";
import type { HandbackRecord } from "../../server/primary/downgrade";
import type { FenceStore } from "../../server/primary/fence-store";
import { readMirrorRecord } from "../../server/primary/mirror-record";
import type { Enrolment } from "../../server/shadow/control-store";
import { file, lastOriginSeq, nativeSide, saveCutover, source, stopped, stoppedRecord } from "./mirror-fixture";

const row = { projectId: "project", workspaceId: "workspace", teamId: "team", definition: file } as Enrolment;
const handback_digest = contentDigest("hand-back");
const committedAt = "2026-12-01T00:00:00.000Z";

async function setupMirror(opts: {
  extraRoles?: { role_id: string; grants?: string[] }[];
  extraMembers?: { member_id: string; role_id: string; provider: string }[];
  generatedRoles?: string[];
  concurrency?: { per_provider: number; expiry_minutes: number };
}) {
  const root = await mkdtemp(join(tmpdir(), "d27b-"));
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  const directory = join(root, "fence-fixture");
  await mkdir(directory, { mode: 0o700 });
  const fence = { root, directory, scope: { swarmId: "swarm", kernelHome: root } } as unknown as FenceStore;
  await saveCutover(fence, source);

  const side = nativeSide();
  const base = stoppedRecord();
  const record = {
    format: 1,
    consumed: null,
    handback_digest,
    handback: {
      header: { last_origin_seq: lastOriginSeq, committed_at_ms: Date.parse(committedAt) },
      ...base,
      policy: {
        ...base.policy,
        ...(opts.concurrency && { concurrency: opts.concurrency }),
        roles: [...base.policy.roles, ...(opts.extraRoles ?? [])],
        members: [...base.policy.members, ...(opts.extraMembers ?? [])],
      },
    },
  } as unknown as HandbackRecord;

  const origMembers = side.reader.members.bind(side.reader);
  side.reader.members = async (r, f) => ({ ...(await origMembers(r, f)), generatedRoles: opts.generatedRoles ?? [] });

  return {
    ...side,
    fence,
    record,
    decide: (phase: "before" | "after") => side.open().decide(fence, row, record.handback, contentDigest(source), async () => false, phase),
    apply: () => side.open().apply(fence, row, record, contentDigest(source)),
  };
}

describe("D2-7b verifier specification tests", () => {
  it("skips a Role only in the kernel record when it is in generatedRoles and no record member uses it (AC 1, 2)", async () => {
    const x = await setupMirror({
      extraRoles: [{ role_id: "gen-a", grants: ["team.message"] }],
      generatedRoles: ["gen-a"],
    });
    const decided = await x.decide("before");
    expect(decided.definition.text).toBe(stopped);
    expect(decided.definition.changes).not.toContain("roles.gen-a");
    await expect(x.apply()).resolves.toMatchObject({ done: true, lost: [], generatedRoles: ["gen-a"] });
    expect(x.native.text).toBe(stopped);
  });

  it("refuses unknown Roles, Roles used by a record member, and other uncovered fields/conflicts (AC 3, 5)", async () => {
    const unknown = await setupMirror({ extraRoles: [{ role_id: "mystery" }], generatedRoles: ["gen-a"] });
    await expect(unknown.decide("before")).rejects.toMatchObject({
      reason: "definition_copy_missing",
      fields: ["roles.mystery"],
      message: expect.stringContaining("roles.mystery"),
    });

    const used = await setupMirror({
      extraRoles: [{ role_id: "gen-a" }],
      extraMembers: [{ member_id: "gen-a", role_id: "gen-a", provider: "claude" }],
      generatedRoles: ["gen-a"],
    });
    await expect(used.decide("before")).rejects.toBeInstanceOf(DefinitionRefused);

    const base = stoppedRecord();
    const policyWithForeign = {
      ...base.policy,
      roles: [...base.policy.roles, { role_id: "foreign-role" }],
    };
    expect(() =>
      mirrorDefinition(file, source, policyWithForeign, { published: source, approved: source, generatedRoles: ["gen-a"] }),
    ).toThrow(/roles\.foreign-role/);

    // Uncovered member alongside a skipped generated Role still refuses.
    const extraMember = await setupMirror({
      extraRoles: [{ role_id: "gen-a" }],
      extraMembers: [{ member_id: "extra", role_id: "anchor", provider: "claude" }],
      generatedRoles: ["gen-a"],
    });
    await expect(extraMember.decide("before")).rejects.toMatchObject({
      reason: "definition_copy_missing",
      fields: ["members.extra"],
    });
  });

  it("refuses unreadable receipts with native_unverified in both phase before and phase after (AC 4)", async () => {
    const x = await setupMirror({ extraRoles: [{ role_id: "gen-a" }], generatedRoles: ["gen-a"] });
    x.reader.members = async () => {
      throw new EffectsBlocked("native_unverified");
    };
    await expect(x.decide("before")).rejects.toMatchObject({ reason: "native_unverified" });
    await expect(x.decide("after")).rejects.toMatchObject({ reason: "native_unverified" });
  });

  it("uses saved generatedRoles on repeat after definition edit and after a crash when receipts are already retired (AC 8)", async () => {
    const x = await setupMirror({
      extraRoles: [{ role_id: "gen-a" }],
      generatedRoles: ["gen-a"],
    });
    let writes = 0;
    const origWrite = x.writer.writeDefinition.bind(x.writer);
    x.writer.writeDefinition = async (r, def) => {
      writes += 1;
      if (writes === 1) {
        // Edit an unrelated field (concurrency) on disk so writeDefinition returns "changed" and apply retries,
        // and retire the receipts so reader.members now returns generatedRoles: [].
        x.native.text = `${source}# comment\n`;
        const origMembers = x.reader.members.bind(x.reader);
        x.reader.members = async (rr, f) => ({ ...(await origMembers(rr, f)), generatedRoles: [] });
        return "changed" as const;
      }
      return origWrite(r, def);
    };

    const res = await x.apply();
    expect(res.done).toBe(true);
    expect(res.generatedRoles).toEqual(["gen-a"]);
    expect((await readMirrorRecord(x.fence, handback_digest))?.generatedRoles).toEqual(["gen-a"]);

    // Simulate a crash after MirrorRecord was saved (done: false, generatedRoles: ["gen-a"]),
    // then resume apply when reader.members returns [] (receipts already retired).
    const y = await setupMirror({
      extraRoles: [{ role_id: "gen-a" }],
      generatedRoles: ["gen-a"],
    });
    const origApply = y.writer.writeDefinition.bind(y.writer);
    let crashed = false;
    y.writer.writeDefinition = async (r, def) => {
      if (!crashed) {
        crashed = true;
        throw new Error("simulated crash before done: true");
      }
      return origApply(r, def);
    };
    await expect(y.apply()).rejects.toThrow("simulated crash");
    // Now receipts are retired (generatedRoles: []).
    const origYMembers = y.reader.members.bind(y.reader);
    y.reader.members = async (rr, f) => ({ ...(await origYMembers(rr, f)), generatedRoles: [] });
    const resumed = await y.apply();
    expect(resumed.done).toBe(true);
    expect(resumed.generatedRoles).toEqual(["gen-a"]);
  });

  it("NativeReader.members includes approved/removed receipt Roles and excludes failed or retired receipts (7b_non_approved_receipt_roles)", async () => {
    const f = await createServerFixture();
    try {
      const def = teamFixture();
      await applyResearch({ workspaceId: "wks", team: def, bindings: {} }, f.ctx);
      const live = await addGeneratedMember(f, def.id, "gen-live", "live-role");
      const retiredMember = await addGeneratedMember(f, def.id, "gen-ended", "ended-role");
      await retiredMember.retire();

      // Add a failed (non-approved) receipt whose Role must NOT enter generatedRoles.
      const store = await generatedStore(f.root, "prj_1", def.id, true);
      const proposalId = randomUUID();
      const key = `${proposalId}.1`;
      const promptFile = generatedPromptFile(store, "failed-role", key);
      await mkdir(dirname(join(f.root, promptFile)), { recursive: true });
      await writeFile(join(f.root, promptFile), "Prompt");
      const createdAt = new Date().toISOString();
      const selection = { proposalId, sequence: 1, compositionId: "spawn", overrides: {}, createdAt, proposalHash: generatedHash({ kind: "spawn", proposalId }) };
      const failedIntent = {
        projectId: "prj_1",
        workspaceId: "wks",
        teamId: def.id,
        policyRevision: 1,
        orchestratorMemberId: "lead",
        proposalId,
        selection,
        selectionHash: generatedHash(selection),
        approvedAt: createdAt,
        tier: "custom",
        parent: { memberId: "lead", agentId: f.agents[0]!.id, depth: 1 },
        roles: [{ id: "failed-role", name: "failed-role", grants: [], promptFiles: [promptFile], promptHash: generatedHash("Prompt") }],
        members: [await generatedMemberProfile(f.ctx.paseo, { id: "gen-fail", name: "gen-fail", roleId: "failed-role" }, { provider: "claude", model: "sonnet", modeId: "default" }, [])],
      } as unknown as GeneratedIntent;
      await writeGeneratedIntent(store, failedIntent);
      await finishGeneratedApproval(store, key, "failed");

      const reader = paseoMirrorReader(f.ctx.paseo);
      const enrolment = { projectId: "prj_1", workspaceId: "wks", teamId: def.id, definition: ".agents/swarms/research.yaml" } as Enrolment;
      const text = await readFile(join(f.root, ".agents/swarms/research.yaml"), "utf8");
      const { generatedRoles } = await reader.members(enrolment, text);
      expect(generatedRoles).toContain(live.roleId);
      expect(generatedRoles).toContain(retiredMember.roleId);
      expect(generatedRoles).not.toContain("failed-role");
    } finally {
      await f.cleanup();
    }
  });
});
