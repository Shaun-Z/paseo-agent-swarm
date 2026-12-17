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
/** A Role whose prompt text the drafter wrote. */
const withPromptText = (): TeamEditorDraft => { const draft = createTeamEditorDraft(team(4), {}, false);
  return { ...draft, roles: draft.roles.map(role => role.name === "Security Reviewer" ? { ...role, promptText: "# Security Reviewer\n\nRead every change of the checkout before it is merged.\nReport a finding with the file, the line and an example.", promptPath: "prompts/reviewer.md" } : role) }; };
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

const withSteward = (waiting: object | null, steps: Step[] = []): Scene => edit([...go("steward"), ...steps], { "research.steward.read": { steward: { agentId: "agent-steward", status: waiting ? "idle" : "running", title: "Steward" }, change: waiting } });
const cited = (value: number, ...sourceIndexes: number[]) => ({ value, basis: "cited", sourceIndexes }), guessed = (value: number) => ({ value, basis: "inferred" });
const model = (more: Json = {}): Json => ({ modelId: "claude-sonnet-5-5", vendor: "Anthropic", displayName: "Claude Sonnet 5.5", strengths: ["coding", "tool-use"], weaknesses: ["low-latency"], verifiedAt: "2026-11-02",
  thinkingNotes: "High effort helps with changes over many files.", notes: "Good for most work of a member.", costTier: cited(3, 0), speedTier: guessed(3), contextWindowTokens: cited(200000, 0),
  sources: [{ title: "Model overview", url: "https://example.com/models", publishedAt: "2026-10-28" }], routes: [{ provider: "claude", model: "claude-sonnet-5-5" }], ...more });
const newer = model({ verifiedAt: "2026-12-14", speedTier: cited(4, 1), maxOutputTokens: guessed(64000), strengths: ["coding", "tool-use", "code-review"], weaknesses: [], notes: undefined,
  sources: [...model().sources as object[], { title: "Independent speed test with long prompts", url: "https://example.com/speed" }],
  routes: [{ provider: "claude", model: "claude-sonnet-5-5" }, { provider: "opencode", model: "anthropic/claude-sonnet-5-5", costTier: cited(4, 0), contextWindowTokens: guessed(128000) }] });
const conflicts = [{ modelId: "gpt-6.2-sol", rows: [model({ modelId: "gpt-6.2-sol", vendor: "OpenAI", displayName: undefined, notes: undefined, thinkingNotes: undefined }), model({ modelId: "gpt-6.2-sol", vendor: "OpenAI", costTier: guessed(4), contextWindowTokens: guessed(200000), sources: [] })] }];
const proposal = (more: Json = {}): Json => ({ kind: "model-guide", schemaVersion: 3, id: "11111111-1111-4111-8111-111111111111", createdAt: isoAgo(30), fromMemberId: "lead", fromAgentId: "agent-lead", status: "pending", issues: [], baseline: "a".repeat(64), proposal: { upserts: [], removals: [] }, changes: [{ kind: "added", after: newer }], settingsChange: { before: { staleAfterDays: 90, ignoredRoutes: [] }, after: { staleAfterDays: 30, ignoredRoutes: [{ provider: "pi", model: "qwen3-coder", reason: "Replaced by qwen4-coder" }] } }, ...more });
const guide = (proposals: object[], more: Json = {}): Scene => edit([{ click: "editor.part", starts: true, phone: true }, { click: "proposals.title", starts: true }], { "research.proposals": { proposals, ...more } });

/** The Security Reviewer with every permission of its own, and one recipient that is no member any more. */
const custom = (unknown = false) => ({ team: { roles: team(6).roles.map(role => role.id !== "reviewer" ? role : { ...role, grants: [
  { capability: "team.message", scope: ["lead", "backend", ...(unknown ? ["former-tester"] : [])] }, { capability: "swarm.spawn" }, { capability: "paseo.read" },
  { capability: "files.read", scope: ["server/**", "docs/security/**"] }, { capability: "shell" }, { capability: "web.fetch", scope: ["owasp.org"] }] }) } });
const reviewer = [...go("roles"), { label: "Security Reviewer", starts: true }];
const spawnPolicy = { team: { spawnPolicy: { autoApprove: true, maxGeneratedMembers: 4, maxDepth: 2, allowedProviders: ["claude", "opencode"], rate: { windowMinutes: 60, maxSpawns: 10 } }, concurrency: { perProvider: { claude: 2 }, expiryMinutes: 120 } }, spawned: spawned.length };
const entry = (name: string, kind = "file", folder = "") => ({ name, path: `${folder}${name}`, kind });
const promptFolder = ({ directory }: Json) => ({ directory: String(directory ?? ""), parent: directory ? "" : null, truncated: !directory,
  entries: [entry(".agents", "directory"), entry("prompts", "directory"), entry("server", "directory"), entry("common.md"), entry("security-review.md"), entry("a-rather-long-file-name-that-explains-the-whole-procedure-for-a-release.md")] });
const longFolder = "/home/dev/projects/storefront/documentation/teams/checkout/definitions/archive/2026/fourth-quarter";
const hostFolder = () => ({ directory: longFolder, parent: longFolder.slice(0, longFolder.lastIndexOf("/")), projectRoot: "/home/dev/projects/storefront", home: "/home/dev", truncated: true,
  entries: [...Array.from({ length: 12 }, (_, index) => entry(`release-${index + 1}`, "directory", `${longFolder}/`)), entry("checkout.yaml", "file", `${longFolder}/`), entry("checkout-with-security-review-and-translations.yaml", "file", `${longFolder}/`)] });
const browse = { "research.prompt-files": promptFolder, "research.browse-host": hostFolder };
const uuid = "4f2a91c0-1d2e-4f3a-8b4c-5d6e7f809102", hash = "a".repeat(64);
const promotion = { promotionId: uuid, previewHash: hash, items: spawned.slice(0, 2).map((member, index) => ({ memberId: member.id, keepsSession: index === 0, promptPath: `.agents/paseo-agent-swarm/checkout-release/prompts/${member.id}.md`,
  role: { id: member.roleId, name: member.name, promptFiles: [], grants: [{ capability: "files.read", scope: ["server/**"] }, { capability: "shell" }] }, member: index ? { ...member, id: "log-reader" } : member })) };
const migration = (conflicts: string[] = []) => ({ migrationId: uuid, previewHash: conflicts.length ? null : hash, target: { teamId: "payments", workspace: "Payments", file: ".agents/swarms/payments.yaml", workspaceId: "wks_payments" }, orchestratorMemberId: "lead", preselectedOrchestrator: false,
  items: [{ sourceMemberId: "docs", member: team(6).members[4]! }], roles: [{ sourceRoleId: "docs", role: { id: "docs", name: "Documentation Writer", promptFiles: ["prompts/docs.md"], grants: [{ capability: "team.message", scope: ["lead"] }] }, promptPaths: [".agents/paseo-agent-swarm/payments/prompts/docs.md"], missingRecipients: ["reviewer"], allowedRecipients: ["lead"] }],
  sourceMembersRemoved: ["docs"], sourceRolesRemoved: ["docs"], sourceScopeChanges: [{ roleId: "reviewer", recipientsRemoved: ["docs"] }], archives: [{ memberId: "docs", agentId: "agent-docs" }], conflicts });
const targets = { targets: [migration().target, { teamId: "storefront-redesign", workspace: "Storefront redesign for the spring campaign", file: ".agents/swarms/storefront-redesign.yaml", workspaceId: null }], pending: [] };
const interrupted = { "research.member-migration.targets": { targets: targets.targets, pending: [{ request: { workspaceId: "wks_bench", target: { kind: "existing", teamId: "payments" }, members: [{ memberId: "docs" }], migrationId: uuid, previewHash: hash }, preview: migration(),
  legacyPromptConflicts: ["prompts/docs.md"], canCancel: true }] } };
const move: Step[] = [...go("members"), { click: "migration.start" }, { label: "Documentation Writer", nth: 1 }, { label: "Payments (payments)" }, { click: "migration.preview" }];
const gitChanges = [{ kind: "team", key: "goal", field: [], status: "changed", before: "Ship the new checkout.", after: "Ship the new checkout with saved payment methods." }, { kind: "member", key: "reviewer", field: ["launchSnapshot", "model"], status: "changed", before: "gpt-6.2-sol", after: "claude-opus-5-5" },
  { kind: "member", key: "reviewer", field: ["backup"], status: "added", before: null, after: "opencode / deepseek/deepseek-flash", allowsMore: true }, { kind: "prompt", key: "prompts/security-review.md", field: [], status: "changed", before: "# Role: Security Reviewer", after: "# Role: Security Reviewer\n\nTry every attack in the catalogue." },
  { kind: "role", key: "docs", field: [], status: "removed", before: "Documentation Writer", after: null }, { kind: "record", key: "CHANGELOG.md", field: [], status: "added", before: null, after: "# Changelog" }].map((change, index) => ({ ...change, id: `c${index}` }));
const git = { "research.git.fetch": { sourceId: "s1", commit: "4f2a91c0d1e2f3a4b5c6d7e8f9012345", configFiles: [".agents/swarms/checkout-release.yaml", "examples/small-team.yaml"] }, "research.git.compare": () => ({ planId: "p1", commit: "4f2a91c0d1e2f3a4b5c6d7e8f9012345", configFile: ".agents/swarms/checkout-release.yaml", before: team(6), incoming: team(6), changes: gitChanges }),
  "research.git.import": { file: ".agents/swarms/checkout-release.yaml", team: team(6), changedFiles: [] } };
const fetched: Step[] = [openMenu, { click: "research.git.title", starts: true }, { click: "research.git.repository", type: "https://git.example.com/team/storefront" }, { click: "research.git.fetch" }];
const compared: Step[] = [...fetched, { label: "examples/small-team.yaml" }, { click: "research.git.compare" }];

export const editorScenes: Record<string, Scene> = {
  "panel-no-definition": { surface: "panel:team", data: () => ({ paseo: paseo(), rpc: { ...idle, "research.read": noTeam() } }) },
  "panel-broken-file": { surface: "panel:team", data: () => ({ paseo: paseo(), rpc: { ...idle, "research.read": { ...noTeam(), errors: [".agents/swarms/checkout-release.yaml: members.2.roleId: unknown role"] } } }) },
  "create-1-basics": create("team", false),
  "create-1-agent": create("team", false, [{ click: "drafter.withAgent" }]),
  "create-1-drafting": create("team", false, [], paseo, drafting),
  "create-1-menu": create("team", true, [openMenu]),
  "create-1-cancel": create("team", false, [openMenu, { click: "editor.cancelCreation", starts: true }], paseo, drafting),
  "create-2-roles": create("roles", false),
  "create-2-roles-open": create("roles", true, [{ label: "Security Reviewer" }]),
  "create-2-roles-text": create("roles", withPromptText, [{ label: "Security Reviewer" }]),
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
  "editor-member-first": edit([...go("members"), { label: "Release Lead · claude", starts: true }]),
  "editor-member-last": edit([...go("members"), { label: "Search and Indexing Specialist", starts: true }]),
  "editor-member-error": edit([...go("members"), openReviewer], {}, { members: { reviewer: { error: "The session of this member is gone.", pending: true, conditionsNotApplied: true } } }),
  "editor-role-last": edit([...go("roles"), { label: "Documentation Writer" }]),
  "editor-member-spawned": edit([...go("members")], {}, { spawned: spawned.length }),
  "editor-tip": edit([...go("general"), { click: "info.more", values: { label: "@research.ui.teamDefinition" }, hover: true }]),
  "editor-menu": edit([openMenu]),
  "editor-unsaved": edit([changeGoal]),
  "editor-discard": edit([changeGoal, openMenu, { click: "editor.discard", starts: true }]),
  "editor-issues": edit([...go("roles"), { label: "Security Reviewer" }, { click: "research.roleId", type: "security reviewer" }]),
  "editor-remove-member": edit([...go("members"), openReviewer, { click: "editor.more", values: { name: "Security Reviewer" } }, { click: "editor.remove", starts: true }]),
  "editor-apply-failed": edit([{ click: "review.apply" }], { "research.apply": () => { throw new Error("The session of Security Reviewer is running a turn. Apply again after it ends."); } }),
  "editor-role-custom": edit([...reviewer, { click: "permissions.scopeFor", values: { capability: "@permissions.capabilities.teamMessage.label" }, starts: true }], {}, custom()),
  "editor-role-unknown": edit([...reviewer, { click: "permissions.scopeFor", values: { capability: "@permissions.capabilities.teamMessage.label" }, starts: true }], {}, custom(true)),
  "editor-role-paths": edit([...reviewer, { click: "permissions.scopeFor", values: { capability: "@permissions.capabilities.filesRead.label" }, starts: true }], {}, custom()),
  "editor-role-menu": edit([...reviewer, { click: "editor.more", values: { name: "@permissions.title" } }], {}, custom()),
  "editor-role-question": edit([...reviewer, { click: "permissions.default" }], {}, custom()),
  "editor-role-type": edit([...reviewer, { click: "editor.typePath", starts: true }]),
  "editor-remove-role": edit([...reviewer, { click: "editor.more", values: { name: "Security Reviewer" } }, { click: "editor.removeRole", starts: true }]),
  "editor-limits": edit([...go("general")], {}, spawnPolicy),
  "editor-limits-changed": edit([...go("general"), { click: "spawn.maxDepth", type: "1" }, { click: "concurrency.cap", values: { provider: "codex" }, type: "3" }, { click: "automaticContinue.switch", starts: true }], { "research.continue.set": () => new Promise(() => {}) }, spawnPolicy),
  "editor-provider-question": edit([...go("general"), { label: "codex" }], {}, spawnPolicy),
  "editor-stop-all": edit([...go("general"), { click: "spawn.stopAll" }], {}, spawnPolicy),
  "editor-generated-open": edit([...go("members"), { label: "Cart regression tests", starts: true }], {}, { spawned: spawned.length }),
  "editor-generated-remove": edit([...go("members"), { label: "Cart regression tests", starts: true }, { click: "generatedMembers.remove", starts: true }], {}, { spawned: spawned.length }),
  "editor-promote": edit([...go("members"), { click: "promotion.start" }], {}, { spawned: spawned.length }),
  "editor-promote-preview": edit([...go("members"), { click: "promotion.start" }, { label: "Cart regression tests", nth: 1 }, { label: "Survey of checkout error logs", nth: 1 }, { click: "promotion.preview" }], { "research.generated-member.promotion-preview": promotion }, { spawned: spawned.length }),
  "editor-move-preview": edit(move, { "research.member-migration.targets": targets, "research.member-migration.preview": migration() }),
  "editor-move-conflict": edit(move, { "research.member-migration.targets": targets, "research.member-migration.preview": migration(["The member ID docs already exists in Payments. Choose another ID.", "The session of Documentation Writer is running a turn."]) }),
  "editor-move-interrupted": edit([...go("members")], interrupted),
  "editor-move-continue": edit([...go("members"), { click: "migration.continue" }], interrupted),
  "editor-files": edit([...reviewer, { click: "editor.chooseFiles", starts: true }], browse),
  "editor-load": edit([openMenu, { click: "editor.loadFile", starts: true }, { label: "checkout.yaml" }], browse),
  "editor-load-loses": edit([changeGoal, openMenu, { click: "editor.loadFile", starts: true }, { label: "checkout.yaml" }], browse),
  "editor-load-failed": edit([changeGoal, openMenu, { click: "editor.loadFile", starts: true }, { label: "checkout.yaml" }, { click: "research.transfer.loadReplace" }], { ...browse, "research.load": () => { throw new Error("checkout.yaml line 12: members.2.roleId names a Role that does not exist."); } }),
  "editor-export": edit([openMenu, { click: "research.transfer.export", starts: true }], browse),
  "editor-git-source": edit(fetched, git),
  "editor-git-changes": edit([...compared, { click: "research.git.details", starts: true, nth: 1 }], git),
  "steward-none": edit([...go("steward")]),
  "steward-ready": edit([...go("steward"), { click: "role.provider", starts: true }, { label: "Claude", starts: true }]),
  "steward-running": withSteward(null),
  "steward-stop": withSteward(change, [{ click: "steward.stop" }]),
  "steward-change": withSteward(change),
  "steward-diff": withSteward(change, [{ click: "steward.definition", values: { file: change.file }, starts: true }, { label: "prompts/performance.md", starts: true }]),
  "steward-stale": withSteward({ ...change, stale: true }),
  "steward-issues": withSteward({ ...change, issues: ["members.6.roleId: unknown role performance", "prompts/performance.md: the file is empty"] }),
  "steward-edit": withSteward(change, [{ click: "steward.edit" }]),
  "steward-discard": withSteward(change, [{ click: "steward.discard" }]),
  "steward-unreadable": edit([...go("steward")], { "research.steward.read": { steward: null, change: null, changeError: "Could not read .agents/.runtime/paseo-agent-swarm/steward/changes/checkout-release.json" } }),
  "proposals": guide([proposal()]),
  "proposals-changed": guide([proposal({ changes: [{ kind: "changed", before: model(), after: newer }] })]),
  "proposals-states": guide([proposal({ id: "11111111-1111-4111-8111-111111111111", status: "approved" }), proposal({ id: "22222222-1111-4111-8111-111111111111", status: "stale" }), proposal({ id: "33333333-1111-4111-8111-111111111111", status: "needs-resubmission" }), proposal({ id: "44444444-1111-4111-8111-111111111111", status: "rejected" })]),
  "proposals-conflicts": guide([proposal({ resolvedConflicts: conflicts, changes: [{ kind: "removed", before: model() }] })], { migrationConflicts: conflicts }),
  "proposals-empty": guide([]),
};
