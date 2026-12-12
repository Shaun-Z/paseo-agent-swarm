import { describe, expect, it, vi } from "vitest";
import { decideSessions, SessionsRefused, type MemberRecord, type NativeSession, type SessionSource } from "../../server/primary/session-mirror";

type Intent = MemberRecord["intents"][number];
let sequence = 0;
function intent(kind: Intent["kind"], replay_key: string, patch: Partial<Intent> = {}): Intent {
  return { intent_id: `int_${(++sequence).toString().padStart(26, "0")}`, kind, member_id: "helper", generation: 1, replay_key,
    state: { before: "pending", after: "failed" }, reason: "switch_abandoned", outcome_unknown: false, ...patch } as Intent;
}
const paseo = (agent_id: string) => ({ kind: "paseo" as const, agent_id });

/** A configured `lead` and a generated `helper` from one native approval, both with a running session. */
function setup(options: { live?: [string, number][]; intents?: Intent[]; members?: string[] } = {}) {
  const record: MemberRecord = {
    policy: { members: (options.members ?? ["lead"]).map(member_id => ({ member_id, role_id: "role", provider: "claude" })) },
    lineage: (options.live ?? [["helper", 1]]).map(([member_id, generation]) => ({ member_id, generation, state: "active" as const })),
    intents: options.intents ?? [],
  };
  const sessions = new Map<string, NativeSession>(Object.entries({ "agent-lead": "lead", "agent-helper": "helper" })
    .map(([agentId, memberId]) => [agentId, { state: "live", teamId: "team", memberId }]));
  const source = {
    teamId: "team", runtime: [{ memberId: "lead", agentId: "agent-lead" }, { memberId: "helper", agentId: "agent-helper" }],
    receipts: [{ key: "receipt", members: ["helper"], sessions: new Map([["agent-helper", "helper"]]) }],
    generated: [{ memberId: "helper", generation: 1, agentId: "agent-helper" }] as SessionSource["generated"],
    accepted: new Set(["lead"]), created: new Map<string, string>(),
    session: vi.fn(async (agentId: string) => sessions.get(agentId) ?? { state: "gone" as const }),
    labelled: vi.fn(async (): Promise<readonly string[]> => []),
    lookup: vi.fn<SessionSource["lookup"]>(async () => ({ state: "unknown" })),
  };
  return { record, source, sessions, decide: () => decideSessions(record, source, "after"),
    before: () => decideSessions(record, source, "before") };
}
const nothing = { archive: [], runtimeRemovals: [], receipts: [], mayStillRun: [], unexplained: [], inUse: [], mislabelled: [], withoutReceipt: [] };
async function refusal(work: Promise<unknown>) {
  const error = await work.then(() => undefined, (reason: unknown) => reason);
  if (!(error instanceof SessionsRefused)) throw error ?? new Error("The decision did not refuse.");
  return { reason: error.reason, members: error.members };
}

describe("session mirror", () => {
  it("changes nothing when every member stays", async () => {
    const x = setup();
    await expect(x.decide()).resolves.toEqual(nothing);
    expect(x.source.lookup).not.toHaveBeenCalled();
  });

  it("ends a terminated generated member by its exact session, with or without an open archive", async () => {
    for (const intents of [[], [intent("archive", "stop", { binding: paseo("agent-helper") })]]) {
      const x = setup({ live: [], intents });
      await expect(x.decide()).resolves.toEqual({ ...nothing,
        archive: [{ agentId: "agent-helper", memberId: "helper", generation: 1, replayKeys: intents.map(() => "stop") }],
        runtimeRemovals: [{ memberId: "helper", agentId: "agent-helper" }], receipts: [{ key: "receipt", memberId: "helper" }] });
    }
  });

  it("tells a reused member ID from the terminated one by generation and agent ID", async () => {
    const x = setup({ live: [["helper", 2]] });
    x.source.runtime[1]!.agentId = "agent-second";
    x.source.receipts.push({ key: "second", members: ["helper"], sessions: new Map([["agent-second", "helper"]]) });
    x.source.generated = [...x.source.generated!, { memberId: "helper", generation: 2, agentId: "agent-second" }];
    x.sessions.set("agent-second", { state: "live", teamId: "team", memberId: "helper" });
    await expect(x.decide()).resolves.toMatchObject({ archive: [{ agentId: "agent-helper" }], runtimeRemovals: [],
      receipts: [{ key: "receipt", memberId: "helper" }] });
    // A runtime file that still names the old session does not protect it.
    x.source.runtime[1]!.agentId = "agent-helper";
    await expect(x.decide()).resolves.toMatchObject({ archive: [{ agentId: "agent-helper" }],
      runtimeRemovals: [{ memberId: "helper", agentId: "agent-helper" }] });
  });

  it("leaves a generated member alone that the kernel never held, and reports it", async () => {
    for (const generated of [undefined, []]) {
      const x = setup({ live: [] });
      x.source.generated = generated;
      await expect(x.decide()).resolves.toEqual({ ...nothing, unexplained: [{ memberId: "helper", agentId: "agent-helper" }] });
      x.source.runtime.pop();
      await expect(x.decide()).resolves.toEqual({ ...nothing, unexplained: [{ memberId: "helper" }] });
    }
  });

  it("ends a configured member that a policy commit removed, and keeps configured members after a Stop All", async () => {
    const x = setup({ members: ["other"] });
    await expect(x.decide()).resolves.toEqual({ ...nothing, archive: [{ agentId: "agent-lead", memberId: "lead", replayKeys: [] }],
      runtimeRemovals: [{ memberId: "lead", agentId: "agent-lead" }] });
    // Without a copy that lists the member, its absence from the record proves nothing.
    x.source.accepted.clear();
    await expect(x.decide()).resolves.toEqual({ ...nothing, unexplained: [{ memberId: "lead", agentId: "agent-lead" }] });
    const stopped = await setup({ live: [] }).decide();
    expect(stopped.archive.map(item => item.agentId)).toEqual(["agent-helper"]);
    expect(stopped.runtimeRemovals.map(item => item.memberId)).toEqual(["helper"]);
  });

  describe("cleanup", () => {
    const cleanup = () => setup({ intents: [intent("cleanup", "attempt")] });
    const leftover = { ...nothing, archive: [{ agentId: "agent-left", memberId: "helper", generation: 1, replayKeys: ["attempt"] }] };

    it("takes the session from the receipt, else from the native lookup", async () => {
      const saved = cleanup();
      saved.source.created.set("attempt", "agent-left");
      await expect(saved.decide()).resolves.toEqual(leftover);
      expect(saved.source.lookup).not.toHaveBeenCalled();
      const looked = cleanup();
      looked.source.lookup.mockResolvedValue({ state: "completed", fingerprint: "f",
        outcome: { kind: "bound", binding: paseo("agent-left"), ready: true, evidence: "e" } });
      await expect(looked.decide()).resolves.toEqual(leftover);
    });

    it("has nothing to do when the session provably never started or the cleanup is done", async () => {
      const x = cleanup();
      x.source.lookup.mockResolvedValue({ state: "not_attempted" });
      await expect(x.decide()).resolves.toEqual(nothing);
      const done = setup({ intents: [intent("create", "attempt", { reason: "superseded", outcome_unknown: true } as Partial<Intent>),
        intent("cleanup", "attempt", { state: { before: "dispatching", after: "done" } })] });
      done.source.created.set("attempt", "agent-left");
      await expect(done.decide()).resolves.toEqual(nothing);
      expect(done.source.lookup).not.toHaveBeenCalled();
    });

    it("reports what nobody can tell, with unused candidates only, and archives none of them", async () => {
      const x = cleanup();
      x.source.labelled.mockResolvedValue(["agent-helper", "agent-unknown"]);
      const result = await x.decide();
      expect(result).toEqual({ ...nothing, mayStillRun: [{ memberId: "helper", generation: 1, replayKey: "attempt",
        intentId: x.record.intents[0]!.intent_id, candidates: ["agent-unknown"] }] });
    });

    it("stops when the host cannot answer, instead of reporting the session as unknown", async () => {
      const x = cleanup();
      x.source.lookup.mockRejectedValue(new Error("host offline"));
      await expect(x.decide()).rejects.toThrow("host offline");
    });
  });

  describe.each(["create", "reset", "rebind"] as const)("%s that never bound its session", kind => {
    const attempt = (live: [string, number][]) => {
      const x = setup({ live, intents: [intent(kind, "attempt", { state: { before: "dispatching", after: "uncertain" }, outcome_unknown: true })] });
      x.sessions.set("agent-left", { state: "live", teamId: "team", memberId: "helper" });
      return x;
    };
    const known = { state: "completed" as const, fingerprint: "f",
      outcome: { kind: "bound" as const, binding: paseo("agent-left"), ready: true, evidence: "e" } };

    it("archives the exact session of a terminated member, from the receipt or the lookup", async () => {
      for (const from of ["receipt", "lookup"]) {
        const x = attempt([]);
        if (from === "receipt") x.source.created.set("attempt", "agent-left");
        else x.source.lookup.mockResolvedValue(known);
        const { archive, mayStillRun } = await x.decide();
        expect(archive.map(({ agentId }) => agentId)).toEqual(["agent-left", "agent-helper"]);
        expect(mayStillRun).toEqual([]);
        x.sessions.set("agent-left", { state: "live", teamId: "other", memberId: "helper" });
        await expect(x.decide()).resolves.toMatchObject({ archive: [{ agentId: "agent-helper" }], mislabelled: [{ agentId: "agent-left" }] });
      }
    });

    it("archives nothing while the member stays, and lists the session unless it is the current one or has ended", async () => {
      const x = attempt([["helper", 1]]);
      const { intent_id: intentId } = x.record.intents[0]!;
      x.source.lookup.mockResolvedValue(known);
      await expect(x.decide()).resolves.toEqual({ ...nothing,
        mayStillRun: [{ memberId: "helper", generation: 1, agentId: "agent-left", intentId, replayKey: "attempt", candidates: [] }] });
      x.sessions.set("agent-left", { state: "archived" });
      await expect(x.decide()).resolves.toEqual(nothing);
      x.source.created.set("attempt", "agent-helper");
      await expect(x.decide()).resolves.toEqual(nothing);
    });

    it("lists the attempt when neither source can tell", async () => {
      const x = attempt([["helper", 1]]);
      const { mayStillRun, archive } = await x.decide();
      expect(archive).toEqual([]);
      expect(mayStillRun).toMatchObject([{ memberId: "helper", replayKey: "attempt", candidates: [] }]);
      expect(mayStillRun[0]).not.toHaveProperty("agentId");
    });
  });

  it("does not ask about an attempt that provably never ran", async () => {
    const x = setup({ intents: [intent("create", "attempt")] });
    await expect(x.decide()).resolves.toEqual(nothing);
    expect(x.source.lookup).not.toHaveBeenCalled();
  });

  it("treats an uncertain archive or cleanup like an abandoned one", async () => {
    for (const kind of ["archive", "cleanup"] as const) {
      const x = setup({ live: [], intents: [intent(kind, "stop", { state: { before: "dispatching", after: "uncertain" }, outcome_unknown: true,
        ...(kind === "archive" && { binding: paseo("agent-helper") }) })] });
      x.source.created.set("stop", "agent-helper");
      await expect(x.decide()).resolves.toMatchObject({ archive: [{ agentId: "agent-helper", replayKeys: ["stop"] }], mayStillRun: [] });
    }
  });

  it("leaves a session with the member that uses it, and only refuses while the kernel is in charge", async () => {
    const used = { memberId: "former", agentId: "agent-lead", usedBy: "lead" };
    const x = setup({ intents: [intent("archive", "stop", { member_id: "former", binding: paseo("agent-lead") })] });
    expect(await refusal(x.before())).toEqual({ reason: "session_in_use", members: [used] });
    await expect(x.decide()).resolves.toEqual({ ...nothing, inUse: [used] });
    // The former member's own entry goes, and the entry of the member that uses the session stays.
    x.source.runtime.push({ memberId: "former", agentId: "agent-lead" });
    await expect(x.decide()).resolves.toEqual({ ...nothing, inUse: [used], runtimeRemovals: [{ memberId: "former", agentId: "agent-lead" }] });
    // A cleanup has nothing left to remove then.
    const y = setup({ intents: [intent("cleanup", "stop", { member_id: "former" })] });
    y.source.created.set("stop", "agent-lead");
    await expect(y.before()).resolves.toEqual(nothing);
    await expect(y.decide()).resolves.toEqual(nothing);
  });

  it("handles a live generated member without its exact native approval", async () => {
    const helper = { memberId: "helper", agentId: "agent-helper" };
    const missing = setup();
    missing.source.receipts = [];
    const other = setup();
    other.source.receipts[0]!.sessions = new Map([["agent-other", "helper"]]);
    for (const x of [missing, other]) {
      expect(await refusal(x.before())).toEqual({ reason: "generated_without_receipt", members: [helper] });
      await expect(x.decide()).resolves.toEqual({ ...nothing, withoutReceipt: [helper] });
    }
  });

  it("begins while a generated member is still being created, and reports it if it never got a session", async () => {
    const x = setup();
    x.record.lineage = [{ member_id: "helper", generation: 1, state: "admitted" }];
    Object.assign(x.source, { receipts: [], generated: [] });
    x.source.runtime.pop();
    await expect(x.before()).resolves.toEqual(nothing);
    await expect(x.decide()).resolves.toEqual({ ...nothing, withoutReceipt: [{ memberId: "helper" }] });
  });

  it("never archives a session with other labels, and accepts a missing session", async () => {
    const helper = { memberId: "helper", agentId: "agent-helper" };
    for (const live of [[], [["helper", 1]]] as [string, number][][]) {
      for (const labels of [{ teamId: "other", memberId: "helper" }, { teamId: "team", memberId: "other" }, { teamId: "team" }]) {
        const x = setup({ live });
        x.sessions.set("agent-helper", { state: "live", ...labels });
        expect(await refusal(x.before())).toEqual({ reason: "session_labels", members: [helper] });
        // A terminated member still loses its entry and its approval, so that it cannot come back.
        await expect(x.decide()).resolves.toEqual({ ...nothing, mislabelled: [helper],
          ...(!live.length && { runtimeRemovals: [helper], receipts: [{ key: "receipt", memberId: "helper" }] }) });
      }
      for (const state of ["gone", "archived"] as const) {
        const x = setup({ live });
        x.sessions.set("agent-helper", { state });
        await expect(x.before()).resolves.toMatchObject({ archive: live.length ? [] : [{ agentId: "agent-helper" }] });
      }
    }
  });
});
