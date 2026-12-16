// @vitest-environment jsdom
/// <reference lib="dom" />
// Verifier tests for UI-F4 (#4266): broken definition blocks the empty settings page, recovers by polling; a started draft stays.
import { act, cleanup, fireEvent, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mockPaseo, mockRpc, mockSettings, translate } from "./helpers/render-client";
import { renderEditor } from "./helpers/editor";
import { ResearchTeamEditor } from "../client/ResearchTeam";
import { en, ja, ko, zh } from "../shared/messages";

vi.setConfig({ testTimeout: 30000 });

const t = translate;
const colors = { surface0: "#000000", surface1: "#111111", surface2: "#222222", border: "#333333", foreground: "#ffffff", foregroundMuted: "#aaaaaa", accent: "#3366ff", accentForeground: "#ffffff", statusSuccess: "#00aa00", statusWarning: "#ccaa00", statusDanger: "#cc0000" };
const ERROR = ".agents/swarms/a.yaml: members.0.roleId: unknown role";
const PROFILES = "Could not read Agent Profiles: Error: offline";
const ACTIONS = ["research.setup.createConfiguration", "editor.loadFile", "research.git.title"] as const;
const button = (key: string) => screen.getByRole("button", { name: t(key) });
const off = (key: string) => button(key).getAttribute("aria-disabled") === "true";
const callInputs = (name: string) => mockRpc.mock.calls.filter(([called]) => called === name).map(([, input]) => input);
const before = (a: string, b: string) => { const text = document.body.textContent ?? ""; return text.indexOf(a) >= 0 && text.indexOf(b) >= 0 && text.indexOf(a) < text.indexOf(b); };
let errors: string[] = [];
let stored: unknown = null;
const editor = (target: { workspaceId: string } | { projectId: string } = { workspaceId: "wks" }) => renderEditor(
  <ResearchTeamEditor target={target} theme={{ colors } as never} layout={{ compact: false, width: 1000, height: 800 } as never} />,
);
const nextRead = () => act(async () => { await vi.advanceTimersByTimeAsync(5500); });

beforeEach(() => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  errors = []; stored = null;
  mockSettings.mockReset(); mockRpc.mockReset(); mockPaseo.mockReset();
  mockPaseo.mockReturnValue({ agents: { subscribe: () => () => {} }, providers: { subscribe: () => () => {}, snapshot: async () => ({ entries: [] }), listFeatures: async () => ({ features: [], error: null }) } });
  mockRpc.mockImplementation(async (name, input) => {
    if (name === "research.read") return { project: { id: "prj", name: "Demo", root: "/project" }, workspace: "Alpha", file: null, team: null, profiles: [], bindings: {}, identities: {}, members: [], errors };
    if (name === "research.create-draft.read") return { state: stored };
    if (name === "research.create-draft.write") { stored = (input as { state: unknown }).state; return { saved: true }; }
    if (name === "research.draft.status") return { status: "idle" };
    if (name === "research.draft.context") return { briefRequired: false };
    return {};
  });
});
afterEach(() => { cleanup(); vi.useRealTimers(); vi.restoreAllMocks(); });

describe("UI-F4 1-4: empty settings page with a broken definition", () => {
  it.each([
    ["Workspace", { workspaceId: "wks" } as const, "overview.brokenFileHint"],
    ["Project", { projectId: "prj" } as const, "editor.brokenInProject"],
  ])("shows the F3 texts below the error, disables the three actions with the reason, and adds no extra button: %s", async (_, target, hint) => {
    errors = [ERROR];
    editor(target);
    const title = await screen.findByText(t("overview.brokenFile"));
    expect(title.textContent).toBe("A swarm file of this Project cannot be used");
    expect(screen.getByText(t(hint))).toBeDefined();
    expect(screen.getByText(t("editor.brokenActions"))).toBeDefined();
    expect(screen.getByText(ERROR)).toBeDefined();
    expect(before(ERROR, t("overview.brokenFile"))).toBe(true);
    expect(before(t("overview.brokenFile"), t("editor.brokenActions"))).toBe(true);
    for (const key of ["editor.emptyTitle", "editor.newSwarm", "editor.emptyText", "research.setup.createHint"]) expect(screen.queryByText(t(key))).toBeNull();
    for (const key of ACTIONS) {
      expect(off(key), key).toBe(true);
      fireEvent.click(button(key));
      expect(screen.queryByRole("dialog")).toBeNull();
    }
    expect(screen.queryByRole("button", { name: /retry|refresh|reload|try again/i })).toBeNull();
  });

  it("recovers by itself after 5 seconds when the file is repaired, without an extra button", async () => {
    errors = [ERROR];
    editor();
    await screen.findByText(t("overview.brokenFile"));
    errors = [];
    await nextRead();
    await screen.findByText(t("editor.emptyTitle"));
    expect(screen.queryByText(ERROR)).toBeNull();
    expect(screen.queryByText(t("overview.brokenFile"))).toBeNull();
    expect(screen.getByText(t("editor.emptyText"))).toBeDefined();
    expect(screen.getByText(t("research.setup.createHint"))).toBeDefined();
    for (const key of ACTIONS) expect(off(key), key).toBe(false);
    await act(async () => {});
    fireEvent.click(button("research.setup.createConfiguration"));
    expect(button("createFlow.next")).toBeDefined();
  });

  it.each([
    ["Workspace", { workspaceId: "wks" } as const, "editor.emptyTitle"],
    ["Project", { projectId: "prj" } as const, "editor.newSwarm"],
  ])("a Profiles error changes nothing: %s", async (_, target, title) => {
    errors = [PROFILES];
    editor(target);
    await screen.findByText(t(title));
    expect(screen.getByText(t("editor.emptyText"))).toBeDefined();
    expect(screen.getByText(t("research.setup.createHint"))).toBeDefined();
    expect(screen.getByText(PROFILES)).toBeDefined();
    expect(screen.queryByText(t("overview.brokenFile"))).toBeNull();
    expect(screen.queryByText(t("editor.brokenActions"))).toBeNull();
    await waitFor(() => { for (const key of ACTIONS) expect(off(key), key).toBe(false); });
  });

  it("keeps a draft that was already started and its fields across the break and reopening, without clearing it", async () => {
    editor();
    await waitFor(() => expect(off("research.setup.createConfiguration")).toBe(false), { timeout: 3000 });
    await act(async () => {});
    fireEvent.click(await screen.findByRole("button", { name: t("research.setup.createConfiguration") }));
    fireEvent.change(screen.getByLabelText(t("research.goal")), { target: { value: "Ship it" } });
    errors = [ERROR];
    await nextRead();
    const goal = () => screen.getByLabelText(t("research.goal")) as unknown as HTMLTextAreaElement;
    const check = async () => {
      const error = await screen.findByText(ERROR);
      expect(goal().value).toMatch(/^Ship it/);
      expect(error.compareDocumentPosition(goal()) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
      expect(screen.queryByText(t("overview.brokenFile"))).toBeNull();
      expect(off("createFlow.next")).toBe(false);
    };
    await check();
    fireEvent.change(screen.getByLabelText(t("research.goal")), { target: { value: "Ship it today" } });
    await waitFor(() => expect(JSON.stringify(stored)).toContain("Ship it today"), { timeout: 3000 });
    cleanup();
    editor();
    await screen.findByLabelText(t("research.goal"));
    await check();
    expect(goal().value).toBe("Ship it today");
    expect(callInputs("research.create-draft.clear")).toEqual([]);
  });
});

describe("UI-F4 7: four-language broken-action texts", () => {
  it("has editor.brokenInProject and editor.brokenActions in en, ko, ja and zh, distinct from the old hints and used by the editor", async () => {
    const resources = { en, ko, ja, zh } as const;
    for (const [lang, resource] of Object.entries(resources)) {
      expect(typeof resource.editor.brokenInProject, lang).toBe("string");
      expect(resource.editor.brokenInProject.length, lang).toBeGreaterThan(20);
      expect(typeof resource.editor.brokenActions, lang).toBe("string");
      expect(resource.editor.brokenActions.length, lang).toBeGreaterThan(20);
      expect(typeof resource.editor.emptyTitle, lang).toBe("string");
      expect(typeof resource.editor.newSwarm, lang).toBe("string");
      expect(typeof resource.editor.emptyText, lang).toBe("string");
      expect(typeof resource.research.setup.createHint, lang).toBe("string");
      expect(typeof resource.overview.brokenFile, lang).toBe("string");
      expect(typeof resource.overview.brokenFileHint, lang).toBe("string");
      expect(resource.editor.brokenInProject, lang).not.toBe(resource.overview.brokenFileHint);
      expect(resource.editor.brokenActions, lang).not.toBe(resource.research.setup.createHint);
    }
    expect(new Set(Object.values(resources).map(resource => resource.editor.brokenInProject)).size).toBe(4);
    expect(new Set(Object.values(resources).map(resource => resource.editor.brokenActions)).size).toBe(4);
    expect(en.editor.brokenInProject).toContain("in this Project");
    expect(en.editor.brokenActions).toContain("until the problem is corrected");
    expect(en.editor.brokenActions).toContain("updates by itself");
    const { readFileSync } = await import("node:fs");
    const { join } = await import("node:path");
    const source = readFileSync(join(__dirname, "..", "client/ResearchTeam.tsx"), "utf8");
    expect(source).toContain("editor.brokenInProject");
    expect(source).toContain("editor.brokenActions");
    expect(source).toContain("namesDefinition");
    expect(source).toContain("overview.brokenFile");
  });
});
