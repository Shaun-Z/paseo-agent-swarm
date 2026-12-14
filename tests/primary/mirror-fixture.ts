import { expect } from "vitest";
import { contentDigest } from "../../server/primary/content-bundles";
import { saveDefinitionCopy } from "../../server/primary/definition-copies";
import type { HandbackRecord } from "../../server/primary/downgrade";
import type { FenceStore } from "../../server/primary/fence-store";
import { finishImportedMembers, saveImportedMembers } from "../../server/primary/generated-sessions";
import { NativeMirror, type EndedMember, type MirrorReader, type MirrorWriter } from "../../server/primary/native-mirror";
import type { NativeSession } from "../../server/primary/session-mirror";
import { policyProjection } from "../../server/shadow/policy";
import { parseTeamConfig } from "../../server/team-config";
import { ResearchTeamSchema } from "../../shared/research-team";

type Handback = HandbackRecord["handback"];
export const file = ".agents/swarms/fixture.yaml";
export const source = `version: 2
id: team
workspace: fixture
orchestratorMemberId: lead
roles:
  - { id: anchor, name: Anchor }
members:
  - { id: lead, roleId: anchor, launchSnapshot: { provider: claude, model: big } }
spawnPolicy:
  autoApprove: true # spawn freely
`;
export const stopped = source.replace("autoApprove: true", "autoApprove: false");
/** Every change that the hand-back makes, in order. */
export const everything = ["numbers", "archive agent-one", "archive agent-left", "archive agent-two", "receipts", "runtime", "definition"];
/** Every place to stop: before or after each change reached the native side. */
export const stops = everything.flatMap((name, at) => [[name, at, false], [name, at, true]] as const);

/** What the kernel records for this definition after a Stop All that ended `one` and `two`. */
export function stoppedRecord(text = source): Pick<Handback, "policy" | "intents" | "lineage" | "deliveries"> {
  const { policy } = policyProjection(ResearchTeamSchema.parse(parseTeamConfig(file, text)));
  const intent = (index: number, kind: Handback["intents"][number]["kind"], member_id: string, replay_key: string, agent_id?: string): Handback["intents"][number] => ({
    intent_id: `int_${String(index).padStart(26, "0")}`, kind, member_id, generation: 1, replay_key, state: { before: "pending", after: "failed" },
    reason: "switch_abandoned", outcome_unknown: false, ...(agent_id && { binding: { kind: "paseo", agent_id } }) });
  return { deliveries: [], lineage: [], policy: { ...policy, spawn_policy: { auto_approve: false, max_generated_members: 6, max_depth: 2,
    allowed_providers: ["claude", "codex", "antigravity", "antigravity-cli", "pi", "opencode"] } } as Handback["policy"],
    intents: [intent(1, "archive", "one", "stop-one", "agent-one"), intent(2, "cleanup", "one", "failed"), intent(3, "cleanup", "two", "lost")] };
}

/** Save what a cutover of this Swarm leaves next to the fence. */
export async function saveCutover(fence: FenceStore, text = source) {
  await saveDefinitionCopy(fence, { revision: 3, file, origin: { kind: "cutover", operationId: "cutover" } }, text);
  await saveImportedMembers(fence, "cutover", [{ memberId: "one", agentId: "agent-one" }, { memberId: "two", agentId: "agent-two" }]);
  await finishImportedMembers(fence, "cutover", 3, async () => [{ member_id: "one", generation: 1 }, { member_id: "two", generation: 1 }]);
}

/** An in-memory native side. Stop All ended `one` and `two`; `failed` left an unbound session and `lost` is unknown. */
export function nativeSide(text = source) {
  const native = { text, lastSeq: 0, receipts: ["one", "two"], generatedRoles: ["role-one", "role-two"], runtime: ["lead", "one", "two"],
    ended: new Map<string, EndedMember>(),
    sessions: new Map<string, NativeSession>(["lead", "one", "two"].map(memberId => [`agent-${memberId}`, { state: "live", teamId: "team", memberId }])) };
  native.sessions.set("agent-left", { state: "live", teamId: "team", memberId: "one" });
  const log: string[] = [];
  const crash = { at: Infinity, after: false, calls: 0 };
  /** Stop before or after one change reached the native side. */
  const step = (name: string, change: () => void) => {
    const now = crash.calls++ === crash.at;
    if (now && !crash.after) throw new Error("fixture crash");
    log.push(name);
    change();
    if (now) throw new Error("fixture crash");
  };
  const reader: MirrorReader = {
    definition: async () => native.text,
    members: async () => ({ runtime: native.runtime.map(memberId => ({ memberId, agentId: `agent-${memberId}` })),
      receipts: native.receipts.map(id => ({ key: `receipt-${id}`, members: [id], sessions: new Map([[`agent-${id}`, id]]) })), generatedRoles: native.generatedRoles }),
    session: async agentId => native.sessions.get(agentId) ?? { state: "gone" },
    labelled: async () => ["agent-two", "agent-hint"],
  };
  const writer: MirrorWriter = {
    archive: async agentId => step(`archive ${agentId}`, () => { native.sessions.set(agentId, { state: "archived" }); }),
    removeMembers: async (_row, { receipts, runtimeRemovals }) => {
      step("receipts", () => { native.receipts = native.receipts.filter(id => !receipts.some(item => item.memberId === id)); });
      step("runtime", () => { native.runtime = native.runtime.filter(id => !runtimeRemovals.some(item => item.memberId === id)); });
    },
    recordEnded: async (_row, members) => { for (const member of members) native.ended.set(member.eventId, member); },
    writeDefinition: async (_row, { before, after, text }) => {
      const now = contentDigest(native.text);
      if (now === after) return "written";
      if (now !== before) return "changed";
      step("definition", () => { native.text = text; });
      return "written";
    },
    continueNumbers: async (_row, lastSeq) => {
      if (native.lastSeq < lastSeq) step("numbers", () => { native.lastSeq = lastSeq; });
    },
  };
  /** Sessions that the host can find by the replay key of their create. */
  const created = new Map([["failed", "agent-left"]]);
  const open = () => new NativeMirror(reader, writer, async key => {
    const agent_id = created.get(key);
    return agent_id ? { state: "completed", fingerprint: "f", outcome: { kind: "bound", binding: { kind: "paseo", agent_id }, ready: true, evidence: "e" } }
      : { state: "unknown" };
  });
  return { native, log, crash, created, reader, writer, open };
}
/** The number in the header of every fixture record. */
export const lastOriginSeq = 9;
export type NativeSide = ReturnType<typeof nativeSide>;
export const liveSessions = ({ native }: Pick<NativeSide, "native">) =>
  [...native.sessions].filter(([, session]) => session.state === "live").map(([id]) => id);
export function expectResult(x: Pick<NativeSide, "native">, text = stopped) {
  expect(x.native).toMatchObject({ text, lastSeq: lastOriginSeq, receipts: [], runtime: ["lead"] });
  expect(liveSessions(x)).toEqual(["agent-lead"]);
  // One entry for each member, whatever number of attempts the hand-back took.
  expect([...x.native.ended.values()].map(item => item.memberId).sort()).toEqual(["one", "two"]);
}
