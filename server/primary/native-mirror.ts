import { realpath } from "node:fs/promises";
import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import { MEMBER_LABEL, PackageResearchTeamSchema, ResearchTeamSchema, TEAM_LABEL } from "../../shared/research-team";
import { swarmPackageDirectory } from "../../shared/swarm-paths";
import { activeGenerated } from "../generated-layer";
import type { KernelV03Connection } from "../kernel-client";
import { assertNoPendingMigration } from "../migration-guard";
import { allPages } from "../pagination";
import { projectImportText } from "../project-files";
import type { Enrolment } from "../shadow/control-store";
import { parseTeamConfig } from "../team-config";
import { projectOf } from "../team-directory";
import { readResearchRuntime } from "../team-runtime";
import { EffectsBlocked } from "./attachment";
import { approvedDefinition, markPublished, publishedDefinitions, wasPublished } from "./definition-copies";
import { DefinitionRefused, mirrorDefinition } from "./definition-mirror";
import type { HandbackRecord } from "./downgrade";
import type { HandbackMirror } from "./enrolment";
import type { FenceStore } from "./fence-store";
import { generatedSessions } from "./generated-sessions";
import { intentPages, type Intent, type NativeIntentAdapter } from "./intent-executor";
import { decideSessions, type MemberRecord, type SessionSource } from "./session-mirror";
import { unboundSessions } from "./stop";

type Row = Readonly<Enrolment>;
/** Read the native side of one Swarm. Throw when something cannot be read. */
export interface MirrorReader {
  /** The exact text, or null if the file is missing. */
  definition(row: Row): Promise<string | null>;
  /** `runtime` is null if the runtime file is missing. */
  members(row: Row, definition: string): Promise<Pick<SessionSource, "receipts"> & { runtime: SessionSource["runtime"] | null }>;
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
      const active = await activeGenerated(root, row.projectId, team, row.workspaceId);
      return {
        runtime: runtime && runtime.members.map(({ id, agentId }) => ({ memberId: id, agentId })),
        receipts: active.map(({ key, intent, removed, sessions }) => ({ key, sessions,
          members: intent.members.map(member => member.id).filter(id => !removed.includes(id)) })),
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

/** An approved Apply is still writing files, or nobody knows whether it did. */
export class PublishOpen extends EffectsBlocked {
  constructor(readonly replayKeys: readonly string[]) {
    super("publish_open");
    this.message = `Wait until these changes have been written to the Project, or resolve them, then try again: ${replayKeys.join(", ")}.`;
  }
}

/** Decide what a hand-back writes to the native side. */
export class NativeMirror implements HandbackMirror {
  constructor(private readonly reader: MirrorReader, private readonly lookup: NativeIntentAdapter["lookup"]) {}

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
    const { text, definition, lost, evidence, accepted } = await this.#definition(fence, row, record.policy, policyDigest, publishDone, phase);
    const unverified = (cause?: unknown): never => { throw Object.assign(new EffectsBlocked("native_unverified"), { cause }); };
    const native = await this.reader.members(row, text).catch(unverified);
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
    return { definition, sessions, lost };
  }

  async #definition(fence: FenceStore, row: Row, policy: HandbackRecord["handback"]["policy"], policyDigest: string,
    publishDone: (replayKey: string) => Promise<boolean>, phase: "before" | "after") {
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
    const definition = mirrorDefinition(row.definition, text, policy, { published: published[0]?.text, approved });
    return { text, definition, lost, evidence, accepted: new Set(published.flatMap(copy => copy.members.map(member => member.id))) };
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
