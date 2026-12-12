import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { realpath } from "node:fs/promises";
import { resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { applyResearch, compiled, readResearch } from "../server/research-team";
import { resolveTeamStorageRoot } from "../server/swarm-paths";
import { teamEnvironment } from "../server/team-environment";
import { createTeamSendMessageTool, teamMessengerPrompt } from "../server/team-messenger";
import { en, ja, ko, zh } from "../shared/messages";
import { canonical, CONFIG_LABEL, MEMBER_LABEL, TEAM_LABEL, memberPrompt, ResearchTeamSchema, runtimeFile } from "../shared/research-team";
import { LEGACY_RUNTIME_ROOT } from "../shared/swarm-paths";
import { LEGACY_TEAM_STORAGE_ROOT } from "../shared/team-storage";
import { createServerFixture } from "./fixtures/team-server";

describe("TASK-068 Agent swarm user-facing rename & stable identifiers", () => {
  it("keeps Japanese and Chinese swarm terms joined to adjacent CJK text", () => {
    const cjk = "[\\p{Script=Han}\\p{Script=Hiragana}\\p{Script=Katakana}]";
    for (const [locale, messages, term] of [["ja", ja, "スウォーム"], ["zh", zh, "蜂群"]] as const) {
      const spaced = new RegExp(`${cjk} +${term}|${term} +${cjk}`, "u");
      expect(JSON.stringify(messages).match(spaced)?.[0], locale).toBeUndefined();
    }
  });

  it("uses Agent swarm wording across all 4 locales for the 6 renamed UI strings", () => {
    expect(en.panelTitle).toBe("Agent swarm");
    expect(en.commandTitle).toBe("Agent swarms");
    expect(en.title).toBe("Agent swarm · {{project}}");
    expect(en.screen.title).toBe("Agent swarms");
    expect(en.research.title).toBe("Agent swarm");
    expect(en.research.memberColorHint).toContain("Agent swarm");

    expect(ko.panelTitle).toBe("에이전트 스웜");
    expect(ko.commandTitle).toBe("에이전트 스웜");
    expect(ko.title).toBe("에이전트 스웜 · {{project}}");
    expect(ko.screen.title).toBe("에이전트 스웜");
    expect(ko.research.title).toBe("에이전트 스웜");
    expect(ko.research.memberColorHint).toContain("에이전트 스웜");

    expect(ja.panelTitle).toBe("エージェントスウォーム");
    expect(ja.commandTitle).toBe("エージェントスウォーム");
    expect(ja.title).toBe("エージェントスウォーム · {{project}}");
    expect(ja.screen.title).toBe("エージェントスウォーム");
    expect(ja.research.title).toBe("エージェントスウォーム");
    expect(ja.research.memberColorHint).toContain("エージェントスウォーム");

    expect(zh.panelTitle).toBe("智能体蜂群");
    expect(zh.commandTitle).toBe("智能体蜂群");
    expect(zh.title).toBe("智能体蜂群 · {{project}}");
    expect(zh.screen.title).toBe("智能体蜂群");
    expect(zh.research.title).toBe("智能体蜂群");
    expect(zh.research.memberColorHint).toContain("智能体蜂群");

    const pkg = JSON.parse(readFileSync(resolve(__dirname, "../package.json"), "utf8")) as { description: string };
    expect(pkg.description).toContain("agent swarms");
    const contextDoc = readFileSync(resolve(__dirname, "../.forge/CONTEXT.md"), "utf8");
    expect(contextDoc.split("\n")[0]).toBe("# Paseo Agent Swarm");
  });

  it("keeps Command Center team keywords alongside new swarm keywords and preserves stable panel/label/legacy IDs", () => {
    const clientEntry = readFileSync(resolve(__dirname, "../index.client.tsx"), "utf8");
    for (const term of ["team", "팀", "チーム", "团队", "swarm", "스웜", "スウォーム", "蜂群", "集群"]) {
      expect(clientEntry).toContain(`"${term}"`);
    }
    expect(clientEntry).toContain('id: "team"');
    expect(clientEntry).toContain('openPanel("team"');
    expect(TEAM_LABEL).toBe("paseo-agent-team.team");
    expect(MEMBER_LABEL).toBe("paseo-agent-team.member");
    expect(CONFIG_LABEL).toBe("paseo-agent-team.config");
    expect(LEGACY_RUNTIME_ROOT).toBe(".agents/.runtime/paseo-agent-team");
    expect(LEGACY_TEAM_STORAGE_ROOT).toBe(".agents/paseo-agent-team");
  });

  it("uses Swarm wording across widened 4-locale UI labels and tool metadata/prompts", () => {
    expect([en.feedTitle, en.research.teamId, en.screen.newTeam, en.screen.openTeam, en.screen.deleteYes])
      .toEqual(["Swarm feed", "Swarm ID", "New swarm", "Open swarm", "Delete swarm"]);
    expect([ko.feedTitle, ko.research.teamId, ko.screen.newTeam, ko.screen.openTeam, ko.screen.deleteYes])
      .toEqual(["스웜 피드", "스웜 ID", "새 스웜", "스웜 열기", "스웜 삭제"]);
    expect([ja.feedTitle, ja.research.teamId, ja.screen.newTeam, ja.screen.openTeam, ja.screen.deleteYes])
      .toEqual(["スウォームフィード", "スウォーム ID", "新しいスウォーム", "スウォームを開く", "スウォームを削除"]);
    expect([zh.feedTitle, zh.research.teamId, zh.screen.newTeam, zh.screen.openTeam, zh.screen.deleteYes])
      .toEqual(["蜂群消息流", "蜂群 ID", "新建蜂群", "打开蜂群", "删除蜂群"]);

    const team = ResearchTeamSchema.parse({
      version: 2,
      id: "demo-swarm",
      workspace: "demo-wks",
      commonPromptFiles: [],
      orchestratorMemberId: "lead",
      roles: [{ id: "lead", name: "Lead", promptFiles: ["prompts/anchor.md"] }],
      members: [
        { id: "lead", roleId: "lead", launchSnapshot: { provider: "test", model: "m" } },
        { id: "worker", roleId: "lead", launchSnapshot: { provider: "test", model: "m" } },
      ],
    });
    const prompt = memberPrompt(team, team.members[0]!, ".agents/swarms/demo-wks.yaml", "", "");
    expect(prompt).toContain("## Paseo swarm coordination");
    expect(prompt).toContain("Swarm: demo-swarm.");
    expect(prompt).toContain("Swarm definition: .agents/swarms/demo-wks.yaml.");
    expect(prompt).toContain("## Swarm storage environment");

    const messengerAppendix = teamMessengerPrompt(team, "lead");
    expect(messengerAppendix).toContain("## Structured swarm messaging");
    expect(messengerAppendix).toContain("Prefer the `team_send_message` tool when contacting other swarm members (worker (lead)).");

    const tool = createTeamSendMessageTool({
      projectRoot: process.cwd(),
      projectId: "prj",
      projectName: "Demo",
      workspaceId: "wks",
      teamId: team.id,
      senderMemberId: "lead",
      senderAgentId: "agent-lead",
      paseo: {} as never,
      ensureStorage: async () => ({}),
    });
    expect(tool.name).toBe("team_send_message");
    expect(tool.title).toBe("Send structured swarm message");
    expect(tool.description).toContain("Send a tracked swarm message");
  });
});

describe("TASK-068 prompt fingerprint transition", () => {
  const cleanups: (() => Promise<void>)[] = [];
  afterEach(async () => { while (cleanups.length) await cleanups.pop()!(); });

  it("marks sessions with pre-rename prompt fingerprints pending and updates them in place on Apply", async () => {
    const f = await createServerFixture();
    cleanups.push(f.cleanup);
    f.addWorkspace({ id: "demo-wks", title: "demo" });
    const team = ResearchTeamSchema.parse({
      version: 2,
      id: "demo",
      workspace: "demo",
      commonPromptFiles: [],
      orchestratorMemberId: "lead",
      roles: [{ id: "lead", name: "Lead", promptFiles: ["prompts/anchor.md"] }],
      members: [{ id: "lead", roleId: "lead", launchSnapshot: { provider: "test", model: "m" } }],
    });

    await applyResearch({ workspaceId: "demo-wks", team, bindings: {} }, f.ctx);
    const live = f.agents.find(agent => agent.labels[MEMBER_LABEL] === "lead")!;
    const relFile = (await readResearch({ workspaceId: "demo-wks" }, f.ctx)).file!;
    const currentEntry = (await compiled(f.root, team, relFile)).get("lead")!;
    const canonicalRoot = await realpath(f.root);
    const env = teamEnvironment(canonicalRoot, team.id, await resolveTeamStorageRoot(canonicalRoot, team.id));
    const currentHash = createHash("sha256").update(canonical({ config: team.members[0]!.launchSnapshot, systemPrompt: currentEntry.systemPrompt, env })).digest("hex");
    expect(currentHash).toBe(currentEntry.fingerprint);
    expect(live.labels[CONFIG_LABEL]).toBe(currentEntry.fingerprint);

    // Restore only the pre-rename wording without changing .agents/swarms/ or runtime/state paths.
    const oldWordedPrompt = currentEntry.systemPrompt
      .replace("## Paseo swarm coordination", "## Paseo team coordination")
      .replace(`\nSwarm: ${team.id}.`, `\nTeam: ${team.id}.`)
      .replace("\nSwarm definition: ", "\nTeam definition: ")
      .replace("latest swarm definition", "latest team definition")
      .replace("swarm state files", "team state files")
      .replace("## Swarm storage environment", "## Team storage environment")
      .replace("for this swarm's persistent working records", "for this team's persistent working records")
      .replace("for this swarm's local prompt copies", "for this team's local prompt copies");
    const preRenameFingerprint = createHash("sha256").update(canonical({ config: team.members[0]!.launchSnapshot, systemPrompt: oldWordedPrompt, env })).digest("hex");
    expect(preRenameFingerprint).not.toBe(currentEntry.fingerprint);

    // Simulate an existing session created before TASK-068's prompt wording update.
    live.labels[CONFIG_LABEL] = preRenameFingerprint;
    const runtimePath = resolve(f.root, runtimeFile(team.id));
    const runtime = JSON.parse(readFileSync(runtimePath, "utf8")) as { members: { fingerprint: string }[] };
    runtime.members[0]!.fingerprint = preRenameFingerprint;
    writeFileSync(runtimePath, JSON.stringify(runtime));
    const createsBefore = f.creates.length;

    const beforeApply = await readResearch({ workspaceId: "demo-wks" }, f.ctx);
    expect(beforeApply.members[0]?.pending).toBe(true);

    await applyResearch({ workspaceId: "demo-wks", team, bindings: {} }, f.ctx);
    expect(f.creates).toHaveLength(createsBefore);
    expect(live.archivedAt).toBeNull();
    expect((await readResearch({ workspaceId: "demo-wks" }, f.ctx)).members[0]?.pending).toBe(false);
  });
});
