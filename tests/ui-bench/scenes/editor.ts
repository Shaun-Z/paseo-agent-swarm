import { createTeamEditorDraft } from "../../../client/team-editor-draft";
import type { CreateStep } from "../../../client/team-create-flow";
import { isoAgo, noTeam, paseo, read, spawned, team, type Json } from "../data";
import type { Scene, Step } from "../scenes";

const idle = { "research.create-draft.read": { state: null }, "research.create-draft.write": { saved: true }, "research.create-draft.clear": {}, "research.create-draft.list": { drafts: [], staleDrafts: [], warnings: [] },
  "research.backup.quota": { available: true, providers: ["claude", "codex"] }, "research.live-sync": { synced: true }, "research.draft.status": { status: "idle" }, "research.draft.context": { briefRequired: false },
  "research.proposals": { proposals: [] }, "research.member-migration.targets": { targets: [], pending: [] }, "research.steward.read": { steward: null, change: null } };
const create = (step: CreateStep, filled: boolean, steps: Step[] = []): Scene => ({ surface: "panel:team", steps, data: () => {
  const empty = createTeamEditorDraft({ version: 2, id: "research-team", workspace: "Checkout release", goal: "", commonPromptFiles: [], roles: [], members: [], orchestratorMemberId: "" }, {}, false);
  const draft = filled ? createTeamEditorDraft(team(4), {}, false) : empty;
  return { paseo: paseo(), rpc: { ...idle, "research.read": noTeam(), "research.create-draft.read": { state: { draft, step, pendingDrafter: null } } } };
} });
const edit = (steps: Step[] = [], rpc: Json = {}, options: Parameters<typeof read>[1] = {}): Scene => ({ surface: "panel:team", steps, data: () => ({ paseo: paseo(),
  rpc: { ...idle, "research.read": read(6, options), ...rpc } as never }) });
const tab = { general: "research.ui.general", roles: "research.roles", members: "research.members", steward: "steward.tab" };

const definition = `version: 2
id: checkout-release
workspace: Checkout release
orchestratorMemberId: lead
commonPromptFiles:
  - prompts/common.md
members:
  - id: reviewer
    roleId: reviewer
    launchSnapshot:
      provider: codex
      model: gpt-6.2-sol
`;
const change = { revision: 2, editedBy: "steward", updatedAt: isoAgo(6), summary: "Add a Performance reviewer and give the Security Reviewer a backup launch.",
  rationale: "You asked for a check of the loading time before every release, and the reviewer stopped twice this week because its quota was used up.",
  file: ".agents/swarms/checkout-release.yaml", currentDefinitionText: definition, definitionText: `${definition}  - id: perf\n    roleId: reviewer\n    launchSnapshot:\n      provider: claude\n      model: claude-sonnet-5-5\n`,
  files: [{ path: "prompts/performance.md", text: "# Role: Performance reviewer\n\nMeasure the loading time of the payment step before every release.\n", current: null }],
  outline: [{ kind: "added", subject: "member", id: "perf", detail: "claude / claude-sonnet-5-5" }, { kind: "changed", subject: "backup", id: "reviewer", allowsMore: true,
    backup: { launch: { provider: "opencode", model: "deepseek/deepseek-flash", modeId: "build" }, when: { failure: { usageLimitOver: "2h" } } } }, { kind: "added", subject: "file", id: "prompts/performance.md" }],
  issues: [], stale: false };

export const editorScenes: Record<string, Scene> = {
  "panel-no-definition": { surface: "panel:team", data: () => ({ paseo: paseo(), rpc: { ...idle, "research.read": noTeam() } }) },
  "panel-broken-file": { surface: "panel:team", data: () => ({ paseo: paseo(), rpc: { ...idle, "research.read": { ...noTeam(), file: ".agents/swarms/checkout-release.yaml", errors: [".agents/swarms/checkout-release.yaml: members.2.roleId: unknown role"] } } }) },
  "create-1-basics": create("team", false),
  "create-1-agent": create("team", false, [{ click: "drafter.withAgent" }]),
  "create-2-roles": create("roles", false),
  "create-2-roles-open": create("roles", true, [{ label: "Security Reviewer" }]),
  "create-3-members": create("members", false),
  "create-3-members-open": create("members", true, [{ label: "Security Reviewer" }]),
  "create-4-review": create("review", true),
  "create-4-review-missing": create("review", false),
  "editor-general": edit([{ click: tab.general }]),
  "editor-roles": edit([{ click: tab.roles }]),
  "editor-role-open": edit([{ click: tab.roles }, { label: "Security Reviewer" }]),
  "editor-members": edit([{ click: tab.members }]),
  "editor-member-backup": edit([{ click: tab.members }, { label: "Security Reviewer" }]),
  "editor-member-spawned": edit([{ click: tab.members }], {}, { spawned: spawned.length }),
  "editor-tip": edit([{ click: tab.general }, { click: "info.more", values: { label: "@research.goal" }, hover: true }]),
  "steward-none": edit([{ click: tab.steward }]),
  "steward-change": edit([{ click: tab.steward }, { click: "steward.showDiff" }], { "research.steward.read": { steward: { agentId: "agent-steward", status: "idle", title: "Steward" }, change } }),
};
