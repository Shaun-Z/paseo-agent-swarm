import { mayMessageSpawnedMember } from "./swarm-spawn";
import { readGeneratedEvents } from "./generated-events";
import type { PluginHandlerContext, PluginServerContext } from "@getpaseo/plugin/server";
import { defineAgentTool } from "@getpaseo/plugin/server";
import type { RpcInput, RpcOutput } from "@getpaseo/plugin";
import { randomUUID } from "node:crypto";
import { appendFile, readFile, realpath } from "./guarded-files";
import { inBackground } from "./background";
import { join } from "node:path";
import { clearTimeout, setTimeout } from "node:timers";
import { z } from "zod";
import type { researchConcurrencySetRpc, researchFeedRpc } from "../shared/research-rpc";
import { FEED_TAGS, THREAD_ID_PATTERN, type FeedTag } from "../shared/message-digest";
import { MEMBER_LABEL, TEAM_LABEL, type ResearchTeam } from "../shared/research-team";
import { StructuredFeedMessageSchema, TEAM_SEND_MESSAGE_TOOL, type StructuredFeedMessage } from "../shared/team-feed";
import { allowsSwarmTool, memberRole } from "../shared/swarm-grants";
import { teamFeedFile } from "../shared/team-storage";
import { allPages } from "./pagination";
import { projectFileInfo, projectImportText, writeProjectFile } from "./project-files";
import { exclusive, readResearchRuntime, researchContext, withProjectWriteLock } from "./research-team";
import { backupsInUse, ON_BACKUP } from "./team-runtime";
import { projectOf, projectTeamWorkspaces, resolveProjectTeam, teamFileErrors } from "./team-directory";
import { resolveTeamStorageRoot } from "./swarm-paths";
import { outageView } from "../shared/member-outage";
import type { ContinueSide } from "./member-continue";
import { allHeld, justContinued, openOutages, outageGate, recordTurn, waitingText } from "./member-outage";
import { activeGenerated, effectiveGenerated, GENERATED_LABEL, generatedHash, promotedSession } from "./generated-layer";

import { DEFAULT_EXPIRY_MINUTES } from "../shared/concurrency-policy";
import { deliveryStatusOf, drainMessageOutbox, expireOverdueMessages, expiryObservation, holdExpiry, isWaiting, openMessageOutbox, outboxLock, providerCounts, queueKey, type QueueItem, type QueueScope, type QueueSession } from "./provider-queue";
import { keepSavedSessions, readKernelFeed } from "./kernel-feed";
import { kernelSide, sendThroughKernel } from "./kernel-messages";
import { asideSessions, justMoved, mayActUnbound, MovesUnclear, movesOrNone, openMoves, ParentMoved } from "./member-moves";
import { assertNoPendingMigration } from "./migration-guard";
import type { ExpiredMessage, SwitchedSwarms } from "./primary/switched";
import { assertNativeOwned, nativeFence } from "./shadow/native-guard";
import { serializeTeamConfig } from "./team-config";
import { nativeOutcome, observedDefinitionChange, shadowRuntime } from "./shadow/runtime";

type Api = PluginHandlerContext["paseo"];

/**
 * Some models fill every optional argument with "". A blank one counts as left out. The pattern or length that the
 * model sees has to allow it too, because Paseo and the agent's own client check a call before the plugin gets it.
 * The tag is a pattern and not an enum with "", which some model providers refuse in a tool schema.
 */
const blankIsAbsent = (value: string) => value.trim() || undefined;
const BLANK_OR_TAG = new RegExp(`^\\s*(?:(?:${FEED_TAGS.join("|")})\\s*)?$`);

const ToolInputSchema = z.object({
  toMemberId: z.string().trim().min(1).describe("Recipient member ID (not agentId or roleId)."),
  threadId: z.string().trim().regex(THREAD_ID_PATTERN, "Use a short alphanumeric/hyphen/underscore thread slug.").describe("Short thread slug; reuse the incoming thread ID when replying, or pick a short kebab-case slug for a new topic."),
  threadTitle: z.string().trim().max(80).transform(blankIsAbsent).optional().describe("Optional short human-readable title when starting a new thread."),
  replyTo: z.string().regex(/^\s*(?:#[1-9]\d*\s*)?$/, "Use #N format such as #3.").transform(blankIsAbsent).optional().describe("Optional #N of a swarm message you sent or received."),
  summary: z.string().trim().min(1).max(160).regex(/^[^\r\n]*$/, "Use a single-line summary.").describe("Required concise single-line summary shown in the swarm chat feed."),
  body: z.string().trim().min(1).max(65_536).describe("Full message content delivered to the recipient."),
  tag: z.string().regex(BLANK_OR_TAG, `Use one of ${FEED_TAGS.join(", ")}.`).transform(value => blankIsAbsent(value) as FeedTag | undefined).optional().describe("Optional semantic tag: task, question, update, report, blocker, or decision."),
});

// A pending record precedes its terminal marker. Legacy records are delivered by default.
// A persisted "delivered" marker records Paseo's acceptance. Accepted and pending records can be cited.
type DeliveryStatus = "delivered" | "failed";
const deliveryKey = (seq: number, deliveryId: string) => JSON.stringify([seq, deliveryId]);
/** A native message belongs to the session that sent it. The kernel names only the member, so any later session of it gets the note. */
const ExpiryNoticeSchema = z.object({
  seq: z.number().int().positive(), deliveryId: z.string(), senderAgentId: z.string().optional(), senderMemberId: z.string().optional(),
  recipient: z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_-]*$/), minutes: z.number().int().positive().optional(),
  switched: z.boolean().optional(), returned: z.boolean().optional(),
});
type ExpiryNotice = z.infer<typeof ExpiryNoticeSchema>;

const feedLock = ({ root, teamId }: Pick<QueueScope, "root" | "teamId">) => `${root}:${teamId}:feed`;

function appendLedger(root: string, rel: string, entry: object, leadingNewline = false) {
  return appendFile(join(root, rel), `${leadingNewline ? "\n" : ""}${JSON.stringify(entry)}\n`, { encoding: "utf8", mode: 0o600 });
}

/** Every message record is longer than this, so the estimate of lost messages is never too low. */
const SHORTEST_RECORD_BYTES = 64;

async function readLedger(root: string, rel: string) {
  const info = await projectFileInfo(root, rel);
  const raw = info ? await readFile(join(root, rel), "utf8") : "";
  const records = new Map<number, { message: StructuredFeedMessage; pending: boolean }>();
  const outcomes = new Map<string, DeliveryStatus>();
  const expiryNotices = new Map<string, ExpiryNotice>();
  /** The user knows of these messages of the kernel. The plugin's own outbox keeps this for its messages. */
  const told = new Set<string>();
  const noted = new Set<string>();
  let maxSeq = 0;
  let maybeLost = 0;
  for (const line of raw.split(/\r?\n/)) {
    if (!line.trim()) continue;
    let entry: unknown;
    try { entry = JSON.parse(line); } catch { /* Counted below. */ }
    if (!entry || typeof entry !== "object" || !("seq" in entry) || typeof entry.seq !== "number" || !Number.isSafeInteger(entry.seq) || entry.seq <= 0) {
      // Skip damaged lines so the feed remains readable.
      maybeLost += Math.ceil(Buffer.byteLength(line) / SHORTEST_RECORD_BYTES);
      continue;
    }
    const { seq } = entry;
    maxSeq = Math.max(maxSeq, seq);
    const status = "status" in entry ? entry.status : undefined;
    if ("deliveryId" in entry && typeof entry.deliveryId === "string") {
      const key = deliveryKey(seq, entry.deliveryId);
      if (status === "expiry-noted") { noted.add(key); continue; }
      if (status === "expiry-told") { told.add(key); continue; }
      if (status === "queue-expired") {
        const notice = ExpiryNoticeSchema.safeParse(entry);
        if (notice.success) expiryNotices.set(key, notice.data);
        continue;
      }
    }
    if ((status === "delivered" || status === "failed") && "deliveryId" in entry && typeof entry.deliveryId === "string" && entry.deliveryId) {
      const key = deliveryKey(seq, entry.deliveryId);
      if (!outcomes.has(key)) outcomes.set(key, status);
      continue;
    }
    if ((status !== undefined && status !== "pending") || records.has(seq)) continue;
    const parsed = StructuredFeedMessageSchema.safeParse(entry);
    if (parsed.success) records.set(seq, { message: parsed.data, pending: status === "pending" });
  }
  const messages: StructuredFeedMessage[] = [];
  const references = new Map<number, { message: StructuredFeedMessage; status: DeliveryStatus | "pending" | "expired" }>();
  for (const [seq, { message, pending }] of records) {
    const key = deliveryKey(seq, message.deliveryId);
    const status = expiryNotices.has(key) ? "expired" : outcomes.get(key) ?? (pending ? "pending" : "delivered");
    references.set(seq, { message, status });
    if (status === "delivered") messages.push(message);
  }
  return { messages, references, maxSeq, maybeLost, expiryNotices, noted, told, needsNewline: raw.length > 0 && !raw.endsWith("\n") };
}

export async function readFeedLedger(projectRoot: string, teamId: string): Promise<StructuredFeedMessage[]> {
  const root = await realpath(projectRoot);
  const file = teamFeedFile(teamId, await resolveTeamStorageRoot(root, teamId));
  return (await readLedger(root, file)).messages;
}

/**
 * The highest number that a native message of this Swarm can have. Damaged lines may have held higher ones, so the
 * result can be too high. Call this with messaging stopped. Throws when the ledger or the outbox cannot be read.
 */
export async function highestNativeSeq(scope: QueueScope) {
  const { maxSeq, maybeLost } = await readLedger(scope.root, teamFeedFile(scope.teamId, await resolveTeamStorageRoot(scope.root, scope.teamId)));
  const { items } = await openMessageOutbox(scope, true);
  return items.reduce((highest, { message }) => Math.max(highest, message.seq), maxSeq) + maybeLost;
}

/**
 * After a hand-back, let native numbers continue after the kernel's last one. The new line is not a message, and older
 * plugin versions respect it too. It can be repeated. Returns the ledger file for the caller to sync.
 */
export async function continueNativeSeq(root: string, teamId: string, lastSeq: number) {
  const rel = teamFeedFile(teamId, await resolveTeamStorageRoot(root, teamId));
  const { maxSeq, needsNewline } = await readLedger(root, rel);
  if (maxSeq < lastSeq) await appendLedger(root, rel, { seq: lastSeq, status: "kernel-handback" }, needsNewline);
  return rel;
}

/** Enough for one look at the Feed. The app asks for older ones by number. */
const kernelFeedPage = 200;

export async function readTeamFeed(
  target: RpcInput<typeof researchFeedRpc>,
  { paseo }: PluginHandlerContext,
  kernel?: SwitchedSwarms,
): Promise<RpcOutput<typeof researchFeedRpc>> {
  const { project, own, workspace } = await researchContext(target, paseo);
  if (!own) return { teamId: null, messages: [] };
  const root = await realpath(project.root);
  // A damaged copy hides only itself.
  const saved = await readKernelFeed(root, own.team.id, kernelFeedPage, target.before).catch(() => ({ messages: [], older: 0 }));
  if (target.before !== undefined) return { teamId: own.team.id, messages: saved.messages, kernelHistory: { older: saved.older } };
  let kernelHistory: RpcOutput<typeof researchFeedRpc>["kernelHistory"] = saved.older ? { older: saved.older } : undefined;
  const [messages, events] = await Promise.all([readFeedLedger(root, own.team.id), readGeneratedEvents(root, own.team.id)]);
  if (workspace) {
    const scope = { root, projectId: project.id, workspaceId: workspace.id, teamId: own.team.id };
    const outbox = await openMessageOutbox(scope);
    messages.push(...outbox.items.map(item => ({ ...item.message, deliveryStatus: deliveryStatusOf(item) })));
    const { swarm, unavailable } = await kernelSide(kernel, paseo, { ...scope, definition: own.file });
    if (swarm || unavailable) {
      // What Paseo delivered before the switch stays as history. Nothing here may wake the native queue.
      const feed = await swarm?.feed();
      const fromKernel = await keepSavedSessions(root, own.team.id, feed?.messages ?? []);
      const current = new Set(fromKernel.map(message => message.deliveryId));
      messages.push(...fromKernel, ...saved.messages.filter(message => !current.has(message.deliveryId)));
      messages.sort((a, b) => a.seq - b.seq);
      return { teamId: own.team.id, messages, ...(events.length ? { events } : {}), ...(kernelHistory && { kernelHistory }),
        kernel: { state: feed?.live ? "connected" : "unavailable", ...(feed?.confirmedAt !== undefined && { confirmedAt: feed.confirmedAt }) } };
    }
    const unsaved = await kernel?.unsavedMessages(paseo, { ...scope, definition: own.file }).catch(() => undefined);
    if (unsaved) kernelHistory = { ...kernelHistory, unsaved };
    messages.push(...saved.messages);
    messages.sort((a, b) => a.seq - b.seq);
    if (outbox.items.some(needsOutboxWork)) wakeTeamQueue(scope, paseo);
    nativeOutcome(paseo, scope, "feed", "allow", { source: "available", rows: messages.length - saved.messages.length,
      project_ref: project.id, workspace_ref: workspace.id, placement: "matched" });
  } else {
    messages.push(...saved.messages);
    messages.sort((a, b) => a.seq - b.seq);
  }
  return { teamId: own.team.id, messages, ...(events.length ? { events } : {}), ...(kernelHistory && { kernelHistory }) };
}

export function teamMessengerPrompt(team: ResearchTeam, memberId: string, allowNativeFallback = true): string {
  const teammates = team.members
    .filter(member => member.id !== memberId)
    .map(member => `${member.id} (${member.roleId})`)
    .join(", ");
  return [
    "## Structured swarm messaging",
    `Prefer the \`team_send_message\` tool when contacting other swarm members${teammates ? ` (${teammates})` : ""}.`,
    "Include `toMemberId`, `threadId` (reuse the incoming `[#N | thread: <slug>]` when replying, or pick a short kebab-case slug for a new topic), `replyTo` (`#N` when citing an earlier message), a concise 1-sentence `summary`, and `body`.",
    allowNativeFallback
      ? "Fall back to `send_agent_prompt` with `notifyOnFinish: false` only if `team_send_message` is unavailable in your harness."
      : "Use only `team_send_message` for swarm communication within your saved grants. Respect a denial and ask the user if you need a different recipient.",
  ].join("\n");
}

export function formatDeliveredEnvelope(record: Pick<StructuredFeedMessage, "seq" | "replyToSeq" | "tag" | "summary" | "body"> & { threadId: string }): string {
  const parts = [`#${record.seq}`, `thread: ${record.threadId}`];
  if (record.replyToSeq !== undefined) parts.push(`re: #${record.replyToSeq}`);
  if (record.tag) parts.push(record.tag);
  // Outbox records from older versions may still carry a multi-line summary.
  const summary = record.summary.replace(/[\r\n]+/g, " ");
  return `[${parts.join(" | ")}] Summary: ${summary}\n\n${record.body}`;
}

type MessengerScope = {
  projectRoot: string;
  projectId: string;
  projectName: string;
  workspaceId: string;
  teamId: string;
  teamFile?: string;
  senderMemberId: string;
  senderAgentId: string;
  generatedKey?: string;
  paseo: Api;
  kernel?: SwitchedSwarms;
  ensureStorage: (projectRoot: string, teamId: string) => Promise<Record<string, string>>;
};

async function checkSender(params: Omit<QueueScope, "root"> & Pick<MessengerScope, "paseo" | "senderMemberId" | "senderAgentId" | "generatedKey">,
  root: string, own: NonNullable<Awaited<ReturnType<typeof researchContext>>["own"]>,
  generated: ReturnType<typeof effectiveGenerated>, recipient: string,
  actor: { id: string; workspaceId?: string | null }, deferred = false,
) {
  const team = generated.team;
  const senderApproval = generated.launch.get(params.senderMemberId);
  const promotionActor = generated.promoted.has(params.senderAgentId)
    ? (await params.paseo.agents.ref(params.senderAgentId).refresh().catch(() => null))?.agent
    : undefined;
  const promotion = promotionActor && !promotionActor.archivedAt &&
    promotedSession(generated, params.workspaceId, params.senderMemberId, promotionActor);
  if (params.generatedKey && params.generatedKey !== (promotion ? promotion.item.key : undefined) &&
      (params.generatedKey !== senderApproval?.key || senderApproval.sessions.get(params.senderAgentId) !== params.senderMemberId)) {
    return "The generated member approval is not committed or no longer active. An active approval is required.";
  }
  const role = senderApproval ? { grants: senderApproval.member.grants } : memberRole(team, params.senderMemberId);
  const parent = memberRole(team, team.orchestratorMemberId);
  let parentProblem: string | undefined;
  const authorized = senderApproval?.parent
    ? await mayMessageSpawnedMember({ paseo: params.paseo, own, effective: generated, root, projectId: params.projectId, workspaceId: params.workspaceId },
      params.senderMemberId, params.senderAgentId, recipient).catch(error => {
        // A damaged record can be repaired and an open move ends, so a waiting message stays. A parent that was reset does not come back.
        if (!(error instanceof ParentMoved) && (deferred || !(error instanceof MovesUnclear))) throw error;
        parentProblem = error.message;
        return false;
      })
    : allowsSwarmTool(role, "team.message", recipient) &&
      (!senderApproval || (senderApproval.orchestratorMemberId === team.orchestratorMemberId && allowsSwarmTool(parent, "team.message", recipient)));
  if (!authorized) {
    return parentProblem ?? "The current Role requires a team.message grant for this recipient.";
  }

  const lookup = Promise.all([
    params.paseo.agents.ref(params.senderAgentId).refresh(), params.paseo.workspaces.ref(params.workspaceId).refresh(),
  ]);
  const [agentResult, workspace] = deferred ? await lookup : await lookup.catch(() => [null, null] as const);
  const active = agentResult?.agent;
  if (actor.id !== params.senderAgentId || actor.workspaceId !== params.workspaceId || !active || active.archivedAt ||
    active.workspaceId !== params.workspaceId || active.labels[TEAM_LABEL] !== params.teamId || active.labels[MEMBER_LABEL] !== params.senderMemberId ||
    (active.labels[GENERATED_LABEL] !== senderApproval?.key &&
      !promotedSession(generated, params.workspaceId, params.senderMemberId, active)) ||
    (senderApproval && senderApproval.sessions.get(active.id) !== params.senderMemberId) ||
    !workspace || workspace.archivingAt || workspace.projectId !== params.projectId || await realpath(deferred ? workspace.workspaceDirectory : workspace.projectRootPath).catch(() => null) !== root) {
    return "The team.message grant could not be verified for this session.";
  }
}

// Undefined denotes a missing binding in a scope that can still use label routing during recovery.
function runtimeMemberMatch(runtime: Awaited<ReturnType<typeof readResearchRuntime>>, workspaceId: string,
  memberId: string, agentId: string,
): boolean | undefined {
  if (runtime?.workspaceId !== workspaceId) return undefined;
  const matches = runtime.members.filter(entry => entry.id === memberId);
  if (!matches.length) return undefined;
  return matches.length === 1 && matches[0].agentId === agentId;
}

const TWO_ROWS = "The Swarm's runtime file binds this member more than once, so nobody can say which session it is. Nothing was done. Ask the user to Apply to repair the bindings.";
const OTHER_SESSION = "This member works in another session now, so this one can no longer act for it. Nothing was done.";
/** Throws unless this session is the member. Without a binding, for example during a repair, the labels and the record of moves decide. */
export async function assertActsFor(scope: QueueScope, memberId: string, agentId: string) {
  const runtime = await readResearchRuntime(scope.root, scope.teamId).catch(() => null);
  const bound = runtimeMemberMatch(runtime, scope.workspaceId, memberId, agentId);
  if (bound === false && runtime!.members.filter(({ id }) => id === memberId).length > 1) throw new Error(TWO_ROWS);
  if (!(bound ?? mayActUnbound(await openMoves(scope), { memberId, agentId }))) throw new Error(OTHER_SESSION);
}

export function createTeamSendMessageTool(params: MessengerScope) {
  return defineAgentTool({
    name: TEAM_SEND_MESSAGE_TOOL,
    title: "Send structured swarm message",
    description: "Send a tracked swarm message with a threadId and summary. Accepted means Paseo queued the message for the recipient, who may still be mid-turn. Queued means the message is waiting for delivery, for example for a Swarm provider slot.",
    input: ToolInputSchema,
    async execute(input, context) {
      const observer = shadowRuntime(params.paseo)?.observer;
      let attributed = false;
      let root: string;
      try { root = await realpath(params.projectRoot); }
      catch (error) {
        observer?.gap(params, "send_route_unavailable");
        return { isError: true, text: `Could not read the Project checkout: ${String(error)}` };
      }
      const acquireOutboxLock = Symbol("Provider queue requires outbox lock");
      const prepare = (outboxLocked: boolean) => exclusive(feedLock({ root, teamId: params.teamId }), async () => {
        const resolution = await projectTeamWorkspaces({ id: params.projectId, name: params.projectName, root }, params.paseo);
        const { own, errors } = resolveProjectTeam(resolution.listing, params.teamId, params.teamFile);
        if (errors.length) {
          return { isError: true, text: `Swarm configuration has errors: ${errors.join("; ")}` };
        }
        if (!own || resolution.byWorkspaceId.get(params.workspaceId)?.file !== own.file) {
          return { isError: true, text: `Swarm ${params.teamId} is no longer configured in this Project.` };
        }
        let generated: ReturnType<typeof effectiveGenerated>;
        try {
          generated = effectiveGenerated(own.team, await activeGenerated(root, params.projectId, own.team, params.workspaceId));
        } catch {
          return { isError: true, text: "The generated Swarm members do not match their approvals." };
        }
        const team = generated.team;
        const senderError = await checkSender(params, root, own, generated, input.toMemberId, context.agent);
        if (senderError) return { isError: true, text: senderError };
        // A switch takes the feed and outbox locks before it protects the swarm, so this holds until the send ends.
        const target = { projectId: params.projectId, workspaceId: params.workspaceId, teamId: params.teamId, definition: own.file };
        const fenced = await nativeFence(params.paseo, target);
        const { swarm } = fenced ? await kernelSide(params.kernel, params.paseo, target) : {};
        if (fenced && !swarm) {
          return { isError: true, text: `${fenced.message} This message was not sent. Send it again later with team_send_message. Do not use send_agent_prompt instead.` };
        }

        if (!swarm) {
          try { await assertActsFor({ ...params, root }, params.senderMemberId, params.senderAgentId); }
          catch (error) { return { isError: true, text: error instanceof Error ? error.message : String(error) }; }
        }

        const validRecipients = team.members.filter(member => member.id !== params.senderMemberId).map(member => member.id);
        if (input.toMemberId === params.senderMemberId) {
          return { isError: true, text: `Cannot send a swarm message to yourself (${params.senderMemberId}). Valid recipients: ${validRecipients.join(", ") || "none"}.` };
        }
        if (!validRecipients.includes(input.toMemberId)) {
          return { isError: true, text: `Unknown swarm member "${input.toMemberId}". Valid recipients: ${validRecipients.join(", ") || "none"}.` };
        }

        if (swarm) {
          // The kernel keeps the order and the numbers, so this needs none of the native locks.
          attributed = true;
          return { drain: async () => {
            const sent = await sendThroughKernel(swarm, { senderMemberId: params.senderMemberId, senderAgentId: params.senderAgentId,
            toMemberId: input.toMemberId, thread_id: input.threadId, ...(input.threadTitle && { thread_title: input.threadTitle }),
            summary: input.summary, body: input.body, ...(input.tag && { tag: input.tag }),
            ...(input.replyTo && { replyToSeq: Number(input.replyTo.slice(1)) }) });
            if ("isError" in sent) return sent;
            const notice = await exclusive(feedLock({ root, teamId: params.teamId }), async () => takeExpiryNotices(root,
              teamFeedFile(params.teamId, await resolveTeamStorageRoot(root, params.teamId)), params)).catch(() => "");
            return { ...sent, text: sent.text + notice };
          } };
        }

        const scope = { ...params, root };
        let ledger: Awaited<ReturnType<typeof readLedger>>;
        let rel: string;
        try {
          rel = teamFeedFile(params.teamId, await resolveTeamStorageRoot(root, params.teamId));
          ledger = await readLedger(root, rel);

        }
        catch (error) { return { isError: true, text: `Could not read the swarm feed. The message was not delivered. ${String(error)}` }; }
        let replyToSeq: number | undefined;
        if (input.replyTo) {
          const parsedSeq = Number(input.replyTo.slice(1));
          const reference = ledger.references.get(parsedSeq);
          if (!reference || reference.status === "failed" || reference.status === "expired" ||
              (reference.message.fromMemberId !== params.senderMemberId && reference.message.toMemberId !== params.senderMemberId)) {
            return { isError: true, text: "Referenced message is unavailable. Cite a message you sent or received." };
          }
          replyToSeq = parsedSeq;
        }

        const entries = await allPages(cursor => params.paseo.agents.list({ filter: { includeBackground: true }, page: { limit: 100, cursor } }));
        const moves = hooksAvailable ? await movesOrNone(scope) : undefined;
        const aside = asideSessions(moves, moves && (await readResearchRuntime(root, params.teamId).catch(() => null))?.members);
        const targets = entries.map(entry => entry.agent)
          .filter(agent => !aside.has(agent.id) && agent.labels[MEMBER_LABEL] === input.toMemberId && isSwarmSession(scope, generated, agent));
        if (targets.length === 0) {
          return { isError: true, text: `Swarm member "${input.toMemberId}" has no active session. Ask the user to Apply or reset that member.` };
        }
        if (targets.length > 1) {
          return { isError: true, text: `Swarm member "${input.toMemberId}" has multiple active sessions; resolve them before messaging.` };
        }
        const targetAgent = targets[0]!;

        const provider = targetAgent.provider;
        const capped = hooksAvailable && Object.hasOwn(own.team.concurrency?.perProvider ?? {}, provider);
        // Without a limit, the outbox is used only while the recipient cannot work or older messages still wait for it.
        const held = hooksAvailable && !capped && (!!(await openOutages(scope)).find(input.toMemberId) || !!moves?.find(input.toMemberId) ||
          (await openMessageOutbox(scope).catch(() => ({ items: [] as QueueItem[] }))).items.some(item => isWaiting(item) && item.message.toMemberId === input.toMemberId));
        if ((capped || held) && !outboxLocked) return acquireOutboxLock;
        attributed = true;
        const observe = observer?.attempt(params, capped || held ? "capped_send" : "direct_send");
        const reference = replyToSeq === undefined ? undefined : ledger.references.get(replyToSeq);
        const submitData = observe && {
          from_member_id: params.senderMemberId, to_member_id: input.toMemberId, thread_id: input.threadId, target_count: "one",
          reply_to: reference && { native_alias: replyToSeq, visible: "passed", cross_thread: reference.message.threadId !== input.threadId },
          body_bytes: Buffer.byteLength(input.body), summary_bytes: Buffer.byteLength(input.summary),
          checks: { live_sender: "passed", grants: "passed", ancestry: senderAncestry(generated, params.senderMemberId), project: "passed", workspace: "passed" },
          recipient_occupancy: targetAgent.attentionReason === "permission" ? "awaiting_permission" :
            targetAgent.status === "running" ? "running" : targetAgent.status === "initializing" ? "initializing" : "idle",
          sender_binding: "unchecked", recipient_binding: "unchecked", label_routing: false,
          ...(backupsInUse(own.team, await readResearchRuntime(root, params.teamId).catch(() => null)).members.has(input.toMemberId) && { unavailable: [ON_BACKUP] }),
        };
        let bindingNotice = "";
        let queued = capped;
        if (!capped) {
          const runtime = await readResearchRuntime(root, params.teamId).catch(() => null);
          const senderBound = runtimeMemberMatch(runtime, params.workspaceId, params.senderMemberId, params.senderAgentId);
          const recipientBound = runtimeMemberMatch(runtime, params.workspaceId, input.toMemberId, targetAgent.id);
          if (submitData) {
            submitData.sender_binding = bindingState(senderBound, runtime?.workspaceId, params.workspaceId);
            submitData.recipient_binding = bindingState(recipientBound, runtime?.workspaceId, params.workspaceId);
            submitData.label_routing = senderBound === undefined || recipientBound === undefined;
          }
          if (senderBound === false || recipientBound === false) {
            observe?.("submit", "deny", submitData);
            return { isError: true, text: "A Swarm session does not match its runtime binding. Ask the user to Apply to repair the bindings." };
          }
          // The outbox sends only between bound sessions, so a message between others goes out directly, as always.
          queued = held && senderBound === true && recipientBound === true;
          if (senderBound === undefined || recipientBound === undefined) {
            bindingNotice = "\nThe Swarm runtime bindings need repair. Ask the user to Apply.";
          }
        }
        const seq = ledger.maxSeq + 1;
        if (!Number.isSafeInteger(seq)) {
          observe?.("submit", "error", submitData);
          return { isError: true, text: "The swarm feed has run out of message numbers. The message was not delivered." };
        }
        observe?.("submit", "allow", submitData);
        const recipientBusy = targetAgent.status === "running";
        const acceptedText = `Paseo accepted #${seq} for ${input.toMemberId} in thread "${input.threadId}".`;
        const busyHint = recipientBusy ? "\nThe recipient is mid-turn; it will see this when its current turn ends." : "";
        const deliveryId = `teammsg:${params.teamId}:${seq}:${randomUUID().slice(0, 8)}`;
        const record: StructuredFeedMessage & { threadId: string } = {
          seq,
          deliveryId,
          threadId: input.threadId,
          ...(input.threadTitle ? { threadTitle: input.threadTitle } : {}),
          ...(replyToSeq !== undefined ? { replyToSeq } : {}),
          fromMemberId: params.senderMemberId,
          fromAgentId: params.senderAgentId,
          toMemberId: input.toMemberId,
          toAgentId: targetAgent.id,
          summary: input.summary,
          body: input.body,
          ...(input.tag ? { tag: input.tag } : {}),
          timestamp: Date.now(),
        };
        const lineage = observe && { delivery_ref: deliveryId, native_alias: seq };

        const append = (entry: object, leadingNewline = false) => appendLedger(root, rel, entry, leadingNewline);
        if (queued) {
          try {
            const outbox = await openMessageOutbox(scope, true);
            const item: QueueItem = { message: record, provider, status: "queued", generatedKey: params.generatedKey,
              expiresAt: record.timestamp + (own.team.concurrency?.expiryMinutes ?? DEFAULT_EXPIRY_MINUTES) * 60_000 };
            // Its expiry stands still from the start while the recipient has an outage.
            holdExpiry(item, !!(await openOutages(scope)).find(input.toMemberId), record.timestamp);
            await params.ensureStorage(root, params.teamId);
            await projectFileInfo(root, rel);
            // Reserve the sequence in the legacy feed before making the outbox item durable.
            await append({ ...record, status: "pending" }, ledger.needsNewline);
            outbox.items.push(item);
            await outbox.save();
            observe?.("enqueue", "queued", { ...lineage, provider, cap: own.team.concurrency?.perProvider[provider], deadline_ms: item.expiresAt });
            return { async drain() {
              await drainForSwarm(scope, params.paseo, own, generated, outbox, entries.map(entry => entry.agent)).catch(logQueueError);
              if (outbox.items.some(needsOutboxWork)) wakeTeamQueue(scope, params.paseo);
              const state = deliveryStatusOf(item);
              const deliveryStatus = state === "delivered" ? "accepted" : state;
              const outage = deliveryStatus === "queued" ? (await openOutages(scope)).find(input.toMemberId) : undefined;
              const { reason: _reason, forMs: _since, ...availability } = outage ? outageView(outage, Date.now()) : {};
              const notice = await exclusive(feedLock({ root, teamId: params.teamId }),
                () => takeExpiryNotices(root, rel, params, item.message.seq)).catch(() => "");
              observe?.("outcome", state === "delivered" ? "handed_off" : state,
                { ...lineage, ledger_marker: "not_applicable" });
              return {
                text: (deliveryStatus === "accepted" ? acceptedText
                  : deliveryStatus === "expired" ? expiryNotice(item)
                  : deliveryStatus === "uncertain" ? `Delivery of #${seq} could not be confirmed.`
                  : outage ? waitingText(seq, input.toMemberId, outageView(outage, Date.now()))
                  : `Message #${seq} queued until a ${provider} slot frees.`) + notice
                  + (deliveryStatus === "accepted" ? busyHint : ""),
                structuredContent: { seq, messageId: `#${seq}`, threadId: input.threadId, toMemberId: input.toMemberId,
                  toAgentId: targetAgent.id, ...(replyToSeq !== undefined ? { replyTo: `#${replyToSeq}` } : {}), deliveryStatus,
                  ...(outage ? { recipientAvailability: availability } : {}),
                  ...(deliveryStatus === "accepted" && recipientBusy ? { recipientBusy: true } : {}) },
              };
            } };
          } catch {
            observe?.("enqueue", "error", { ...lineage, provider,
              deadline_ms: record.timestamp + (own.team.concurrency?.expiryMinutes ?? DEFAULT_EXPIRY_MINUTES) * 60_000 });
            return { isError: true, text: "The message could not be recorded in the outbox. It was not sent." };
          }
        }
        wakeTeamQueue(scope, params.paseo);

        try {
          await params.ensureStorage(root, params.teamId);
          await projectFileInfo(root, rel);
          await append({ ...record, status: "pending" }, ledger.needsNewline);
        } catch (error) {
          observe?.("handoff", "error", { ...lineage, paseo_attempted: false });
          observe?.("outcome", "error", { ...lineage, ledger_marker: "failed" });
          return { isError: true, text: `Could not write to the swarm feed. The message was not delivered. ${String(error)}` };
        }

        try {
          await params.paseo.agents.ref(targetAgent.id).send(formatDeliveredEnvelope(record), {
            sourceAgentId: params.senderAgentId,
            activeTurnBehavior: "queue",
            messageId: deliveryId,
          });
        } catch (error) {
          const detail = String(error);
          const unknown = /agent_request_(?:outcome_unknown|key_conflict)/i.test(detail);
          observe?.("handoff", unknown ? "uncertain" : "error", { ...lineage, paseo_attempted: true,
            ...(unknown && { unavailable: ["paseo_accepted"] }) });
          let recorded = true;
          try { await append({ seq, deliveryId, status: "failed", error: detail }); }
          catch (ledgerError) { recorded = false; console.warn(`Could not record failure for swarm ${params.teamId} message #${seq}: ${String(ledgerError)}`); }
          observe?.("outcome", "error", { ...lineage, ledger_marker: recorded ? "written" : "failed" });
          return { isError: true, text: `Message #${seq} was not delivered. ${detail}` };
        }
        observe?.("handoff", "handed_off", { ...lineage, paseo_attempted: true, paseo_accepted: true });
        let warning = "";
        try { await append({ seq, deliveryId, status: "delivered" }); }
        catch (error) {
          warning = " The swarm feed could not record the confirmation.";
          console.warn(`Could not confirm delivery for swarm ${params.teamId} message #${seq}: ${String(error)}`);
        }

        const notice = await takeExpiryNotices(root, rel, params, undefined, ledger).catch(() => "");
        observe?.("outcome", "handed_off", { ...lineage, ledger_marker: warning ? "failed" : "written" });
        return {
          text: acceptedText + warning + notice + busyHint + bindingNotice,
          structuredContent: {
            seq,
            messageId: `#${seq}`,
            threadId: input.threadId,
            ...(replyToSeq !== undefined ? { replyTo: `#${replyToSeq}` } : {}),
            toMemberId: input.toMemberId,
            toAgentId: targetAgent.id,
            deliveryStatus: "accepted",
            ...(recipientBusy ? { recipientBusy: true } : {}),
          },
        };
      });
      const submit = async (outboxLocked: boolean) => {
        const result = await prepare(outboxLocked);
        if (typeof result === "symbol") return result;
        if (!attributed) observer?.gap(params, "send_route_unavailable");
        if ("drain" in result && typeof result.drain === "function") return result.drain();
        return result;
      };
      const result = await submit(false);
      if (typeof result !== "symbol") return result;
      return exclusive(outboxLock({ ...params, root }), async () => {
        const locked = await submit(true);
        if (typeof locked === "symbol") throw new Error("The provider outbox lock could not be acquired.");
        return locked;
      });
    },
  });
}

function senderAncestry(effective: ReturnType<typeof effectiveGenerated>, memberId: string) {
  return effective.launch.get(memberId)?.parent ? "passed" : "not_applicable";
}

function bindingState(match: boolean | undefined, runtimeWorkspace: string | undefined, workspace: string) {
  return match === true ? "matched" : match === false ? "mismatch" : runtimeWorkspace && runtimeWorkspace !== workspace ? "foreign" : "missing";
}

type Agent = Awaited<ReturnType<Api["agents"]["list"]>>["entries"][number]["agent"];
type OwnTeam = NonNullable<Awaited<ReturnType<typeof researchContext>>["own"]>;
type Effective = ReturnType<typeof effectiveGenerated>;
const timers = new Map<string, { timer?: ReturnType<typeof setTimeout>; wake: boolean }>();
let hooksAvailable = false;
let stopped = false;
let notify: PluginServerContext["notifications"] | undefined;

/** Run `work` after every send and drain in progress has ended. Callers that need the Project lock take it first. */
export function withMessagingStopped<T>(scope: QueueScope, work: () => Promise<T>) {
  return exclusive(outboxLock(scope), () => exclusive(feedLock(scope), work));
}
const logQueueError = () => console.warn("Could not reconcile the Swarm message outbox. It will be retried.");

function isSwarmSession(scope: QueueScope, effective: Effective, agent: Agent) {
  const memberId = agent.labels[MEMBER_LABEL];
  if (agent.archivedAt || agent.workspaceId !== scope.workspaceId || agent.labels[TEAM_LABEL] !== scope.teamId ||
      !effective.team.members.some(member => member.id === memberId)) return false;
  const approval = effective.launch.get(memberId);
  return (agent.labels[GENERATED_LABEL] === approval?.key && (!approval || approval.sessions.get(agent.id) === memberId)) ||
    !!promotedSession(effective, scope.workspaceId, memberId, agent);
}

export function occupancyState(agent: Pick<Agent, "status" | "attentionReason">): NonNullable<QueueSession["state"]> {
  return agent.attentionReason === "permission" ? "awaiting_permission" : agent.status === "running" ? "running" :
    agent.status === "initializing" ? "initializing" : "idle";
}

function sessionActivity(agent: Agent, capture = false): QueueSession {
  const running = agent.status === "running" || agent.attentionReason === "permission";
  return { provider: agent.provider, running, occupied: running || agent.status === "initializing",
    ...(capture && { memberId: agent.labels[MEMBER_LABEL], state: occupancyState(agent) }) };
}

function countableSessions(scope: QueueScope, effective: Effective, agents: readonly Agent[], capture = false) {
  return new Map(agents.filter(agent => isSwarmSession(scope, effective, agent)).map(agent => [agent.id, sessionActivity(agent, capture)]));
}

function expiryNotice(item: QueueItem) {
  return formatExpiryNotice(queueExpiryNotice(item));
}

function queueExpiryNotice(item: QueueItem): ExpiryNotice {
  const { seq, deliveryId, fromAgentId, toMemberId, timestamp } = item.message;
  return { seq, deliveryId, senderAgentId: fromAgentId, recipient: toMemberId,
    ...(item.expiryReason === "timeout" ? { minutes: Math.max(1, Math.round((item.expiresAt - timestamp) / 60_000)) } : {}),
    ...(item.settled && item.expiryReason !== "timeout" ? { switched: true } : {}) };
}

function formatExpiryNotice({ seq, recipient, minutes, switched, returned }: ExpiryNotice) {
  if (returned) return `Your message #${seq} to ${recipient} was not delivered before this Swarm returned to Paseo.`;
  if (switched) return `Your message #${seq} to ${recipient} was not delivered before this Swarm switched to the kernel.`;
  return minutes ? `Your message #${seq} to ${recipient} expired after ${minutes} min.`
    : `Your message #${seq} to ${recipient} expired because its session or permissions changed.`;
}

/** The caller has checked that this session is this member now. */
async function takeExpiryNotices(root: string, rel: string, sender: Pick<MessengerScope, "senderMemberId" | "senderAgentId">, currentSeq?: number,
  ledger?: Awaited<ReturnType<typeof readLedger>>) {
  const { expiryNotices, noted } = ledger ?? await readLedger(root, rel);
  const notices: string[] = [];
  for (const [key, notice] of expiryNotices) {
    const own = notice.senderMemberId === undefined ? notice.senderAgentId === sender.senderAgentId : notice.senderMemberId === sender.senderMemberId;
    if (noted.has(key) || !own) continue;
    await appendLedger(root, rel, { seq: notice.seq, deliveryId: notice.deliveryId, status: "expiry-noted" });
    if (notice.seq !== currentSeq) notices.push(formatExpiryNotice(notice));
  }
  return notices.length ? ` Note: ${notices.join(" ")}` : "";
}

/**
 * Messages that expired in the kernel: a line for the sender's next answer, and one notice for the user. Both are in the ledger, so a
 * restart repeats neither, and a sender that has not seen its line before a hand-back still gets it. False: the user's notice has to wait.
 */
export async function noteKernelExpiry(scope: QueueScope, expired: readonly ExpiredMessage[]) {
  return exclusive(feedLock(scope), async () => {
    const rel = teamFeedFile(scope.teamId, await resolveTeamStorageRoot(scope.root, scope.teamId));
    const ledger = await readLedger(scope.root, rel);
    let { needsNewline } = ledger;
    const write = async (entry: object) => { await appendLedger(scope.root, rel, entry, needsNewline); needsNewline = false; };
    const keyOf = ({ seq, deliveryId }: ExpiredMessage) => deliveryKey(seq, deliveryId);
    for (const { openAgentId: _now, ...message } of expired) if (!ledger.expiryNotices.has(keyOf(message))) await write({ ...message, status: "queue-expired" });
    const untold = expired.filter(message => !ledger.told.has(keyOf(message)));
    if (!untold.length) return true;
    if (!notify) return false;
    const shown = untold.slice(0, 5).map(({ seq, recipient }) => `#${seq} to ${recipient.slice(0, 60)}`).join(", ");
    const sender = untold.find(message => message.openAgentId)?.openAgentId;
    const { status } = await notify.send({ key: `${generatedHash(untold.map(message => message.deliveryId))}:expired`,
      ...(untold.length === 1 ? { title: "Swarm message expired", body: formatExpiryNotice(untold[0]!) }
        : { title: `${untold.length} Swarm messages expired`, body: `They were not delivered: ${shown}${untold.length > 5 ? ` and ${untold.length - 5} more` : ""}.` }),
      ...(sender && { open: { type: "agent" as const, agentId: sender } }) });
    if (status === "rate_limited") return false;
    for (const { seq, deliveryId } of untold) await write({ seq, deliveryId, status: "expiry-told" });
    return true;
  });
}

const needsOutboxWork = (item: QueueItem) => isWaiting(item) || item.reserved || (item.status === "expired" && !item.expiryReported);

async function projectOutboxStatus(scope: QueueScope, outbox: Awaited<ReturnType<typeof openMessageOutbox>>, paseo: Api) {
  const unreported = outbox.items.filter(item => item.status === "expired" && !item.expiryReported);
  if (unreported.length) {
    await exclusive(feedLock(scope), async () => {
      const rel = teamFeedFile(scope.teamId, await resolveTeamStorageRoot(scope.root, scope.teamId));
      const ledger = await readLedger(scope.root, rel);
      for (const item of unreported) {
        const notice = queueExpiryNotice(item);
        const key = deliveryKey(notice.seq, notice.deliveryId);
        if (!ledger.expiryNotices.has(key)) {
          await appendLedger(scope.root, rel, { ...notice, status: "queue-expired" }, ledger.needsNewline);
        }
        item.expiryReported = true;
        await outbox.save();
      }
    });
  }
  for (const item of outbox.items) {
    const state = deliveryStatusOf(item);
    const { deliveryId, fromAgentId, toMemberId, seq } = item.message;
    if (item.timelineStatus !== state) {
      try {
        await paseo.agents.ref(fromAgentId).timeline.append({ id: `${deliveryId}:${state}`, type: "plugin",
          kind: "swarm-message-delivery", version: 1, data: { state, seq, recipient: toMemberId } });
        item.timelineStatus = state;
        await outbox.save();
      } catch { /* Feed state remains authoritative if the sender timeline is unavailable. */ }
    }
    if (state === "expired" && !item.notified && notify) {
      try {
        const result = await notify.send({ key: `${deliveryId}:expired`, title: "Swarm message expired", body: expiryNotice(item),
          open: { type: "agent", agentId: fromAgentId } });
        if (result.status === "rate_limited") continue;
        item.notified = true;
        await outbox.save();
      } catch { /* Keep the notice in the feed and in the sender's next tool result. */ }
    }
  }
}

/** The checks and the Paseo calls behind one outbox item. `owned` throws unless this caller may send for the Swarm now. */
function nativeDelivery(scope: QueueScope, paseo: Api, effective: Effective, owned: () => Promise<void>, capture = false) {
  return {
    async authorized(item: QueueItem) {
      const { fromAgentId, fromMemberId, toAgentId, toMemberId } = item.message;
      await assertNoPendingMigration(scope.root, scope.projectId, scope.teamId);
      // Throwing keeps the item queued. Another worker may have protected the swarm since this drain started.
      await owned();
      const resolution = await projectTeamWorkspaces({ id: scope.projectId, name: scope.projectId, root: scope.root }, paseo);
      const { own: current, errors } = resolveProjectTeam(resolution.listing, scope.teamId);
      if (errors.length) throw new Error("The Swarm definition is changing.");
      if (!current || resolution.byWorkspaceId.get(scope.workspaceId)?.file !== current.file) return false;
      const runtime = await readResearchRuntime(scope.root, scope.teamId);
      if (runtimeMemberMatch(runtime, scope.workspaceId, fromMemberId, fromAgentId) !== true ||
          runtimeMemberMatch(runtime, scope.workspaceId, toMemberId, toAgentId) !== true) return false;
      const live = effectiveGenerated(current.team, await activeGenerated(scope.root, scope.projectId, current.team, scope.workspaceId));
      const handle = paseo.agents.ref(toAgentId);
      const target = (await handle.refresh())?.agent;
      if (!target || target.provider !== item.provider || target.labels[MEMBER_LABEL] !== toMemberId ||
          !isSwarmSession(scope, live, target)) return false;
      return !await checkSender({ ...scope, paseo, senderAgentId: fromAgentId, senderMemberId: fromMemberId,
        generatedKey: item.generatedKey }, scope.root, current, live, toMemberId, { id: fromAgentId, workspaceId: scope.workspaceId }, true);
    },
    send: (item: QueueItem) => paseo.agents.ref(item.message.toAgentId).send(formatDeliveredEnvelope(item.message),
      { sourceAgentId: item.message.fromAgentId, activeTurnBehavior: "queue", messageId: item.message.deliveryId }),
    async settled(item: QueueItem) {
      const ref = paseo.agents.ref(item.message.toAgentId);
      if ((await ref.queue.list()).items.some(entry => entry.id === item.message.deliveryId)) return;
      const agent = (await ref.refresh())?.agent;
      if (agent && isSwarmSession(scope, effective, agent)) return sessionActivity(agent, capture);
    },
  };
}

async function drainForSwarm(scope: QueueScope, paseo: Api, own: OwnTeam, effective: Effective,
  outbox: Awaited<ReturnType<typeof openMessageOutbox>>, agents: readonly Agent[],
) {
  const observer = shadowRuntime(paseo)?.observer;
  const capture = observer?.active(scope) ?? false;
  const gate = await outageGate(scope, own.team.orchestratorMemberId, outbox.items);
  const sessions = countableSessions(scope, effective, agents, capture);
  // Paseo can show a session as idle for a moment after it took "continue".
  const moves = await movesOrNone(scope);
  for (const agentId of [...gate?.continued ?? [], ...justMoved(moves)]) {
    const session = sessions.get(agentId);
    if (session) sessions.set(agentId, { ...session, occupied: true });
  }
  await drainMessageOutbox(outbox, own.team.concurrency, {
    ...nativeDelivery(scope, paseo, effective, () => assertNativeOwned(paseo, scope), capture),
    ...(capture && { onBackup: backupsInUse(own.team, await readResearchRuntime(scope.root, scope.teamId).catch(() => null)) }),
    out: gate?.out, claiming: gate?.claiming, sessions, stopping: () => stopped,
    // During a move, the sessions in these messages are about to change. "Continue" comes first.
    held: (item, recipient) => !!moves?.open.some(move => move.memberId === item.message.toMemberId || (!move.moved && move.memberId === item.message.fromMemberId)) ||
      !!gate?.held(item, recipient),
    capture: capture && observer ? operation => observer.attempt(scope, operation) : undefined,
    occupancy: capture && observer ? data => observer.fact(scope, "occupancy", data) : undefined,
  });
  await projectOutboxStatus(scope, outbox, paseo);
}

/** What Paseo and the Project say about the sessions, before the plugin starts a turn in one. The caller holds the outbox lock. */
export async function nativeContinueSide(scope: QueueScope, paseo: Api): Promise<ContinueSide | undefined> {
  if (await nativeFence(paseo, scope)) return;
  await assertNoPendingMigration(scope.root, scope.projectId, scope.teamId);
  const { listing, byWorkspaceId } = await projectTeamWorkspaces({ id: scope.projectId, name: scope.projectId, root: scope.root }, paseo);
  const { own, errors } = resolveProjectTeam(listing, scope.teamId);
  if (errors.length || !own || byWorkspaceId.get(scope.workspaceId)?.file !== own.file) return;
  const effective = effectiveGenerated(own.team, await activeGenerated(scope.root, scope.projectId, own.team, scope.workspaceId));
  const runtime = await readResearchRuntime(scope.root, scope.teamId);
  const agents = await allPages(cursor => paseo.agents.list({ filter: { includeBackground: true }, page: { limit: 100, cursor } }));
  const sessions = countableSessions(scope, effective, agents.map(entry => entry.agent));
  const taken = new Map<string, Set<string>>();
  const take = (provider: string, agentId: string) => taken.set(provider, (taken.get(provider) ?? new Set()).add(agentId));
  for (const [agentId, { provider, occupied }] of sessions) if (occupied) take(provider, agentId);
  for (const item of (await openMessageOutbox(scope)).items) if (item.reserved) take(item.provider, item.message.toAgentId);
  for (const { provider, agentId } of justContinued(await openOutages(scope))) take(provider, agentId);
  for (const agentId of justMoved(await movesOrNone(scope))) {
    const provider = sessions.get(agentId)?.provider;
    if (provider) take(provider, agentId);
  }
  return {
    orchestratorMemberId: own.team.orchestratorMemberId,
    session(memberId) {
      const bound = runtime?.workspaceId === scope.workspaceId ? runtime.members.filter(entry => entry.id === memberId) : undefined;
      if (!bound) return null;
      return bound.length === 1 && bound[0]!.agentId && sessions.has(bound[0]!.agentId) ? bound[0]!.agentId : undefined;
    },
    mayStart(provider, agentId) {
      const cap = own.team.concurrency?.perProvider[provider], others = taken.get(provider);
      return !others?.has(agentId) && (cap === undefined || (others?.size ?? 0) < cap);
    },
    async own() {
      await assertNoPendingMigration(scope.root, scope.projectId, scope.teamId);
      await assertNativeOwned(paseo, scope);
    },
  };
}

export type OpenNativeMessage = { message: StructuredFeedMessage; provider?: string; expiresAt?: number;
  state: "queued" | "sending" | "uncertain" | "accepted" | "direct_pending" };

/**
 * Every message whose delivery the native path has not finished, by number. Messages that an earlier switch settled are
 * left out. Call this with messaging stopped, so that no send is running.
 */
export async function openNativeMessages(scope: QueueScope): Promise<OpenNativeMessage[]> {
  const { items } = await openMessageOutbox(scope, true);
  const found = items.flatMap((item): OpenNativeMessage[] => {
    const state = isWaiting(item) || item.status === "uncertain" ? item.status as "queued" | "sending" | "uncertain"
      : item.status === "delivered" && item.reserved ? "accepted" : undefined;
    return state && !item.settled ? [{ message: item.message, provider: item.provider, expiresAt: item.expiresAt, state }] : [];
  });
  const known = new Set(items.map(item => item.message.deliveryId));
  const { references } = await readLedger(scope.root, teamFeedFile(scope.teamId, await resolveTeamStorageRoot(scope.root, scope.teamId)));
  // Messaging is stopped, so a direct send without an outcome was interrupted or lost its confirmation.
  for (const { message, status } of references.values()) {
    if (status === "pending" && !known.has(message.deliveryId)) found.push({ message, state: "direct_pending" });
  }
  return found.sort((a, b) => a.message.seq - b.message.seq);
}

/** The outbox status of one native message, or `direct` with its recipient if only the Feed knows it. */
export async function nativeMessage(scope: QueueScope, deliveryId: string) {
  const item = (await openMessageOutbox(scope, true)).items.find(({ message }) => message.deliveryId === deliveryId);
  if (item) return { status: item.status, toAgentId: item.message.toAgentId };
  const { references } = await readLedger(scope.root, teamFeedFile(scope.teamId, await resolveTeamStorageRoot(scope.root, scope.teamId)));
  const found = [...references.values()].find(({ message }) => message.deliveryId === deliveryId);
  return found && { status: "direct" as const, toAgentId: found.message.toAgentId };
}

/**
 * Try one waiting outbox message for a switch, with the checks of the normal queue. `owned` stands for the native
 * ownership, because the Swarm is already protected. Returns the outbox status; `queued` means that nothing was sent yet, and
 * `held` that this is because the recipient cannot work.
 */
export function sendWaitingMessage(scope: QueueScope, paseo: Api, deliveryId: string, owned: () => Promise<void>) {
  return exclusive(outboxLock(scope), async () => {
    const outbox = await openMessageOutbox(scope, true);
    const item = outbox.items.find(entry => entry.message.deliveryId === deliveryId);
    if (item?.status !== "queued") return item && { ...item, held: false };
    const { listing, byWorkspaceId } = await projectTeamWorkspaces({ id: scope.projectId, name: scope.projectId, root: scope.root }, paseo);
    const { own, errors } = resolveProjectTeam(listing, scope.teamId);
    if (errors.length || !own || byWorkspaceId.get(scope.workspaceId)?.file !== own.file) return { ...item, held: false };
    const effective = effectiveGenerated(own.team, await activeGenerated(scope.root, scope.projectId, own.team, scope.workspaceId));
    const agents = await allPages(cursor => paseo.agents.list({ filter: { includeBackground: true }, page: { limit: 100, cursor } }));
    const sessions = countableSessions(scope, effective, agents.map(entry => entry.agent));
    // An interrupted send may still start a turn, so its recipient counts as busy. Settlement looks for that send itself.
    for (const { status, message } of outbox.items) {
      const session = status === "sending" && sessions.get(message.toAgentId);
      if (session) sessions.set(message.toAgentId, { ...session, occupied: true });
    }
    // A cancelled switch leaves the message here, so its expiry must go on standing still during an outage.
    const gate = await outageGate(scope, own.team.orchestratorMemberId, outbox.items);
    let held = false;
    await drainMessageOutbox({ items: outbox.items.filter(entry => entry === item || (entry.reserved && !isWaiting(entry))), save: outbox.save },
      own.team.concurrency, { ...nativeDelivery(scope, paseo, effective, owned), ...gate, sessions,
        // What the drain itself decided: the waiting time can end while it runs.
        ...(gate && { held: (entry, recipient) => {
          const answer = gate.held(entry, recipient);
          if (entry === item) held = answer;
          return answer;
        } }) });
    return { ...item, held };
  });
}

/**
 * After the switch, end what the native side still shows as open. Then a later hand-back sends none of it again, and the
 * senders see what did not arrive. It can be repeated. Returns the messages of `settled`, by number.
 */
export function closeNativeMessages(scope: QueueScope, paseo: Api, settled: ReadonlyMap<string, "delivered" | "expired" | "uncertain">) {
  return exclusive(outboxLock(scope), async () => {
    const outbox = await openMessageOutbox(scope, true);
    for (const item of outbox.items) {
      const status = settled.get(item.message.deliveryId);
      if (!status) continue;
      if (isWaiting(item)) {
        item.status = status;
        if (status === "expired") item.expiryReason = "inactive";
      }
      item.reserved = false;
      item.settled = true;
    }
    await outbox.save();
    const closed = outbox.items.map(item => item.message);
    await exclusive(feedLock(scope), async () => {
      const rel = teamFeedFile(scope.teamId, await resolveTeamStorageRoot(scope.root, scope.teamId));
      const { references, needsNewline } = await readLedger(scope.root, rel);
      const queued = new Set(outbox.items.map(item => item.message.deliveryId));
      let newline = needsNewline;
      for (const { message, status } of references.values()) {
        const { seq, deliveryId } = message;
        if (queued.has(deliveryId)) continue;
        closed.push({ ...message, threadId: message.threadId ?? "" });
        if (status !== "pending" || settled.get(deliveryId) !== "delivered") continue;
        await appendLedger(scope.root, rel, { seq, deliveryId, status: "delivered" }, newline);
        newline = false;
      }
    });
    await projectOutboxStatus(scope, outbox, paseo);
    return closed.filter(({ deliveryId }) => settled.has(deliveryId)).sort((a, b) => a.seq - b.seq);
  });
}

export async function drainTeamQueue(scope: QueueScope, paseo: Api) {
  if (!hooksAvailable) return false;
  return exclusive(outboxLock(scope), async () => {
    const outbox = await openMessageOutbox(scope);
    if (!outbox.items.some(needsOutboxWork)) return false;
    // Settlement owns these items now. Do not send, expire or report them, and look again after a hand-back.
    if (await nativeFence(paseo, scope)) return "fenced";
    const observer = shadowRuntime(paseo)?.observer;
    const capture = observer?.active(scope) ? ((operation: "drain" | "expiry") => observer.attempt(scope, operation)) : undefined;
    await expireOverdueMessages(outbox, Date.now(), capture, count => observer?.gap(scope, "plugin_expiry_batch_limit", count));
    const workspace = await paseo.workspaces.ref(scope.workspaceId).refresh();
    const project = { id: scope.projectId, root: scope.root, name: scope.projectId };
    const resolution = await projectTeamWorkspaces(project, paseo);
    const { own, errors } = resolveProjectTeam(resolution.listing, scope.teamId);
    if (errors.length) {
      await projectOutboxStatus(scope, outbox, paseo);
      return outbox.items.some(needsOutboxWork);
    }
    if (!workspace || workspace.archivingAt || workspace.projectId !== scope.projectId ||
        await realpath(workspace.workspaceDirectory).catch(() => null) !== scope.root || !own || resolution.byWorkspaceId.get(scope.workspaceId)?.file !== own.file) {
      const expiry: ReturnType<typeof expiryObservation>[] = [];
      let dropped = 0;
      for (const item of outbox.items) {
        if (isWaiting(item)) {
          if (capture && expiry.length < 128) expiry.push(expiryObservation(item, Date.now(), "authorization", capture));
          else if (capture) dropped++;
          item.status = item.status === "sending" ? "uncertain" : "expired";
          item.expiryReason = "inactive";
        }
        item.reserved = false;
      }
      if (dropped) observer?.gap(scope, "plugin_expiry_batch_limit", dropped);
      try { await outbox.save(); }
      catch (error) { expiry.forEach(finish => finish?.("failed")); throw error; }
      expiry.forEach(finish => finish?.("written"));
      await projectOutboxStatus(scope, outbox, paseo);
      return false;
    }
    const effective = effectiveGenerated(own.team, await activeGenerated(scope.root, scope.projectId, own.team, scope.workspaceId));
    const agents = await allPages(cursor => paseo.agents.list({ filter: { includeBackground: true }, page: { limit: 100, cursor } }));
    await drainForSwarm(scope, paseo, own, effective, outbox, agents.map(entry => entry.agent));
    const work = outbox.items.filter(needsOutboxWork);
    return !work.length ? false : await allHeld(scope, work) ? "held" : true;
  });
}

/** Look at the queue of this Swarm now, and again while something waits. */
export function wakeTeamQueue(scope: QueueScope, paseo: Api) {
  if (!hooksAvailable) return;
  const key = queueKey(scope);
  const existing = timers.get(key);
  if (existing && !existing.timer) { existing.wake = true; return; }
  if (existing?.timer) clearTimeout(existing.timer);
  const state: { timer?: ReturnType<typeof setTimeout>; wake: boolean } = { wake: false };
  const schedule = (delay: number) => {
    state.timer = setTimeout(async () => {
      state.timer = undefined;
      const pending = await inBackground(drainTeamQueue(scope, paseo)).catch(() => { logQueueError(); return true; });
      if (timers.get(key) !== state) return;
      if (!pending && !state.wake) { timers.delete(key); return; }
      const next = state.wake ? 0 : pending === "fenced" || pending === "held" ? 60_000 : 5_000;
      state.wake = false;
      schedule(next);
    }, delay);
    // React Native's ambient timer type is numeric, but this timer is owned by the Node worker.
    (state.timer as unknown as NodeJS.Timeout).unref();
  };
  timers.set(key, state);
  schedule(0);
}

export function registerConcurrencyHooks(server: Pick<PluginServerContext, "addHook" | "notifications">,
  afterTurn?: (agent: { id: string; workspaceId: string | null }, paseo: Api) => Promise<void>, turnRecorded?: (paseo: Api) => void) {
  const wake = async (agent: { id: string; workspaceId: string | null }, paseo: Api, source: "turn" | "archive",
    turn?: { event: "finished" | "failed"; id: string | null; outcome?: Parameters<typeof recordTurn>[2]["outcome"] }) => {
    const workspaceId = agent.workspaceId;
    if (!workspaceId) return;
    const current = (await paseo.agents.ref(agent.id).refresh())?.agent;
    const teamId = current?.labels[TEAM_LABEL];
    if (!workspaceId || !teamId) return;
    const project = await projectOf(paseo, { workspaceId }).catch(() => null);
    if (project) {
      const scope = { root: await realpath(project.root), projectId: project.id, workspaceId, teamId };
      const member = current?.workspaceId === workspaceId ? current.labels[MEMBER_LABEL] : undefined;
      // Before the queue looks for the next message, it has to know whether this member can work.
      if (member && turn?.outcome && !current?.archivedAt) {
        await recordTurn(scope, paseo, { agentId: agent.id, memberId: member, provider: current!.provider, turnId: turn.id, outcome: turn.outcome })
          .catch(error => console.warn(`The end of a Swarm member's turn was not recorded: ${String(error)}`));
      }
      wakeTeamQueue(scope, paseo);
      if (member) shadowRuntime(paseo)?.observer.fact(scope, source, { agent_ref: agent.id, member_id: member,
        event: turn?.event, event_id: turn?.id ?? undefined });
      nativeOutcome(paseo, scope, source === "turn" ? "agent_turn" : "agent_archive", turn?.event === "failed" ? "error" : "allow", {
        agent_ref: agent.id, member_id: member, event_id: turn?.id ?? undefined, provider: current?.provider, wake_source: source, placement_known: !!member,
      });
    }
  };
  try {
    server.addHook("agent.turn.after", async ({ agent, outcome, turnId }, { paseo }) => {
      // One after the other for each session, so that an older turn never overwrites a newer one.
      void inBackground(exclusive(`turn-ended:${agent.id}`, () => wake(agent, paseo, "turn", { event: outcome?.kind === "failed" ? "failed" : "finished", id: turnId, outcome })))
        .catch(logQueueError).finally(() => turnRecorded?.(paseo));
      void afterTurn?.(agent, paseo).catch(error => console.warn(`Could not reload updated swarm member ${agent.id}: ${String(error)}`));
    });
    server.addHook("agent.archive.after", async ({ agent }, { paseo }) => { void inBackground(wake(agent, paseo, "archive")).catch(logQueueError); });
    hooksAvailable = true;
    stopped = false;
    notify = server.notifications;
  } catch {
    hooksAvailable = false;
    console.warn("Swarm concurrency is disabled because Paseo lifecycle hooks are unavailable.");
  }
  return () => {
    hooksAvailable = false;
    stopped = true;
    notify = undefined;
    for (const state of timers.values()) if (state.timer) clearTimeout(state.timer);
    timers.clear();
  };
}

export async function resumeConcurrencyOnOpen(request: { workspaceId: string | null; labels: Readonly<Record<string, string>> }, paseo: Api) {
  const workspaceId = request.workspaceId, teamId = request.labels[TEAM_LABEL];
  if (!hooksAvailable || !workspaceId || !teamId) return;
  const project = await projectOf(paseo, { workspaceId });
  wakeTeamQueue({ root: await realpath(project.root), projectId: project.id, workspaceId, teamId }, paseo);
}

export async function teamConcurrencyStatus(scope: QueueScope, paseo: Api, effective: Effective, agents: readonly Agent[]) {
  const outbox = await openMessageOutbox(scope);
  if (outbox.items.some(needsOutboxWork)) wakeTeamQueue(scope, paseo);
  const observer = shadowRuntime(paseo)?.observer;
  const observe = observer?.attempt(scope, "status");
  const sessions = countableSessions(scope, effective, agents, !!observe);
  const providers = providerCounts(outbox.items, sessions, effective.team.concurrency);
  if (observe && observer) {
    const reserved = new Set(outbox.items.filter(item => item.reserved && sessions.get(item.message.toAgentId)?.provider === item.provider)
      .map(item => item.message.toAgentId));
    for (const [agentRef, session] of sessions) observer.fact(scope, "occupancy", { member_id: session.memberId,
      agent_ref: agentRef, state: session.state, reserved: reserved.has(agentRef) });
    const caps = effective.team.concurrency?.perProvider;
    const onBackup = backupsInUse(effective.team, await readResearchRuntime(scope.root, scope.teamId).catch(() => null)).members.size > 0;
    observe("outcome", "allow", { source: "available", providers: providers.length,
      project_ref: scope.projectId, workspace_ref: scope.workspaceId, placement: "matched",
      ...(onBackup ? { unavailable: [ON_BACKUP, "provider_counts"] } : providers.length <= 32 ? { provider_counts: providers.map(row => ({ ...row, ...(caps && Object.hasOwn(caps, row.provider) && { cap: caps[row.provider] }) })) }
        : { unavailable: ["provider_counts"] }) });
  }
  return { available: hooksAvailable, providers };
}

export async function setTeamConcurrency({ workspaceId, policy }: RpcInput<typeof researchConcurrencySetRpc>, { paseo }: PluginHandlerContext) {
  const project = await projectOf(paseo, { workspaceId });
  const root = await realpath(project.root);
  return withProjectWriteLock(root, async () => {
    const { own, listing, workspace } = await researchContext({ workspaceId }, paseo, project);
    if (!own || !workspace || teamFileErrors(listing, own.file).length ||
        await realpath(workspace.workspaceDirectory).catch(() => null) !== root) throw new Error("The Workspace has no valid Swarm definition.");
    if (policy && Object.keys(policy.perProvider).length && !hooksAvailable) throw new Error("Paseo concurrency hooks are unavailable.");
    await assertNativeOwned(paseo, { projectId: project.id, workspaceId, teamId: own.team.id, definition: own.file });
    await assertNoPendingMigration(root, project.id, own.team.id);
    const source = await projectImportText(root, own.file);
    if (source === null) throw new Error("The Swarm definition disappeared.");
    await writeProjectFile(root, own.file, serializeTeamConfig(own.file, { ...own.team, concurrency: policy ?? undefined }, source));
    observedDefinitionChange(paseo, { projectId: project.id, workspaceId, teamId: own.team.id }, "other");
    wakeTeamQueue({ root, projectId: project.id, workspaceId, teamId: own.team.id }, paseo);
    return policy;
  });
}
