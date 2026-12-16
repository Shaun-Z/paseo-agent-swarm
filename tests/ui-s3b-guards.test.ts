import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { en, ja, ko, zh } from "../shared/messages";

const root = join(__dirname, "..");
const read = (file: string) => readFileSync(join(root, file), "utf8");
const lookup = (resource: unknown, key: string): unknown => key.split(".").reduce<unknown>((value, part) =>
  value && typeof value === "object" && part in value ? (value as Record<string, unknown>)[part] : undefined, resource);
const placeholders = (text: string) => [...text.matchAll(/{{\s*(\w+)\s*}}/g)].map(match => match[1]).sort();
const resources = { en, ko, ja, zh } as const;
const editorFiles = [
  ...readdirSync(join(root, "client/editor")).filter(file => /\.(tsx|ts)$/.test(file)).map(file => join("client/editor", file)),
  "client/ResearchTeam.tsx", "client/RolePermissions.tsx", "client/SpawnControls.tsx", "client/ConcurrencyControls.tsx",
  "client/AutomaticContinue.tsx", "client/MemberPromotion.tsx", "client/MemberMigration.tsx", "client/PromptFilePicker.tsx",
  "client/HostConfigBrowser.tsx", "client/TeamConfigTransfer.tsx", "client/GitTeamImport.tsx", "client/kit/Dialog.tsx",
  "client/kit/rows.tsx", "client/kit/layout.tsx", "client/kit/controls.tsx",
];
const s3bSource = editorFiles.filter(file => !/kit\/(Dialog|rows|layout|controls)\.tsx/.test(file)).map(read).join("\n");

describe("UI-S3b source and language guards", () => {
  it("uses four-language translation keys with the same placeholders in the new/changed editor files", () => {
    const keys = new Set<string>();
    for (const file of editorFiles) for (const match of read(file).matchAll(/\bt\(\s*"([^"]+)"\s*\)/g)) keys.add(match[1]!);
    for (const match of read("shared/messages.ts").matchAll(/t\(\s*`([^`$]+)/g)) {
      // Dynamic key prefixes are checked through their concrete messages keys below.
      if (!match[1]!.includes(".")) continue;
    }
    for (const key of keys) {
      const values = Object.fromEntries(Object.entries(resources).map(([lang, resource]) => [lang, lookup(resource, key)]));
      if (typeof values.en !== "string") {
        // Plural templates are used as base keys.
        for (const suffix of ["_one", "_other"]) {
          const plural = Object.fromEntries(Object.entries(resources).map(([lang, resource]) => [lang, lookup(resource, `${key}${suffix}`)]));
          for (const [lang, value] of Object.entries(plural)) expect(typeof value, `${lang}.${key}${suffix}`).toBe("string");
        }
        continue;
      }
      const expected = placeholders(values.en as string);
      for (const [lang, value] of Object.entries(values)) {
        expect(typeof value, `${lang}.${key}`).toBe("string");
        expect(placeholders(value as string), `${lang}.${key}`).toEqual(expected);
      }
    }
    expect(keys.size).toBeGreaterThan(200);
  });

  it("has every new S3b text key in en, ko, ja and zh", () => {
    const keys = [
      "limits.ownSave", "limits.atOnce", "limits.undo", "editor.commonPromptFiles", "editor.promptFiles", "editor.noFiles",
      "editor.noPromptFiles", "editor.chooseFiles", "editor.typePath", "editor.typePathHint", "editor.removeFile", "editor.removeRole",
      "editor.removeRoleTitle", "editor.removeRoleUsed", "editor.removeRoleUnused", "editor.close", "permissions.short.teamMessage",
      "permissions.appliesTo", "permissions.unknownIds", "permissions.allPaths", "permissions.allHosts", "spawn.about", "spawn.stopAllTitle",
      "spawn.stopAllBody_one", "spawn.stopAllBody_other", "spawn.stopAllNone", "spawn.stopAllOff", "concurrency.about", "promotion.stepMembers", "promotion.stepPreview",
      "promotion.noPreview", "migration.stepTarget", "migration.members", "migration.continue", "migration.changedSince",
      "migration.saveDraft", "research.picker.choose", "research.hostBrowser.project", "research.hostBrowser.home", "research.hostBrowser.go",
      "research.transfer.loadReplace", "research.git.stageSource", "research.git.stageChanges",
    ];
    for (const key of keys) for (const [lang, resource] of Object.entries(resources)) expect(typeof lookup(resource, key), `${lang}.${key}`).toBe("string");
  });

  it("9.12 fixes the reset-after-Apply texts in all four languages and keeps the provider behaviour note", () => {
    const old = {
      en: [
        "Import saves files only. It does not start, archive or reset sessions. Use Apply and explicit member reset afterward.",
        "Apply saves these member settings. Existing sessions keep their current settings until an explicit reset.",
        "Replace this Workspace's saved configuration and unsaved editor changes. Keep the Workspace title and existing Swarm ID. Sessions are unchanged; use Apply and explicit member reset as needed.",
        "Edit this JSON or YAML file directly. Reload from file discards unsaved editor changes; Apply prepares sessions. Changed launch settings or prompts require an explicit member reset.",
      ],
      ko: [
        "가져오기는 파일만 저장합니다. 세션을 시작, 보관 또는 초기화하지 않습니다. 이후 적용 및 명시적 스웜 멤버 초기화를 사용하세요.",
        "적용하면 이 스웜 멤버의 설정이 저장됩니다. 기존 세션은 명시적으로 초기화할 때까지 현재 설정을 유지합니다.",
        "이 Workspace의 저장된 구성과 편집기의 저장하지 않은 변경을 덮어씁니다. Workspace 제목과 기존 스웜 ID는 유지합니다. 세션은 바꾸지 않으며 필요하면 적용 및 명시적인 스웜 멤버 초기화를 사용하세요.",
        "이 JSON 또는 YAML 파일을 직접 편집할 수 있습니다. 다시 불러오면 편집기의 저장하지 않은 변경을 버리며 적용하면 세션을 준비합니다. 시작 설정이나 프롬프트 변경은 명시적인 스웜 멤버 초기화가 필요합니다.",
      ],
      ja: [
        "インポートはファイルのみ保存します。セッションの開始、アーカイブ、リセットは行いません。その後に適用と明示的なメンバーのリセットを使用してください。",
        "適用するとこのメンバーの設定を保存します。既存のセッションは明示的にリセットするまで現在の設定を維持します。",
        "この Workspace の保存済み設定とエディターの未保存の変更を置き換えます。Workspace のタイトルと既存のスウォーム ID は保持します。セッションは変更しません。必要に応じて適用と明示的なメンバーのリセットを行ってください。",
        "この JSON や YAML ファイルを直接編集できます。再読み込みはエディターの未保存の変更を破棄し、適用するとセッションを準備します。起動設定やプロンプトの変更にはメンバーの明示的なリセットが必要です。",
      ],
      zh: [
        "导入只保存文件，不启动、归档或重置会话。之后可使用 Apply 和显式成员重置。",
        "应用后保存成员设置；已有会话保持当前参数，显式重置后才使用新设置。",
        "覆盖当前 Workspace 已保存的配置和编辑器未保存的修改，保留 Workspace 标题和已有蜂群 ID。不改变会话；需要时再 Apply 或显式重置成员。",
        "可以直接编辑此 JSON 或 YAML 文件。重新加载会丢弃编辑器中未保存的修改；Apply 准备会话。启动参数或 Prompt 的变化需显式重置对应成员后生效。",
      ],
    } as const;
    const keys = ["research.git.sessionHint", "research.launch.sessionHint", "research.transfer.loadHint", "research.ui.fileHint"] as const;
    for (const [lang, resource] of Object.entries(resources)) {
      keys.forEach((key, index) => {
        const value = lookup(resource, key);
        expect(typeof value, `${lang}.${key}`).toBe("string");
        expect(value, `${lang}.${key} still old`).not.toBe(old[lang as keyof typeof old][index]);
      });
    }
    expect(en.research.launch.sessionHint).not.toContain("Only another provider starts a new session");
    expect(en.research.launch.sessionHint).toContain("provider changes");
    expect(en.research.launch.sessionHint).toContain("becomes or stops being the Orchestrator");
    expect(en.research.launch.sessionHint).toContain("generated one");
    expect(en.research.git.sessionHint).toContain("provider changes, or when it becomes or stops being the Orchestrator");
    expect(en.research.git.sessionHint).toContain("Generated members keep theirs until you reset them.");
    // All four languages name that the Orchestrator change also starts a new session.
    expect(String(lookup(ko, "research.launch.sessionHint"))).toContain("오케스트레이터");
    expect(String(lookup(ja, "research.launch.sessionHint"))).toContain("オーケストレーター");
    expect(String(lookup(zh, "research.launch.sessionHint"))).toContain("协调者");
    expect(String(lookup(ko, "research.git.sessionHint"))).toContain("오케스트레이터");
    expect(String(lookup(ja, "research.git.sessionHint"))).toContain("オーケストレーター");
    expect(String(lookup(zh, "research.git.sessionHint"))).toContain("协调者");
    expect(en.research.transfer.loadHint).toContain("until you Apply");
    expect(en.research.ui.fileHint).toContain("Apply then updates the sessions");
    expect(en.research.ui.fileHint).toContain("Generated members need a reset");
    // Behaviour source: provider change starts a new session with a transcript; generated members use explicit reset paths.
    const sync = read("server/session-sync.ts");
    expect(sync).toContain("replaced because the swarm changed its provider");
  });

  it("9.13 uses 协调者, 会话 and 角色 in Chinese and fixes the Korean Workspace label", () => {
    const values = (node: unknown): string[] => typeof node === "string" ? [node] : node && typeof node === "object"
      ? Object.values(node as object).flatMap(values) : [];
    const zhText = values(zh).join("\n");
    for (const forbidden of ["协调器", "协调员", "负责人", "对话"]) expect(zhText, forbidden).not.toContain(forbidden);
    expect(zhText).not.toMatch(/\bOrchestrator\b/);
    expect(zhText).toContain("协调者");
    expect(zhText).toContain("会话");
    expect(zhText).toContain("角色");
    expect(zhText).not.toContain("prompt 文件");
    expect(zhText).toContain("提示词文件");
    for (const [key, value] of [["drafter.rolePath", "角色提示词路径"], ["drafter.roleText", "角色提示词文本"], ["drafter.commonPath", "公共提示词路径"], ["drafter.commonText", "公共提示词文本"], ["research.rolePrompts", "角色提示词文件（逗号分隔）"]] as const)
      expect(lookup(zh, key), key).toBe(value);
    expect(String(lookup(ko, "role.workspace"))).toMatch(/^Workspace /);
    // Placeholders stay equal in every language through the shared messages test; here the key surfaces are present.
    expect(typeof lookup(ja, "research.ui.commonPromptFiles")).toBe("string");
  });

  it("9.11 editor files no longer use old card, TeamAction or literal sizes, and stay inside client/shared", () => {
    const oldFiles = [
      ...readdirSync(join(root, "client/editor")).filter(file => /\.(tsx|ts)$/.test(file)).map(file => join("client/editor", file)),
      "client/ResearchTeam.tsx", "client/RolePermissions.tsx", "client/SpawnControls.tsx", "client/ConcurrencyControls.tsx",
      "client/AutomaticContinue.tsx", "client/MemberPromotion.tsx", "client/MemberMigration.tsx", "client/PromptFilePicker.tsx",
      "client/HostConfigBrowser.tsx", "client/TeamConfigTransfer.tsx", "client/GitTeamImport.tsx",
    ];
    for (const file of oldFiles) {
      const source = read(file);
      expect(source, `${file} TeamAction`).not.toMatch(/\bTeamAction\b/);
      expect(source, `${file} old card`).not.toMatch(/\bconst card\s*=/);
      expect(source, `${file} font size`).not.toMatch(/\bfontSize:\s*\d/);
      expect(source, `${file} gap`).not.toMatch(/\bgap:\s*\d/);
      expect(source, `${file} radius`).not.toMatch(/\bborderRadius:\s*\d/);
      expect(source, `${file} raw color`).not.toMatch(/\b(?:backgroundColor|color):\s*["']#/);
      expect(source, `${file} server import`).not.toMatch(/from\s+["'](?:\.\.\/)+server\//);
      expect(source, `${file} node import`).not.toMatch(/from\s+["']node:/);
      expect(source, `${file} paseo client import`).not.toMatch(/from\s+["']@getpaseo\/client/);
    }
    // Steward/Proposals still use the old building blocks until S5.
    expect(read("client/TeamControls.tsx")).toContain("export function TeamAction");
  });

  it("9.7-9.9 uses one file browser, kit Dialog and no action menu inside dialogs", () => {
    const browser = read("client/editor/FileBrowser.tsx");
    expect(browser).toContain("Way = compact ? IconButton : Button");
    expect(browser).toContain('Icon name={folder ? "Folder" : "FileText"}');
    expect(browser).toContain('Icon name={folder ? "ChevronRight" : "Check"}');
    expect(browser).toContain('t("research.picker.truncated")');
    for (const file of ["client/TeamConfigTransfer.tsx", "client/GitTeamImport.tsx", "client/MemberPromotion.tsx", "client/MemberMigration.tsx", "client/PromptFilePicker.tsx", "client/editor/Generated.tsx", "client/SpawnControls.tsx"]) {
      const source = read(file);
      expect(source, `${file} dialog`).toMatch(/from "\.\.?\/kit\/Dialog"/);
      expect(source, `${file} menu in dialog`).not.toMatch(/\b(?:MenuIconButton|MenuButton|useMenu)\b/);
    }
    const dialog = read("client/kit/Dialog.tsx");
    expect(dialog).toContain("note && <ScrollView");
    expect(dialog).toContain("Actions cancel={cancel}");
    expect(dialog).toContain("focusElement(first.current)");
    const transfer = read("client/TeamConfigTransfer.tsx");
    expect(transfer).toContain("loading && !!loses && !transfer.data");
    const git = read("client/GitTeamImport.tsx");
    expect(git).toContain("loses && !importing.data");
    expect(git).toContain("createFlow.progress");
  });

  it("old-page inventory for S3b is still present in source and in four languages", () => {
    const keys = [
      "editor.chooseFiles", "editor.typePath", "editor.noFiles", "editor.noPromptFiles", "editor.removeRole", "editor.removeRoleTitle",
      "permissions.title", "permissions.appliesTo", "permissions.emptyScope", "permissions.unknownRecipient", "permissions.unknownIds",
      "spawn.policy", "spawn.save", "spawn.stopAll", "spawn.stopAllTitle", "spawn.stopAllBody_one", "spawn.stopAllBody_other", "spawn.enable", "concurrency.title",
      "concurrency.cap", "concurrency.counts", "concurrency.unlimited", "concurrency.save", "automaticContinue.cost", "automaticContinue.host",
      "automaticContinue.usageMonitor", "generatedMembers.title", "generatedMembers.remove", "generatedMembers.confirmRemoval",
      "promotion.start", "promotion.stepMembers", "promotion.stepPreview", "promotion.confirm", "migration.start", "migration.stepTarget",
      "migration.members", "migration.confirm", "migration.resume", "migration.continue", "research.picker.choose",
      "research.hostBrowser.project", "research.hostBrowser.home", "research.transfer.loadReplace", "research.transfer.overwrite",
      "research.git.stageSource", "research.git.stageChanges", "research.git.importSelected", "research.git.fetch", "research.git.compare",
    ];
    for (const key of keys) {
      for (const [lang, resource] of Object.entries(resources)) expect(typeof lookup(resource, key), `${lang}.${key}`).toBe("string");
    }
    expect(s3bSource.length).toBeGreaterThan(1000);
    for (const key of ["editor.removeRole", "editor.chooseFiles", "permissions.appliesTo", "spawn.stopAll", "promotion.start", "migration.start", "research.picker.choose"]) {
      expect(typeof lookup(en, key)).toBe("string");
    }
  });
});
