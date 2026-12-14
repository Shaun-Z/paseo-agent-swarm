import { realpath } from "node:fs/promises";
import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import { MEMBER_LABEL, PackageResearchTeamSchema, ResearchTeamSchema, TEAM_LABEL } from "../../shared/research-team";
import { swarmPackageDirectory } from "../../shared/swarm-paths";
import { recordGeneratedEvent } from "../generated-events";
import { finishGeneratedApproval, generatedApprovalState, generatedEntries, generatedHash, generatedStore, writeGeneratedMirror } from "../generated-layer";
import type { KernelV03Connection } from "../kernel-client";
import { assertNoPendingMigration } from "../migration-guard";
import { allPages } from "../pagination";
import { projectImportText, writeProjectFile } from "../project-files";
import type { Enrolment } from "../shadow/control-store";
import { existingRuntimeFile } from "../swarm-paths";
import { parseTeamConfig } from "../team-config";
import { projectOf } from "../team-directory";
import { continueNativeSeq } from "../team-messenger";
import { readResearchRuntime, readResearchRuntimeFile } from "../team-runtime";
import { EffectsBlocked } from "./attachment";
import { approvedDefinition, markPublished, publishedDefinitions, wasPublished } from "./definition-copies";
import { DefinitionRefused, mirrorDefinition, syncProjectFile, writeMirroredDefinition } from "./definition-mirror";
import type { HandbackRecord } from "./downgrade";
import type { HandbackMirror } from "./enrolment";
import type { FenceStore } from "./fence-store";
import { generatedSessions } from "./generated-sessions";
import { endKernelPeriod } from "./kernel-period";
import { intentPages, type Intent, type NativeIntentAdapter } from "./intent-executor";
import { readMirrorRecord, saveMirrorRecord, type MirrorRecord } from "./mirror-record";
import { decideSessions, type MemberRecord, type SessionSource } from "./session-mirror";
import { unboundSessions } from "./stop";

type Row = Readonly<Enrolment>;
/** Read the native side of one Swarm. Throw when something cannot be read. */
export interface MirrorReader {
  /** The exact text, or null if the file is missing. */
  definition(row: Row): Promise<string | null>;
  /** `runtime` is null if the runtime file is missing. `generatedRoles` has the Roles of every receipt, also if all its members have ended. */
  members(row: Row, definition: string): Promise<Pick<SessionSource, "receipts"> & { runtime: SessionSource["runtime"] | null; generatedRoles: string[] }>;
  session: SessionSource["session"];
  labelled(row: Row, memberId: string): Promise<readonly string[]>;
}

export function paseoMirrorReader(paseo: PluginHandlerContext["paseo"]): MirrorReader {
  const rootOf = async ({ projectId }: Row) => realpath((await projectOf(paseo, { projectId })).root);
  return {
    async definition(row) { return projectImportText(await rootOf(row), row.definition); },
    async members(row, text) {
      const root = await rootOf(row);
      const team = teamOf(row.definition, text);
      if (team.id !== row.teamId) throw new Error("The saved Swarm does not match its enrolment.");
      await assertNoPendingMigration(root, row.projectId, row.teamId);
      const runtime = await readResearchRuntime(root, row.teamId);
      if (runtime && runtime.workspaceId !== row.workspaceId) throw new Error("The Swarm has no runtime binding for this Workspace.");
      const { active, history } = await generatedApprovalState(root, row.projectId, team, row.workspaceId);
      return {
        runtime: runtime && runtime.members.map(({ id, agentId }) => ({ memberId: id, agentId })),
        receipts: active.map(({ key, intent, removed, sessions }) => ({ key, sessions,
          members: intent.members.map(member => member.id).filter(id => !removed.includes(id)) })),
        // The store holds only this Swarm's receipts. The history also has those from before it moved to another Workspace.
        generatedRoles: [...new Set(history.filter(entry => entry.status === "approved").flatMap(({ intent }) => intent.roles.map(role => role.id)))],
      };
    },
    async session(agentId) {
      const agent = (await paseo.agents.ref(agentId).refresh())?.agent;
      if (!agent) return { state: "gone" };
      if (agent.archivedAt) return { state: "archived" };
      return { state: "live", teamId: agent.labels[TEAM_LABEL], memberId: agent.labels[MEMBER_LABEL] };
    },
    async labelled({ teamId }, memberId) {
      const agents = await allPages(cursor => paseo.agents.list({
        filter: { labels: { [TEAM_LABEL]: teamId, [MEMBER_LABEL]: memberId }, includeBackground: true }, page: { limit: 100, cursor },
      }));
      return agents.filter(({ agent }) => !agent.archivedAt && agent.labels[TEAM_LABEL] === teamId && agent.labels[MEMBER_LABEL] === memberId).map(({ agent }) => agent.id);
    },
  };
}

const teamOf = (file: string, text: string) => (swarmPackageDirectory(file) ? PackageResearchTeamSchema : ResearchTeamSchema)
  .parse(parseTeamConfig(file, text));

export type EndedMember = { eventId: string; at: string; memberId: string; agentId: string };

/** Change the native side of a hand-back. Every call can be repeated, and its result is on disk when it returns. */
export interface MirrorWriter {
  archive(agentId: string): Promise<void>;
  /** Retire the native approvals first, so that a crash never leaves a member that can come back. */
  removeMembers(row: Row, sessions: Pick<MirrorRecord["sessions"], "receipts" | "runtimeRemovals">): Promise<void>;
  writeDefinition(row: Row, definition: MirrorRecord["definition"]): Promise<"written" | "changed">;
  /** One Feed entry for each member. A repeat adds nothing, and a failure never holds up the hand-back. */
  recordEnded(row: Row, members: readonly EndedMember[]): Promise<void>;
  /** Let native message numbers continue after the kernel's last one. */
  continueNumbers(row: Row, lastSeq: number): Promise<void>;
}

/** These writers skip the native fence on purpose. Only `apply` may use them, inside `exclusive` after the consume. */
export function paseoMirrorWriter(paseo: PluginHandlerContext["paseo"]): MirrorWriter {
  const rootOf = async ({ projectId }: Row) => realpath((await projectOf(paseo, { projectId })).root);
  return {
    async archive(agentId) { await paseo.agents.ref(agentId).archive(); },
    async removeMembers(row, { receipts, runtimeRemovals }) {
      const root = await rootOf(row);
      if (receipts.length) {
        const store = await generatedStore(root, row.projectId, row.teamId, true);
        const entries = new Map((await generatedEntries(store)).map(entry => [entry.key, entry]));
        for (const key of new Set(receipts.map(item => item.key))) {
          const entry = entries.get(key);
          if (!entry) continue;
          const ended = receipts.filter(item => item.key === key).map(item => item.memberId);
          for (const memberId of ended) {
            await finishGeneratedApproval(store, key, `removed.${memberId}`);
            await syncProjectFile(store.home, `${store.dir}/${key}.removed.${memberId}.json`);
          }
          await writeGeneratedMirror(root, store, entry.intent, "approved", [...new Set([...entry.removed, ...ended])]);
        }
      }
      const file = await existingRuntimeFile(root, row.teamId);
      const runtime = file && runtimeRemovals.length ? await readResearchRuntimeFile(root, file) : null;
      if (!file || !runtime) return;
      const members = runtime.members.filter(member =>
        !runtimeRemovals.some(item => item.memberId === member.id && item.agentId === member.agentId));
      if (members.length !== runtime.members.length) await writeProjectFile(root, file, JSON.stringify({ ...runtime, members }, null, 2) + "\n");
      await syncProjectFile(root, file);
    },
    async recordEnded(row, members) {
      try {
        const root = await rootOf(row);
        for (const member of members) await recordGeneratedEvent(root, row.teamId, { kind: "generated-member-ended", ...member });
      } catch (error) { console.info(`Swarm ${row.swarmId}: the Feed has no entry for every member that ended under the kernel (${String(error)})`); }
    },
    async writeDefinition(row, definition) { return writeMirroredDefinition(await rootOf(row), definition); },
    async continueNumbers(row, lastSeq) {
      if (!lastSeq) return;
      const root = await rootOf(row);
      await syncProjectFile(root, await continueNativeSeq(root, row.teamId, lastSeq));
    },
  };
}

/** The Swarm stays closed until these sessions are archived. The user can archive them and try again. */
export class SessionsNotArchived extends EffectsBlocked {
  constructor(readonly members: readonly { memberId?: string; agentId: string }[]) {
    super("sessions_not_archived");
    this.message = `These sessions are still running. Archive them in Paseo, then finish the hand-back again: ${members.map(({ memberId = "unknown member", agentId }) => `${memberId} (${agentId})`).join(", ")}.`;
  }
}

/** An approved Apply is still writing files, or nobody knows whether it did. */
export class PublishOpen extends EffectsBlocked {
  constructor(readonly replayKeys: readonly string[]) {
    super("publish_open");
    this.message = `Wait until these changes have been written to the Project, or resolve them, then try again: ${replayKeys.join(", ")}.`;
  }
}

/** The members whose native approval ends with this hand-back. The same record always gives the same entries. */
function endedMembers({ handbackDigest, sessions: { receipts, archive, runtimeRemovals } }: MirrorRecord, committedAt: number): EndedMember[] {
  return [...new Set(receipts.map(item => item.memberId))].map(memberId => {
    const own = archive.filter(item => item.memberId === memberId);
    const { agentId, generation } = own.find(item => item.generation !== undefined) ?? { generation: undefined,
      ...own[0] ?? runtimeRemovals.find(item => item.memberId === memberId) };
    return { eventId: generatedHash([handbackDigest, memberId, generation ?? null, "ended"]), at: new Date(committedAt).toISOString(), memberId, agentId: agentId ?? "" };
  });
}

/** Decide what a hand-back writes to the native side. */
export class NativeMirror implements HandbackMirror {
  constructor(private readonly reader: MirrorReader, private readonly writer: MirrorWriter,
    private readonly lookup: NativeIntentAdapter["lookup"], private readonly log: (line: string) => void = line => console.info(line)) {}

  /** Find every problem while the kernel is still in charge. This changes nothing on the native side. */
  async check(fence: FenceStore, connection: KernelV03Connection, row: Row) {
    const swarm = { swarm_id: fence.scope.swarmId };
    const open = await this.#openPublishes(fence, connection);
    if (open.length) throw new PublishOpen(open);
    const { policy, digest } = await connection.request("policy.get", swarm);
    const { members } = await connection.request("lineage.get", swarm);
    await this.decide(fence, row, { policy, lineage: members, intents: [] }, digest, this.#publishes(fence, connection), "before");
  }

  /**
   * The same decision for the check and for the saved record. Every refusal comes before the first change. After the
   * commit only what the user can repair still refuses: the definition file, unreadable native files and an unreachable
   * host. Lost local evidence then counts as absent and is named in `lost`.
   */
  async decide(fence: FenceStore, row: Row, record: MemberRecord & Pick<HandbackRecord["handback"], "policy">, policyDigest: string,
    publishDone: (replayKey: string) => Promise<boolean>, phase: "before" | "after") {
    const unverified = (cause?: unknown): never => { throw Object.assign(new EffectsBlocked("native_unverified"), { cause }); };
    const { native, definition, lost, evidence, accepted } = await this.#definition(fence, row, record.policy, policyDigest, publishDone, phase,
      text => this.reader.members(row, text).catch(unverified));
    if (!native.runtime) {
      if (phase === "before") unverified(new Error("The runtime file is missing."));
      lost.push("runtime");
    }
    const sessions = await decideSessions(record, {
      runtime: native.runtime ?? [], receipts: native.receipts, teamId: row.teamId,
      accepted,
      generated: await evidence("generated_members", () => generatedSessions(fence), undefined), created: await unboundSessions(fence),
      session: agentId => this.reader.session(agentId), labelled: memberId => this.reader.labelled(row, memberId),
      lookup: key => this.lookup(key),
    }, phase);
    return { definition, sessions, lost, generatedRoles: native.generatedRoles };
  }

  async #definition<T extends { generatedRoles?: readonly string[] }>(fence: FenceStore, row: Row, policy: HandbackRecord["handback"]["policy"],
    policyDigest: string, publishDone: (replayKey: string) => Promise<boolean>, phase: "before" | "after", members: (text: string) => Promise<T>) {
    const lost: string[] = [];
    const evidence = async <T>(name: string, read: () => Promise<T>, absent: T) => {
      try { return await read(); }
      catch (error) {
        if (phase === "before" || !(error instanceof EffectsBlocked)) throw error;
        lost.push(name);
        return absent;
      }
    };
    const text = await this.reader.definition(row);
    if (text === null) throw new DefinitionRefused("definition_unreadable", row.definition);
    const published = await evidence("published_definition", async () => {
      const copies = await publishedDefinitions(fence, publishDone);
      if (copies.some(copy => copy.file !== row.definition)) throw new EffectsBlocked("definition_moved");
      return copies.map(copy => {
        try { return { text: copy.text, members: teamOf(copy.file, copy.text).members }; }
        catch { throw new EffectsBlocked("definition_copy_damaged"); }
      });
    }, []);
    const approved = await evidence("approved_definition", async () => approvedDefinition(fence, policyDigest), undefined);
    // Before the members, whose reader would only say that it failed.
    try { teamOf(row.definition, text); } catch { throw new DefinitionRefused("definition_unreadable", row.definition); }
    const native = await members(text);
    const definition = mirrorDefinition(row.definition, text, policy, { published: published[0]?.text, approved, generatedRoles: native.generatedRoles });
    return { native, definition, lost, evidence, accepted: new Set(published.flatMap(copy => copy.members.map(member => member.id))) };
  }

  async apply(fence: FenceStore, row: Row, { handback, handback_digest: handbackDigest }: HandbackRecord, policyDigest: string) {
    const published = async (replayKey: string) => await wasPublished(fence, replayKey) ||
      handback.intents.some(intent => intent.kind === "publish" && intent.replay_key === replayKey && intent.state.after === "done");
    const save = async (next: MirrorRecord) => {
      await saveMirrorRecord(fence, next);
      return next;
    };
    let current = await readMirrorRecord(fence, handbackDigest) ?? await save({ format: 1, handbackDigest, done: false,
      messages: handback.deliveries.filter(({ state }) => state.after !== "handed_off" && (state.after === "uncertain" || state.before !== state.after))
        .map(({ message_id, from_member_id: from, to_member_id: to, state }) => ({ seq: message_id.origin_seq, from, to, uncertain: state.after === "uncertain" })),
      ...await this.decide(fence, row, handback, policyDigest, published, "after") });
    // Native sending opens only after `apply`, so no native message can get a number that the kernel used.
    await this.writer.continueNumbers(row, handback.header.last_origin_seq);
    // Only the Feed needs this, so it never holds up the hand-back.
    if (!current.done) await endKernelPeriod(fence, handback.header.last_origin_seq).catch(() => {
      this.log(`Swarm ${fence.scope.swarmId}: the kernel's messages up to number ${handback.header.last_origin_seq} could not be noted for the Feed. They stay in the kernel.`);
    });
    if (current.done) return current;

    current = await this.#archive(row, current, save);
    await this.writer.removeMembers(row, current.sessions);
    for (let attempt = 0; await this.writer.writeDefinition(row, current.definition) === "changed"; attempt++) {
      if (attempt === 2) throw new EffectsBlocked("definition_changed");
      // Somebody edited the file after the decision. Compare again, and keep the decision about sessions.
      const saved = current;
      const { definition } = await this.#definition(fence, row, handback.policy, policyDigest, published, "after", async () => saved);
      current = await save({ ...current, definition });
    }
    await this.writer.recordEnded(row, endedMembers(current, handback.header.committed_at_ms));
    // A stop between the write above and this record leaves one gap: if the user switches spawning on again before the
    // repeat, the file looks like the old one and the repeat switches spawning off again. It can never switch it on.
    // From here the file belongs to the user. Nothing writes it again for this hand-back.
    return save({ ...current, done: true });
  }

  async verify(fence: FenceStore, { handback_digest }: HandbackRecord) {
    const saved = await readMirrorRecord(fence, handback_digest);
    if (!saved?.done) return false;
    // Somebody may have brought a session back since. `apply` is finished, so only this names it.
    const live: { memberId?: string; agentId: string }[] = [];
    for (const { agentId, memberId } of saved.sessions.archive) {
      if ((await this.reader.session(agentId)).state === "live") live.push({ ...(memberId && { memberId }), agentId });
    }
    if (live.length) throw new SessionsNotArchived(live);
    return true;
  }

  async #archive(row: Row, current: MirrorRecord, save: (next: MirrorRecord) => Promise<MirrorRecord>) {
    const failed: { memberId?: string; agentId: string }[] = [];
    for (const { agentId, memberId } of current.sessions.archive) {
      // An earlier attempt may have archived it, and time may have passed since the decision.
      const session = await this.reader.session(agentId);
      if (session.state !== "live") continue;
      if (session.teamId !== row.teamId || !session.memberId || (memberId !== undefined && session.memberId !== memberId)) {
        const { sessions } = current;
        current = await save({ ...current, sessions: { ...sessions, archive: sessions.archive.filter(item => item.agentId !== agentId),
          mislabelled: [...sessions.mislabelled, { ...(memberId && { memberId }), agentId }] } });
        continue;
      }
      // Only a fresh reading decides, because a lost reply does not show whether the archive happened.
      await this.writer.archive(agentId).catch(() => {});
      if ((await this.reader.session(agentId)).state === "live") failed.push({ ...(memberId && { memberId }), agentId });
    }
    if (failed.length) throw new SessionsNotArchived(failed);
    return current;
  }

  async #openPublishes(fence: FenceStore, connection: KernelV03Connection) {
    const open = new Set<string>();
    // `pending` comes twice, because a lease can be given back meanwhile.
    for (const state of ["pending", "dispatching", "uncertain", "pending"] as const) {
      for await (const { intents } of intentPages({ swarm_id: fence.scope.swarmId, state }, params => connection.request("intent.list", params))) {
        for (const intent of intents) if (intent.kind === "publish") open.add(intent.replay_key);
      }
    }
    return [...open];
  }

  /** Remember each proof locally: the kernel refuses this read after the hand-back, and forgets old intents. */
  #publishes(fence: FenceStore, connection: KernelV03Connection) {
    let done: Set<string> | undefined;
    const read = async () => {
      const found = new Set<string>();
      const add = (intents: readonly Intent[]) => {
        for (const intent of intents) if (intent.kind === "publish") found.add(intent.replay_key);
      };
      try {
        for await (const page of intentPages({ swarm_id: fence.scope.swarmId, state: "done" },
          params => connection.request("intent.list", params))) add(page.intents);
      } catch (error) {
        // Beyond the limit an old publish is only unproved, and the comparison handles that.
        if (!(error instanceof EffectsBlocked) || error.reason !== "intent_page_limit") throw error;
      }
      return found;
    };
    return async (replayKey: string) => {
      if (await wasPublished(fence, replayKey)) return true;
      done ??= await read();
      if (!done.has(replayKey)) return false;
      await markPublished(fence, replayKey);
      return true;
    };
  }
}
