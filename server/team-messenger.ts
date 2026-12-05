import { mayMessageSpawnedMember } from "./swarm-spawn";
import { readGeneratedEvents } from "./generated-events";
import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import { defineAgentTool } from "@getpaseo/plugin/server";
import type { RpcInput, RpcOutput } from "@getpaseo/plugin";
import { randomUUID } from "node:crypto";
import { appendFile, readFile, realpath } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import type { researchFeedRpc } from "../shared/research-rpc";
import { THREAD_ID_PATTERN } from "../shared/message-digest";
import { MEMBER_LABEL, TEAM_LABEL, type ResearchTeam } from "../shared/research-team";
import { FeedTagSchema, StructuredFeedMessageSchema, TEAM_SEND_MESSAGE_TOOL, type StructuredFeedMessage } from "../shared/team-feed";
import { allowsSwarmTool, memberRole } from "../shared/swarm-grants";
import { teamFeedFile } from "../shared/team-storage";
import { allPages } from "./pagination";
import { projectFileInfo } from "./project-files";
import { exclusive, researchContext } from "./research-team";
import { projectTeams, resolveProjectTeam } from "./team-directory";
import { resolveTeamStorageRoot } from "./swarm-paths";
import { activeGenerated, effectiveGenerated, GENERATED_LABEL, promotedSession } from "./generated-layer";

type Api = PluginHandlerContext["paseo"];

const ToolInputSchema = z.object({
  toMemberId: z.string().trim().min(1).describe("Target teammate member ID (not agentId or roleId)."),
  threadId: z.string().trim().regex(THREAD_ID_PATTERN, "Use a short alphanumeric/hyphen/underscore thread slug.").describe("Short thread slug; reuse the incoming thread ID when replying, or pick a short kebab-case slug for a new topic."),
  threadTitle: z.string().trim().min(1).max(80).optional().describe("Optional short human-readable title when starting a new thread."),
  replyTo: z.string().trim().regex(/^#[1-9]\d*$/, "Use #N format such as #3.").optional().describe("Optional #N message ID this message replies to or cites."),
  summary: z.string().trim().min(1).max(160).describe("Required concise 1-sentence summary shown in the team chat feed."),
  body: z.string().trim().min(1).max(65_536).describe("Full message content delivered to the recipient."),
  tag: FeedTagSchema.optional().describe("Optional semantic tag: task, question, update, report, blocker, or decision."),
});

// A pending record precedes its terminal marker. Legacy records are delivered by default.
// Only delivered records appear in the feed. Delivered and pending records can be cited.
type DeliveryStatus = "delivered" | "failed";
const deliveryKey = (seq: number, deliveryId: string) => JSON.stringify([seq, deliveryId]);

async function readLedger(root: string, rel: string) {
  const info = await projectFileInfo(root, rel);
  const raw = info ? await readFile(join(root, rel), "utf8") : "";
  const records = new Map<number, { message: StructuredFeedMessage; pending: boolean }>();
  const outcomes = new Map<string, DeliveryStatus>();
  let maxSeq = 0;
  for (const line of raw.split(/\r?\n/)) {
    if (!line.trim()) continue;
    let entry: unknown;
    try {
      entry = JSON.parse(line);
    } catch {
      // Skip malformed partial lines so the feed remains readable.
      continue;
    }
    if (!entry || typeof entry !== "object" || !("seq" in entry) || typeof entry.seq !== "number" || !Number.isSafeInteger(entry.seq) || entry.seq <= 0) continue;
    const { seq } = entry;
    maxSeq = Math.max(maxSeq, seq);
    const status = "status" in entry ? entry.status : undefined;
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
  const statuses = new Map<number, DeliveryStatus | "pending">();
  for (const [seq, { message, pending }] of records) {
    const status = outcomes.get(deliveryKey(seq, message.deliveryId)) ?? (pending ? "pending" : "delivered");
    statuses.set(seq, status);
    if (status === "delivered") messages.push(message);
  }
  return { messages, statuses, maxSeq, needsNewline: raw.length > 0 && !raw.endsWith("\n") };
}

export async function readFeedLedger(projectRoot: string, teamId: string): Promise<StructuredFeedMessage[]> {
  const root = await realpath(projectRoot);
  const file = teamFeedFile(teamId, await resolveTeamStorageRoot(root, teamId));
  return (await readLedger(root, file)).messages;
}

export async function readTeamFeed(
  target: RpcInput<typeof researchFeedRpc>,
  { paseo }: PluginHandlerContext,
): Promise<RpcOutput<typeof researchFeedRpc>> {
  const { project, own } = await researchContext(target, paseo);
  if (!own) return { teamId: null, messages: [] };
  const [messages, events] = await Promise.all([readFeedLedger(project.root, own.team.id), readGeneratedEvents(await realpath(project.root), own.team.id)]);
  return { teamId: own.team.id, messages, ...(events.length ? { events } : {}) };
}

export function teamMessengerPrompt(team: ResearchTeam, memberId: string, allowNativeFallback = true): string {
  const teammates = team.members
    .filter(member => member.id !== memberId)
    .map(member => `${member.id} (${member.roleId})`)
    .join(", ");
  return [
    "## Structured team messaging",
    `Prefer the \`team_send_message\` tool when contacting teammates${teammates ? ` (${teammates})` : ""}.`,
    "Include `toMemberId`, `threadId` (reuse the incoming `[#N | thread: <slug>]` when replying, or pick a short kebab-case slug for a new topic), `replyTo` (`#N` when citing an earlier message), a concise 1-sentence `summary`, and `body`.",
    allowNativeFallback
      ? "Fall back to `send_agent_prompt` with `notifyOnFinish: false` only if `team_send_message` is unavailable in your harness."
      : "Use only `team_send_message` for team communication within your saved grants. Respect a denial and ask the user if you need a different recipient.",
  ].join("\n");
}

function formatDeliveredEnvelope(record: StructuredFeedMessage & { threadId: string }): string {
  const parts = [`#${record.seq}`, `thread: ${record.threadId}`];
  if (record.replyToSeq !== undefined) parts.push(`re: #${record.replyToSeq}`);
  if (record.tag) parts.push(record.tag);
  return `[${parts.join(" | ")}] Summary: ${record.summary}\n\n${record.body}`;
}

export function createTeamSendMessageTool(params: {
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
  ensureStorage: (projectRoot: string, teamId: string) => Promise<Record<string, string>>;
}) {
  return defineAgentTool({
    name: TEAM_SEND_MESSAGE_TOOL,
    title: "Send structured team message",
    description: "Send a tracked message to another configured member of this Paseo team with mandatory threadId and concise summary.",
    input: ToolInputSchema,
    async execute(input, context) {
      let root: string;
      try { root = await realpath(params.projectRoot); }
      catch (error) { return { isError: true, text: `Could not read the Project checkout: ${String(error)}` }; }
      return exclusive(`${root}:${params.teamId}:feed`, async () => {
        const { own, errors } = resolveProjectTeam(await projectTeams({ id: params.projectId, name: params.projectName, root }), params.teamId, params.teamFile);
        if (errors.length) {
          return { isError: true, text: `Team configuration has errors: ${errors.join("; ")}` };
        }
        if (!own) {
          return { isError: true, text: `Team ${params.teamId} is no longer configured in this Project.` };
        }
        let generated: ReturnType<typeof effectiveGenerated>;
        try {
          generated = effectiveGenerated(own.team, await activeGenerated(root, params.projectId, own.team, params.workspaceId));
        } catch {
          return { isError: true, text: "The generated Swarm members do not match their approvals." };
        }
        const team = generated.team;
        const senderApproval = generated.launch.get(params.senderMemberId);
        const promotionActor = generated.promoted.has(params.senderAgentId)
          ? (await params.paseo.agents.ref(params.senderAgentId).refresh().catch(() => null))?.agent
          : undefined;
        const promotion = promotionActor && !promotionActor.archivedAt &&
          promotedSession(generated, params.workspaceId, params.senderMemberId, promotionActor);
        if (params.generatedKey && params.generatedKey !== (promotion ? promotion.item.key : undefined) &&
            (params.generatedKey !== senderApproval?.key || senderApproval.sessions.get(params.senderAgentId) !== params.senderMemberId)) {
          return { isError: true, text: "The generated member approval is not committed or no longer active. An active approval is required." };
        }
        const role = senderApproval ? { grants: senderApproval.member.grants } : memberRole(team, params.senderMemberId);
        const parent = memberRole(team, team.orchestratorMemberId);
        const authorized = senderApproval?.parent
          ? await mayMessageSpawnedMember({ paseo: params.paseo, own, effective: generated, workspaceId: params.workspaceId },
            params.senderMemberId, params.senderAgentId, input.toMemberId)
          : allowsSwarmTool(role, "team.message", input.toMemberId) &&
            (!senderApproval || (senderApproval.orchestratorMemberId === team.orchestratorMemberId && allowsSwarmTool(parent, "team.message", input.toMemberId)));
        if (!authorized) {
          return { isError: true, text: "The current Role requires a team.message grant for this recipient." };
        }

        if (role?.grants) {
          const actor = context.agent;
          const [agentResult, workspace] = await Promise.all([
            params.paseo.agents.ref(params.senderAgentId).refresh(), params.paseo.workspaces.ref(params.workspaceId).refresh(),
          ]).catch(() => [null, null] as const);
          const active = agentResult?.agent;
          if (actor.id !== params.senderAgentId || actor.workspaceId !== params.workspaceId || !active || active.archivedAt ||
            active.workspaceId !== params.workspaceId || active.labels[TEAM_LABEL] !== params.teamId || active.labels[MEMBER_LABEL] !== params.senderMemberId ||
            (active.labels[GENERATED_LABEL] !== senderApproval?.key &&
              !promotedSession(generated, params.workspaceId, params.senderMemberId, active)) ||
            (senderApproval && senderApproval.sessions.get(active.id) !== params.senderMemberId) ||
            !workspace || workspace.archivingAt || workspace.projectId !== params.projectId || await realpath(workspace.projectRootPath).catch(() => null) !== root) {
            return { isError: true, text: "The team.message grant could not be verified for this session." };
          }
        }

        const validRecipients = team.members.filter(member => member.id !== params.senderMemberId).map(member => member.id);
        if (input.toMemberId === params.senderMemberId) {
          return { isError: true, text: `Cannot send a team message to yourself (${params.senderMemberId}). Valid teammates: ${validRecipients.join(", ") || "none"}.` };
        }
        if (!validRecipients.includes(input.toMemberId)) {
          return { isError: true, text: `Unknown teammate "${input.toMemberId}". Valid teammates: ${validRecipients.join(", ") || "none"}.` };
        }

        let ledger: Awaited<ReturnType<typeof readLedger>>;
        let rel: string;
        try {
          rel = teamFeedFile(params.teamId, await resolveTeamStorageRoot(root, params.teamId));
          ledger = await readLedger(root, rel);
        }
        catch (error) { return { isError: true, text: `Could not read the team feed. The message was not delivered. ${String(error)}` }; }
        const existing = ledger.messages;
        let replyToSeq: number | undefined;
        if (input.replyTo) {
          const parsedSeq = Number(input.replyTo.slice(1));
          const status = ledger.statuses.get(parsedSeq);
          if (status === undefined || status === "failed") {
            const recent = existing.slice(-5).map(entry => `#${entry.seq}${entry.threadId ? ` (${entry.threadId})` : ""}`).join(", ");
            const reason = status === "failed" ? `Referenced message ${input.replyTo} failed to deliver.` : `Referenced message ${input.replyTo} does not exist in this team feed.`;
            return {
              isError: true,
              text: `${reason}${recent ? ` Recent IDs: ${recent}.` : " No delivered messages are available to list."}`,
            };
          }
          replyToSeq = parsedSeq;
        }

        const entries = await allPages(cursor => params.paseo.agents.list({ filter: { includeBackground: true }, page: { limit: 100, cursor } }));
        const targetApproval = generated.launch.get(input.toMemberId);
        const targets = entries
          .map(entry => entry.agent)
          .filter(agent => !agent.archivedAt && agent.workspaceId === params.workspaceId && agent.labels[TEAM_LABEL] === params.teamId &&
            agent.labels[MEMBER_LABEL] === input.toMemberId &&
            ((agent.labels[GENERATED_LABEL] === targetApproval?.key && (!targetApproval || targetApproval.sessions.get(agent.id) === input.toMemberId)) ||
              !!promotedSession(generated, params.workspaceId, input.toMemberId, agent)));
        if (targets.length === 0) {
          return { isError: true, text: `Teammate "${input.toMemberId}" has no active session. Ask the user to Apply or reset that member.` };
        }
        if (targets.length > 1) {
          return { isError: true, text: `Teammate "${input.toMemberId}" has multiple active sessions; resolve them before messaging.` };
        }
        const targetAgent = targets[0]!;

        const seq = ledger.maxSeq + 1;
        if (!Number.isSafeInteger(seq)) return { isError: true, text: "The team feed has run out of message numbers. The message was not delivered." };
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

        const append = (entry: object, leadingNewline = false) => appendFile(join(root, rel), `${leadingNewline ? "\n" : ""}${JSON.stringify(entry)}\n`, { encoding: "utf8", mode: 0o600 });
        try {
          await params.ensureStorage(root, params.teamId);
          await projectFileInfo(root, rel);
          await append({ ...record, status: "pending" }, ledger.needsNewline);
        } catch (error) {
          return { isError: true, text: `Could not write to the team feed. The message was not delivered. ${String(error)}` };
        }

        try {
          await params.paseo.agents.ref(targetAgent.id).send(formatDeliveredEnvelope(record), {
            sourceAgentId: params.senderAgentId,
            activeTurnBehavior: "queue",
            messageId: deliveryId,
          });
        } catch (error) {
          const detail = String(error);
          try { await append({ seq, deliveryId, status: "failed", error: detail }); }
          catch (ledgerError) { console.warn(`Could not record failure for team ${params.teamId} message #${seq}: ${String(ledgerError)}`); }
          return { isError: true, text: `Message #${seq} was not delivered. ${detail}` };
        }
        let warning = "";
        try { await append({ seq, deliveryId, status: "delivered" }); }
        catch (error) {
          warning = " The team feed could not record the confirmation.";
          console.warn(`Could not confirm delivery for team ${params.teamId} message #${seq}: ${String(error)}`);
        }

        return {
          text: `Delivered #${seq} to ${input.toMemberId} in thread "${input.threadId}".${warning}`,
          structuredContent: {
            seq,
            messageId: `#${seq}`,
            threadId: input.threadId,
            ...(replyToSeq !== undefined ? { replyTo: `#${replyToSeq}` } : {}),
            toMemberId: input.toMemberId,
            toAgentId: targetAgent.id,
          },
        };
      });
    },
  });
}
