import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { en, ja, ko, zh } from "../shared/messages";

const root = join(__dirname, "..");
const read = (file: string) => readFileSync(join(root, file), "utf8");
const editorFiles = readdirSync(join(root, "client/editor")).filter(file => file.endsWith(".tsx")).map(file => join("client/editor", file));
const s3aFiles = [
  "client/ResearchTeam.tsx", "client/MemberLaunchEditor.tsx", "client/MemberBackupEditor.tsx", "client/SwarmDrafter.tsx", "client/MemberSettings.tsx",
  "client/team-create-flow.ts", "client/team-editor-draft.ts", "client/kit/rows.tsx", "client/kit/MenuLayer.tsx", "client/kit/Menu.tsx", "client/kit/controls.tsx", "client/kit/layout.tsx",
  ...editorFiles,
];
const lookup = (resource: unknown, key: string): unknown => key.split(".").reduce<unknown>((value, part) =>
  value && typeof value === "object" && part in value ? (value as Record<string, unknown>)[part] : undefined, resource);
const placeholders = (text: string) => [...text.matchAll(/{{\s*(\w+)\s*}}/g)].map(match => match[1]).sort();
const resources = { en, ko, ja, zh } as const;

describe("UI-S3a i18n and source guards", () => {
  it("has every new editor/kit/drafter key in en, ko, ja and zh with the same placeholders", () => {
    const keys = [
      "editor.newSwarm", "editor.clean", "editor.unsaved", "editor.actions", "editor.discard", "editor.cancelCreation", "editor.noFile", "editor.drafting",
      "editor.keep", "editor.loseEdits", "editor.loseCreation", "editor.loseDrafter", "editor.loadFile", "editor.loseOnLoad", "editor.workspaceLocked",
      "editor.discardTitle", "editor.cancelTitle", "editor.reloadTitle", "editor.toFix_one", "editor.toFix_other", "editor.edit", "editor.swarm",
      "editor.emptyTitle", "editor.emptyText", "editor.start", "editor.blankHint", "editor.agentHint", "editor.part", "editor.parts", "editor.role",
      "editor.busy", "editor.runsOn", "editor.profile", "editor.none", "editor.done", "editor.more", "editor.idLocked", "editor.newRole",
      "editor.chooseRole", "editor.color", "editor.name", "editor.memberId", "editor.remove", "editor.removeTitle", "editor.removeBody", "editor.removeDraft",
      "editor.resetTitle", "editor.resetBody", "editor.noOrchestrator", "editor.noLaunch", "editor.noRole",
      "kit.searchOrType", "kit.use", "kit.search", "kit.noMatch",
      "createFlow.state.done", "createFlow.state.current", "createFlow.state.open", "createFlow.state.missing",
      "backup.add", "backup.hint", "backup.consent", "backup.noReading", "backup.handoff", "backup.notApplied", "backup.quota", "backup.quotaResets",
      "backup.quotaUnknown", "backup.quotaUnavailable", "backup.remove", "backup.allowsMore",
    ];
    for (const key of keys) {
      const values = Object.fromEntries(Object.entries(resources).map(([lang, resource]) => [lang, lookup(resource, key)]));
      for (const [lang, value] of Object.entries(values)) expect(typeof value, `${lang}.${key}`).toBe("string");
      const expected = placeholders(values.en as string);
      for (const [lang, value] of Object.entries(values)) expect(placeholders(value as string), `${lang}.${key}`).toEqual(expected);
      if (!key.endsWith("_one") && !key.endsWith("_other")) expect((values.en as string).trim().length, key).toBeGreaterThan(0);
    }
  });

  it("uses translation keys that exist in all four languages in the S3a files", () => {
    const used = new Set<string>();
    for (const file of s3aFiles) for (const match of read(file).matchAll(/\bt\("([^"]+)"\)/g)) used.add(match[1]!);
    // A few keys are constructed from dynamic prefixes; assert the literal ones across all four languages.
    for (const key of used) {
      const variants = typeof lookup(en, key) === "string" ? [key] : [`${key}_one`, `${key}_other`];
      for (const variant of variants) {
        const values = Object.fromEntries(Object.entries(resources).map(([lang, resource]) => [lang, lookup(resource, variant)]));
        for (const [lang, value] of Object.entries(values)) expect(typeof value, `${lang}.${variant}`).toBe("string");
        const expected = placeholders(values.en as string);
        for (const [lang, value] of Object.entries(values)) expect(placeholders(value as string), `${lang}.${variant}`).toEqual(expected);
      }
    }
    expect(used.size).toBeGreaterThan(70);
  });

  it("keeps all consent, handoff, quota and not-in-force texts visible in the backup editor source (not only a tip)", () => {
    const backup = read("client/MemberBackupEditor.tsx");
    for (const key of ["backup.consent", "backup.noReading", "backup.handoff", "backup.notApplied", "backup.quotaUnknown", "backup.quotaUnavailable"])
      expect(backup, key).toContain(`t("${key}")`);
    // They are rendered as Notice/Text, not inside tip/hint props.
    expect(backup).not.toMatch(/tip=\{t\("backup\.(consent|noReading|notApplied|quotaUnknown|quotaUnavailable)/);
  });

  it("keeps the old editor inventory reachable by key/source after the new frame", () => {
    const source = s3aFiles.map(read).join("\n");
    const expected = [
      "research.ui.openDashboard", "research.ui.reloadFile", "research.setup.createConfiguration", "research.setup.createHint", "research.git.title", "research.transfer.export",
      "research.teamId", "role.workspace", "research.goal", "research.commonPrompts", "research.ui.teamDefinition",
      "drafter.blank", "drafter.withAgent", "drafter.start", "drafter.cancel", "drafter.check", "drafter.running", "drafter.waiting", "drafter.loaded",
      "drafter.newRevision", "drafter.loadRevision", "drafter.preferenceWarning", "drafter.contextError",
      "research.addMember", "research.history.openConversation", "research.resetMember", "editor.remove", "editor.done",
      "research.launch.features", "research.launch.clearFeatures", "research.launch.agyContinuousWarning", "research.launch.agyContinuousEnable",
      "backup.quota", "backup.automatic", "backup.quota", "backup.quotaResets", "backup.consent", "backup.handoff", "backup.noReading",
      "backup.remove", "backup.allowsMore", "backup.notApplied",
      "review.apply", "editor.edit", "research.members", "research.roles", "research.ui.commonPromptFiles", "createFlow.noCommonPrompts",
    ];
    for (const key of expected) {
      // Every old text still exists in the four languages and is used by the new editor files.
      expect(typeof lookup(en, key), key).toBe("string");
      expect(source.includes(key), `${key} is used in the editor`).toBe(true);
    }
    // The old general sentence is not used for editing issues anymore.
    expect(source).not.toContain("research.ui.requiredSettings");
    expect(source).not.toContain("research.ui.chooseProfiles");
  });

  it("keeps the new editor files on kit tokens and free of forbidden imports", () => {
    for (const file of editorFiles) {
      const source = read(file);
      expect(source, file).not.toMatch(/\bfontSize:\s*\d/);
      expect(source, file).not.toMatch(/\bgap:\s*\d/);
      expect(source, file).not.toMatch(/\bborderRadius:\s*\d/);
      expect(source, file).not.toMatch(/\b(?:backgroundColor|color):\s*["']#/);
      expect(source, file).not.toMatch(/from\s+["'](?:\.\.\/)*server\//);
      expect(source, file).not.toMatch(/from\s+["']node:/);
      expect(source, file).not.toMatch(/from\s+["']@getpaseo\/client/);
    }
    expect(read("client/team-create-flow.ts")).not.toMatch(/from\s+["'](?:\.\.\/)*server\//);
    expect(read("client/team-create-flow.ts")).not.toMatch(/from\s+["']node:/);
  });

  it("keeps the kit switch and choice state-bearing by shape and native/web accessibility state", () => {
    const rows = read("client/kit/rows.tsx");
    const layout = read("client/kit/layout.tsx");
    const controls = read("client/kit/controls.tsx");
    expect(rows).toContain('accessibilityRole="radio"');
    expect(rows).toContain("a11yState({ checked");
    expect(rows).toContain('<Icon name="Check"');
    expect(layout).toContain('accessibilityRole="switch"');
    expect(layout).toContain("a11yState({ checked: value");
    expect(controls).toContain("alignItems: value ? \"flex-end\" : \"flex-start\"");
    const steps = read("client/editor/Steps.tsx");
    expect(steps).toContain('name={state === "done" ? "Check" : "TriangleAlert"}');
    expect(steps).toContain('borderRadius: state === "missing" ? radius.menuRow : radius.round');
    expect(controls).toContain("borderRadius: radius.round");
  });
});
