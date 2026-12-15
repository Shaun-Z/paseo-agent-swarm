import { createTeamEditorDraft, type TeamEditorDraft } from "../../../client/team-editor-draft";
import type { CreateStep } from "../../../client/team-create-flow";
import { isoAgo, noTeam, paseo, providers, read, spawned, team, type Json } from "../data";
import type { Scene, Step } from "../scenes";

const idle = { "research.create-draft.read": { state: null }, "research.create-draft.write": { saved: true }, "research.create-draft.clear": {}, "research.create-draft.list": { drafts: [], staleDrafts: [], warnings: [] },
  "research.backup.quota": { available: true, providers: ["claude", "codex"] }, "research.live-sync": { synced: true }, "research.draft.status": { status: "idle" }, "research.draft.context": { briefRequired: false },
  "research.proposals": { proposals: [] }, "research.member-migration.targets": { targets: [], pending: [] }, "research.steward.read": { steward: null, change: null } };
/** Three things are missing: a Role without a name, a member without a model, and the Orchestrator. */
const withIssues = (): TeamEditorDraft => { const draft = createTeamEditorDraft(team(4), {}, false);
  return { ...draft, orchestratorRowKey: null, orchestratorMemberId: "", roles: draft.roles.map((role, index) => index === 1 ? { ...role, name: "" } : role), members: draft.members.map((member, index) => index === 2 ? { ...member, launchSnapshot: { ...member.launchSnapshot, model: "" } } : member) }; };
const create = (step: CreateStep, filled: boolean | (() => TeamEditorDraft), steps: Step[] = [], host: () => unknown = paseo, more: { pendingDrafter?: string; rpc?: Json } = {}): Scene => ({ surface: "panel:team", steps, data: () => {
  const empty = createTeamEditorDraft({ version: 2, id: "research-team", workspace: "Checkout release", goal: "", commonPromptFiles: [], roles: [], members: [], orchestratorMemberId: "" }, {}, false);
  const draft = typeof filled === "function" ? filled() : filled ? createTeamEditorDraft(team(4), {}, false) : empty;
  return { paseo: host(), rpc: { ...idle, "research.read": noTeam(), "research.create-draft.read": { state: { draft, step, pendingDrafter: more.pendingDrafter ?? null } }, ...more.rpc } as never };
} });
const edit = (steps: Step[] = [], rpc: Json = {}, options: Parameters<typeof read>[1] = {}): Scene => ({ surface: "panel:team", steps, data: () => ({ paseo: paseo(),
  rpc: { ...idle, "research.read": read(6, options), ...rpc } as never }) });
/** A provider with forty models, as a router has them, or a catalog that cannot be read. */
const manyModels = () => { const base = paseo(), many = Array.from({ length: 40 }, (_, index) => ({ id: `vendor-${index % 8 + 1}/model-${index + 1}`, label: `Model ${index + 1}${index % 5 ? "" : " with a rather long name"}`, isSelectable: true }));
  return { ...base, providers: { ...base.providers, snapshot: async () => ({ entries: providers.map(entry => entry.provider === "codex" ? { ...entry, models: [...many.slice(0, 30), ...entry.models, ...many.slice(30)] } : entry) }) } }; };
const noCatalog = () => { const base = paseo(); return { ...base, providers: { ...base.providers, snapshot: async () => { throw new Error("The host did not answer."); } } }; };
const openReviewer: Step = { label: "Security Reviewer", starts: true }, modelRow: Step = { click: "role.model", starts: true }, typeModel: Step = { click: "kit.searchOrType", type: "my-team/fine-tuned-7b" };
const openMenu: Step = { click: "editor.actions" }, changeGoal: Step = { click: "research.goal", type: "Ship the new checkout this week." };
const drafting = { pendingDrafter: "agent-steward", rpc: { "research.draft.status": { status: "running", running: true, pending: true, agentId: "agent-steward" } } };
const tabNames = { general: "research.ui.general", roles: "research.roles", members: "research.members", steward: "steward.tab" };
/** To a part of the editor. On a phone the parts are a menu. */
const go = (part: keyof typeof tabNames): Step[] => [{ click: "editor.part", starts: true, phone: true }, { click: tabNames[part], starts: true }];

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
  "create-1-drafting": create("team", false, [], paseo, drafting),
  "create-1-menu": create("team", true, [openMenu]),
  "create-1-cancel": create("team", false, [openMenu, { click: "editor.cancelCreation", starts: true }], paseo, drafting),
  "create-2-roles": create("roles", false),
  "create-2-roles-open": create("roles", true, [{ label: "Security Reviewer" }]),
  "create-3-members": create("members", false),
  "create-3-members-open": create("members", true, [openReviewer]),
  "create-3-members-window": create("members", true, [openReviewer]),
  "create-3-model-menu": create("members", true, [openReviewer, modelRow], manyModels),
  "create-3-model-search": create("members", true, [openReviewer, modelRow, { click: "kit.searchOrType", type: "model-1" }], manyModels),
  "create-3-model-typed": create("members", true, [openReviewer, modelRow, typeModel], manyModels),
  "create-3-model-unknown": create("members", true, [openReviewer, modelRow, typeModel, { key: "Enter", menu: false }], manyModels),
  "create-3-catalog-error": create("members", true, [openReviewer, modelRow], noCatalog),
  "create-3-orchestrator": create("members", true, [{ click: "orchestrator", starts: true }]),
  "create-4-review": create("review", true),
  "create-4-review-missing": create("review", false),
  "create-3-members-issues": create("review", withIssues, [{ click: "createFlow.back" }]),
  "create-4-review-issues": create("review", withIssues),
  "editor-general": edit([...go("general")]),
  "editor-roles": edit([...go("roles")]),
  "editor-role-open": edit([...go("roles"), { label: "Security Reviewer" }]),
  "editor-members": edit([...go("members")]),
  "editor-parts": edit([{ click: "editor.part", starts: true, phone: true }], { "research.steward.read": { steward: { agentId: "agent-steward", status: "idle", title: "Steward" }, change } }),
  "editor-member-backup": edit([...go("members"), openReviewer]),
  "editor-member-spawned": edit([...go("members")], {}, { spawned: spawned.length }),
  "editor-tip": edit([...go("general"), { click: "info.more", values: { label: "@research.ui.teamDefinition" }, hover: true }]),
  "editor-menu": edit([openMenu]),
  "editor-unsaved": edit([changeGoal]),
  "editor-discard": edit([changeGoal, openMenu, { click: "editor.discard", starts: true }]),
  "editor-issues": edit([...go("roles"), { label: "Security Reviewer" }, { click: "research.roleId", type: "security reviewer" }]),
  "editor-remove-member": edit([...go("members"), openReviewer, { click: "editor.more", values: { name: "Security Reviewer" } }, { click: "editor.remove", starts: true }]),
  "editor-apply-failed": edit([{ click: "review.apply" }], { "research.apply": () => { throw new Error("The session of Security Reviewer is running a turn. Apply again after it ends."); } }),
  "steward-none": edit([...go("steward")]),
  "steward-change": edit([...go("steward"), { click: "steward.showDiff" }], { "research.steward.read": { steward: { agentId: "agent-steward", status: "idle", title: "Steward" }, change } }),
};
