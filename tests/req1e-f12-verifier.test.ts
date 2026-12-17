import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Ajv } from "ajv";
import { describe, expect, it, onTestFinished, vi } from "vitest";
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
  const home = await realpath(await mkdtemp(join(tmpdir(), "paseo-f12-verifier-")));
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
  // Paseo's plugin host parses with the tool's Zod schema before execute.
  const send = async (patch: object) => await tool.execute(await tool.input.parseAsync({ ...baseMessage, ...patch }) as never,
    { agent: { id: lead.id, workspaceId: "wks" } } as never) as { isError?: boolean; text: string; structuredContent?: Record<string, unknown> };
  return { f, tool, send, kernelSend, feed: async () => (await readTeamFeed({ workspaceId: "wks" }, f.ctx)).messages };
}
const baseMessage = { toMemberId: "coder-a", threadId: "review", summary: "Look at this", body: "Please look." };
const blanks = [["empty", ""], ["spaces", "  "], ["a tab", "\t"], ["a line break", "\n"]] as const;
const wrongOptionals = [
  ["replyTo without #", { replyTo: "3" }], ["replyTo #0", { replyTo: "#0" }], ["replyTo leading zero", { replyTo: "#01" }],
  ["replyTo negative", { replyTo: "#-1" }], ["replyTo two numbers", { replyTo: "#1 #2" }], ["replyTo extra text", { replyTo: " #1 x " }],
  ["replyTo null", { replyTo: null }], ["replyTo number", { replyTo: 7 }], ["replyTo list", { replyTo: ["#1"] }],
  ["unknown tag", { tag: "urgent" }], ["capital tag", { tag: "TASK" }], ["two tags", { tag: "task report" }], ["comma tags", { tag: "task,report" }],
  ["multiline tag", { tag: "task\nreport" }], ["tag null", { tag: null }], ["tag number", { tag: 7 }], ["tag list", { tag: ["task"] }],
  ["title 81 characters", { threadTitle: "t".repeat(81) }], ["title null", { threadTitle: null }], ["title number", { threadTitle: 7 }], ["title list", { threadTitle: ["t"] }],
] as const;

describe("REQ-1e-F12 verifier", () => {
  it.each(blanks)("omits each optional field when it is %s on Paseo's path", async (_label, blank) => {
    const { send, f, feed } = await setup();
    for (const [index, patch] of [{ replyTo: blank }, { tag: blank }, { threadTitle: blank }].entries()) {
      const sent = await send({ summary: `Look ${index}`, ...patch });
      expect(sent.isError).toBeUndefined();
      expect(sent.structuredContent).not.toHaveProperty("replyTo");
    }
    expect(f.sends.map(({ text }) => text)).toEqual([
      "[#1 | thread: review] Summary: Look 0\n\nPlease look.",
      "[#2 | thread: review] Summary: Look 1\n\nPlease look.",
      "[#3 | thread: review] Summary: Look 2\n\nPlease look.",
    ]);
    for (const entry of await feed()) for (const key of ["replyTo", "tag", "threadTitle"]) expect(Object.hasOwn(entry, key)).toBe(false);
  });

  it.each(blanks)("omits each optional field when it is %s on the kernel's path", async (_label, blank) => {
    const { send, kernelSend } = await setup(true);
    for (const patch of [{ replyTo: blank }, { tag: blank }, { threadTitle: blank }]) {
      expect((await send(patch)).isError).toBeUndefined();
    }
    expect(kernelSend).toHaveBeenCalledTimes(3);
    for (const [sent] of kernelSend.mock.calls) {
      expect(sent).toMatchObject({ thread_id: "review", summary: "Look at this", body: "Please look." });
      for (const key of ["replyToSeq", "tag", "thread_title"]) expect(Object.hasOwn(sent as object, key)).toBe(false);
    }
  });

  it("trims spaces around valid values on Paseo's path and stores the trimmed values", async () => {
    const { send, feed } = await setup();
    const first = await send({ summary: "First", tag: "task" });
    expect(first.structuredContent).toMatchObject({ seq: 1, deliveryStatus: "accepted" });
    const second = await send({ summary: "Second", replyTo: " #1 ", tag: " report ", threadTitle: " Review title " });
    expect(second.isError).toBeUndefined();
    expect(second.structuredContent).toMatchObject({ seq: 2, replyTo: "#1", deliveryStatus: "accepted" });
    expect((await feed()).map(({ seq, replyToSeq, tag, threadTitle }) => ({ seq, replyToSeq, tag, threadTitle }))).toEqual([
      { seq: 1, replyToSeq: undefined, tag: "task", threadTitle: undefined },
      { seq: 2, replyToSeq: 1, tag: "report", threadTitle: "Review title" },
    ]);
  });

  it("passes trimmed spaces around valid values to the kernel", async () => {
    const { send, kernelSend } = await setup(true);
    expect((await send({ replyTo: " #12 ", tag: " report ", threadTitle: " Review title " })).isError).toBeUndefined();
    expect(kernelSend.mock.calls[0]![0]).toMatchObject({ replyToSeq: 12, tag: "report", thread_title: "Review title" });
  });

  it("refuses other wrong optional values in the visible schema, daemon check and tool schema", async () => {
    const { tool } = await setup();
    const visible = z.toJSONSchema(tool.input, { target: "draft-7", io: "input" });
    const client = new Ajv({ strict: true }).compile(visible), daemon = z.fromJSONSchema(visible as never);
    for (const [label, patch] of wrongOptionals) {
      const input = { ...baseMessage, ...patch };
      expect([client(input), daemon.safeParse(input).success, tool.input.safeParse(input).success], label).toEqual([false, false, false]);
    }
  });

  it("refuses wrong optional values on both paths without sending anything", async () => {
    const { send, kernelSend } = await setup(true);
    for (const [label, patch] of wrongOptionals) await expect(send(patch), label).rejects.toThrow();
    expect(kernelSend).not.toHaveBeenCalled();
  });

  it("keeps required fields refusing empty strings everywhere and whitespace-only strings in the tool", async () => {
    const { tool } = await setup();
    const visible = z.toJSONSchema(tool.input, { target: "draft-7", io: "input" });
    const client = new Ajv({ strict: true }).compile(visible), daemon = z.fromJSONSchema(visible as never);
    for (const key of ["toMemberId", "threadId", "summary", "body"]) {
      const empty = { ...baseMessage, [key]: "" };
      expect([client(empty), daemon.safeParse(empty).success, tool.input.safeParse(empty).success], key).toEqual([false, false, false]);
      expect(tool.input.safeParse({ ...baseMessage, [key]: "   " }).success, `${key} spaces`).toBe(false);
    }
  });

  it("shows blank and spaced valid optional values as accepted in the visible schema, with tag as a pattern and no enum", async () => {
    const { tool } = await setup();
    const visible = z.toJSONSchema(tool.input, { target: "draft-7", io: "input" }) as {
      required: string[]; properties: Record<string, { type?: string; pattern?: string; enum?: unknown; maxLength?: number; description?: string }>;
    };
    const client = new Ajv({ strict: true }).compile(visible), daemon = z.fromJSONSchema(visible as never);
    const accepted = (patch: object) => {
      const input = { ...baseMessage, ...patch };
      return [client(input), daemon.safeParse(input).success, tool.input.safeParse(input).success];
    };
    for (const [, blank] of blanks) {
      for (const key of ["replyTo", "tag", "threadTitle"]) {
        expect(accepted({ [key]: blank }), `${key} ${JSON.stringify(blank)}`).toEqual([true, true, true]);
        expect((tool.input.parse({ ...baseMessage, [key]: blank }) as Record<string, unknown>)[key], `${key} parsed`).toBeUndefined();
      }
    }
    for (const tag of FEED_TAGS) {
      expect(accepted({ tag: ` ${tag} `, replyTo: " #12 ", threadTitle: ` ${"t".repeat(78)} ` }), tag).toEqual([true, true, true]);
      expect((tool.input.parse({ ...baseMessage, tag: ` ${tag} ` }) as { tag?: string }).tag, tag).toBe(tag);
    }
    expect((tool.input.parse({ ...baseMessage, replyTo: "\t#12 " }) as { replyTo?: string }).replyTo).toBe("#12");
    expect((tool.input.parse({ ...baseMessage, threadTitle: "  Review title  " }) as { threadTitle?: string }).threadTitle).toBe("Review title");
    expect(visible.required).toEqual(["toMemberId", "threadId", "summary", "body"]);
    expect(visible.properties.replyTo).toMatchObject({ type: "string", pattern: expect.any(String) });
    expect(visible.properties.tag).toMatchObject({ type: "string", pattern: expect.any(String), description: expect.stringContaining("task, question, update, report, blocker, or decision") });
    expect(visible.properties.tag?.enum).toBeUndefined();
    expect(visible.properties.threadTitle).toMatchObject({ type: "string", maxLength: 80 });
    expect(visible.properties.tag?.pattern).toContain("task|question|update|report|blocker|decision");
  });
});
