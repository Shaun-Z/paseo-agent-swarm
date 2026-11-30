import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import { defineAgentTool } from "@getpaseo/plugin/server";
import type { RpcInput, RpcOutput } from "@getpaseo/plugin";
import { randomUUID } from "node:crypto";
import { appendFile, readFile, realpath } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import type { researchFeedRpc } from "../shared/research-rpc";
import { MEMBER_LABEL, TEAM_LABEL, type ResearchTeam } from "../shared/research-team";
import { FeedTagSchema, StructuredFeedMessageSchema, type StructuredFeedMessage } from "../shared/team-feed";
import { teamFeedFile } from "../shared/team-storage";
import { allPages } from "./pagination";
import { projectFileInfo } from "./project-files";
import { exclusive, researchContext } from "./research-team";
import { projectTeams } from "./team-directory";

type Api = PluginHandlerContext["paseo"];

const ToolInputSchema = z.object({
  toMemberId: z.string().trim().min(1).describe("Target teammate member ID (not agentId or roleId)."),
  threadId: z.string().trim().regex(/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/, "Use a short alphanumeric/hyphen/underscore thread slug.").describe("Short thread slug; reuse the incoming thread ID when replying, or pick a short kebab-case slug for a new topic."),
  threadTitle: z.string().trim().min(1).max(80).optional().describe("Optional short human-readable title when starting a new thread."),
  replyTo: z.string().trim().regex(/^#[1-9]\d*$/, "Use #N format such as #3.").optional().describe("Optional #N message ID this message replies to or cites."),
  summary: z.string().trim().min(1).max(160).describe("Required concise 1-sentence summary shown in the team chat feed."),
  body: z.string().trim().min(1).max(65_536).describe("Full message content delivered to the recipient."),
  tag: FeedTagSchema.optional().describe("Optional semantic tag: task, question, update, report, blocker, or decision."),
});

export async function readFeedLedger(projectRoot: string, teamId: string): Promise<StructuredFeedMessage[]> {
  const root = await realpath(projectRoot);
  const rel = teamFeedFile(teamId);
  const info = await projectFileInfo(root, rel);
  if (!info) return [];
  const raw = await readFile(join(root, rel), "utf8");
  const messages: StructuredFeedMessage[] = [];
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const parsed = StructuredFeedMessageSchema.safeParse(JSON.parse(trimmed));
      if (parsed.success) messages.push(parsed.data);
    } catch {
      // Skip malformed partial lines so the feed remains readable.
    }
  }
  return messages;
}

export async function readTeamFeed(
  target: RpcInput<typeof researchFeedRpc>,
  { paseo }: PluginHandlerContext,
): Promise<RpcOutput<typeof researchFeedRpc>> {
  const { project, own } = await researchContext(target, paseo);
  if (!own) return { teamId: null, messages: [] };
  return {
    teamId: own.team.id,
    messages: await readFeedLedger(project.root, own.team.id),
  };
}

export function teamMessengerPrompt(team: ResearchTeam, memberId: string): string {
  const teammates = team.members
    .filter(member => member.id !== memberId)
    .map(member => `${member.id} (${member.roleId})`)
    .join(", ");
  return [
    "## Structured team messaging",
    `Prefer the \`team_send_message\` tool when contacting teammates${teammates ? ` (${teammates})` : ""}.`,
    "Include `toMemberId`, `threadId` (reuse the incoming `[#N | thread: <slug>]` when replying, or pick a short kebab-case slug for a new topic), `replyTo` (`#N` when citing an earlier message), a concise 1-sentence `summary`, and `body`.",
    "Fall back to `send_agent_prompt` with `notifyOnFinish: false` only if `team_send_message` is unavailable in your harness.",
  ].join("\n");
}

function formatDeliveredEnvelope(record: StructuredFeedMessage): string {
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
  senderMemberId: string;
  senderAgentId: string;
  paseo: Api;
  ensureStorage: (projectRoot: string, teamId: string) => Promise<Record<string, string>>;
}) {
  return defineAgentTool({
    name: "team_send_message",
    title: "Send structured team message",
    description: "Send a tracked message to another configured member of this Paseo team with mandatory threadId and concise summary.",
    input: ToolInputSchema,
    async execute(input) {
      const root = await realpath(params.projectRoot);
      return exclusive(`${root}:${params.teamId}:feed`, async () => {
        const listing = await projectTeams({ id: params.projectId, name: params.projectName, root });
        if (listing.errors.length) {
          return { isError: true, text: `Team configuration has errors: ${listing.errors.join("; ")}` };
        }
        const own = listing.teams.find(entry => entry.team.id === params.teamId);
        if (!own) {
          return { isError: true, text: `Team ${params.teamId} is no longer configured in this Project.` };
        }

        const validRecipients = own.team.members.filter(member => member.id !== params.senderMemberId).map(member => member.id);
        if (input.toMemberId === params.senderMemberId) {
          return { isError: true, text: `Cannot send a team message to yourself (${params.senderMemberId}). Valid teammates: ${validRecipients.join(", ") || "none"}.` };
        }
        if (!validRecipients.includes(input.toMemberId)) {
          return { isError: true, text: `Unknown teammate "${input.toMemberId}". Valid teammates: ${validRecipients.join(", ") || "none"}.` };
        }

        const existing = await readFeedLedger(root, params.teamId);
        let replyToSeq: number | undefined;
        if (input.replyTo) {
          const parsedSeq = Number(input.replyTo.slice(1));
          if (!existing.some(entry => entry.seq === parsedSeq)) {
            const recent = existing.slice(-5).map(entry => `#${entry.seq} (${entry.threadId})`).join(", ");
            return {
              isError: true,
              text: `Referenced message ${input.replyTo} does not exist in this team feed.${recent ? ` Recent IDs: ${recent}.` : " No structured messages exist yet; omit replyTo."}`,
            };
          }
          replyToSeq = parsedSeq;
        }

        const entries = await allPages(cursor => params.paseo.agents.list({ filter: { includeBackground: true }, page: { limit: 100, cursor } }));
        const targets = entries
          .map(entry => entry.agent)
          .filter(agent => !agent.archivedAt && agent.workspaceId === params.workspaceId && agent.labels[TEAM_LABEL] === params.teamId && agent.labels[MEMBER_LABEL] === input.toMemberId);
        if (targets.length === 0) {
          return { isError: true, text: `Teammate "${input.toMemberId}" has no active session. Ask the user to Apply or reset that member.` };
        }
        if (targets.length > 1) {
          return { isError: true, text: `Teammate "${input.toMemberId}" has multiple active sessions; resolve them before messaging.` };
        }
        const targetAgent = targets[0]!;

        const seq = existing.reduce((max, entry) => Math.max(max, entry.seq), 0) + 1;
        const deliveryId = `teammsg:${params.teamId}:${seq}:${randomUUID().slice(0, 8)}`;
        const record: StructuredFeedMessage = {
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

        await params.paseo.agents.ref(targetAgent.id).send(formatDeliveredEnvelope(record), {
          sourceAgentId: params.senderAgentId,
          activeTurnBehavior: "queue",
          messageId: deliveryId,
        });

        await params.ensureStorage(root, params.teamId);
        const rel = teamFeedFile(params.teamId);
        await projectFileInfo(root, rel);
        await appendFile(join(root, rel), `${JSON.stringify(record)}\n`, { encoding: "utf8", mode: 0o600 });

        return {
          text: `Delivered #${seq} to ${input.toMemberId} in thread "${input.threadId}".`,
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
