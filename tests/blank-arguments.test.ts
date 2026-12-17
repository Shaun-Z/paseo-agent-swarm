import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Ajv } from "ajv";
import { expect, it, onTestFinished, vi } from "vitest";
import { z } from "zod";
import type { SwitchedSwarms } from "../server/primary/switched";
import { applyResearch } from "../server/research-team";
import { ensureTeamStorage } from "../server/team-environment";
import { createTeamSendMessageTool, readTeamFeed } from "../server/team-messenger";
import { MEMBER_LABEL } from "../shared/research-team";
import { FEED_TAGS } from "../shared/message-digest";
import { teamFixture } from "./fixtures/research";
import { createServerFixture } from "./fixtures/team-server";

const fence = vi.hoisted(() => ({ on: false }));
vi.mock("../server/shadow/native-guard", async original => ({ ...await original<object>(), nativeFence: async () => fence.on ? new Error("Fixture fence.") : undefined }));

async function setup(kernelServes = false) {
  const home = await realpath(await mkdtemp(join(tmpdir(), "paseo-blank-arguments-")));
  vi.stubEnv("PASEO_HOME", home);
  const f = await createServerFixture();
  onTestFinished(async () => { fence.on = false; vi.unstubAllEnvs(); await f.cleanup(); await rm(home, { recursive: true, force: true }); });
  const team = teamFixture();
  await applyResearch({ workspaceId: "wks", team, bindings: {} }, f.ctx);
  fence.on = kernelServes;
  const kernelSend = vi.fn(async (_message: object) => ({ seq: 8, toAgentId: "agent-coder" }));
  const kernel = { switched: async () => kernelServes ? { send: kernelSend } : undefined } as unknown as SwitchedSwarms;
  const lead = f.agents.find(agent => agent.labels[MEMBER_LABEL] === "lead")!;
  const scope = { root: await realpath(f.root), projectId: f.projects[0]!.id, workspaceId: "wks", teamId: team.id };
  const tool = createTeamSendMessageTool({ projectRoot: scope.root, projectId: scope.projectId, projectName: f.projects[0]!.name, workspaceId: "wks", teamId: team.id,
    senderMemberId: "lead", senderAgentId: lead.id, paseo: f.ctx.paseo, kernel, ensureStorage: ensureTeamStorage });
  /** As Paseo calls it: the parsed arguments reach the tool. */
  const send = async (patch: object) => await tool.execute(tool.input.parse({ ...message, ...patch }) as never,
    { agent: { id: lead.id, workspaceId: "wks" } } as never) as { isError?: boolean; text: string; structuredContent?: object };
  return { f, tool, send, kernelSend, feed: async () => (await readTeamFeed({ workspaceId: "wks" }, f.ctx)).messages };
}
const message = { toMemberId: "coder-a", threadId: "review", summary: "Look at this", body: "Please look." };
const blanks = [["empty", ""], ["spaces", "  "], ["a line break", "\n"]] as const;
const wrong = [
  ["replyTo without #", { replyTo: "3" }], ["replyTo #0", { replyTo: "#0" }], ["replyTo with two numbers", { replyTo: "#1 #2" }], ["replyTo null", { replyTo: null }],
  ["an unknown tag", { tag: "urgent" }], ["two tags", { tag: "task report" }], ["a tag in capitals", { tag: "TASK" }], ["a long title", { threadTitle: "t".repeat(81) }],
] as const;

it.each(blanks)("leaves optional arguments out that are %s, on Paseo's path", async (_label, blank) => {
  const { send, f, feed } = await setup();
  const sent = await send({ replyTo: blank, tag: blank, threadTitle: blank });
  expect(sent.isError).toBeUndefined();
  expect(sent.structuredContent).not.toHaveProperty("replyTo");
  expect(f.sends.map(({ text }) => text).filter(text => text.includes("thread: review"))).toEqual([expect.stringMatching(/^\[#1 \| thread: review\] Summary: Look at this/)]);
  const [entry] = await feed();
  expect(entry).toMatchObject({ summary: "Look at this" });
  for (const key of ["replyTo", "tag", "threadTitle"]) expect(entry).not.toHaveProperty(key);
});

it.each(blanks)("leaves optional arguments out that are %s, on the kernel's path", async (_label, blank) => {
  const { send, kernelSend } = await setup(true);
  expect((await send({ replyTo: blank, tag: blank, threadTitle: blank })).isError).toBeUndefined();
  const [sent] = kernelSend.mock.calls[0]!;
  expect(sent).toMatchObject({ thread_id: "review", summary: "Look at this", body: "Please look." });
  for (const key of ["replyToSeq", "tag", "thread_title"]) expect(sent).not.toHaveProperty(key);
});

it("still passes real values on to the kernel", async () => {
  const { send, kernelSend } = await setup(true);
  await send({ replyTo: " #12 ", tag: "report", threadTitle: " Review " });
  expect(kernelSend.mock.calls[0]![0]).toMatchObject({ replyToSeq: 12, tag: "report", thread_title: "Review" });
});

it("shows the model a schema that agrees with the tool", async () => {
  const { tool } = await setup();
  // Paseo writes it for the agent's client and reads it back for its own check.
  const visible = z.toJSONSchema(tool.input, { target: "draft-7", io: "input" });
  const client = new Ajv({ strict: true }).compile(visible), daemon = z.fromJSONSchema(visible as never);
  const accepted = (patch: object) => {
    const input = { ...message, ...patch };
    return [client(input), daemon.safeParse(input).success, tool.input.safeParse(input).success];
  };
  for (const [, blank] of blanks) for (const key of ["replyTo", "tag", "threadTitle"]) expect(accepted({ [key]: blank }), key).toEqual([true, true, true]);
  for (const tag of FEED_TAGS) expect(accepted({ tag, replyTo: "#12", threadTitle: "t".repeat(80) })).toEqual([true, true, true]);
  for (const [label, patch] of wrong) expect(accepted(patch), label).toEqual([false, false, false]);
  for (const key of ["toMemberId", "threadId", "summary", "body"]) expect(accepted({ [key]: "" }), key).toEqual([false, false, false]);
  expect(visible).toMatchObject({ required: ["toMemberId", "threadId", "summary", "body"], properties: {
    replyTo: { type: "string", pattern: expect.any(String), description: expect.stringContaining("#N") },
    tag: { type: "string", pattern: expect.any(String), description: expect.stringContaining("task, question, update, report, blocker, or decision") },
    threadTitle: { type: "string", maxLength: 80, description: expect.any(String) },
  } });
});
