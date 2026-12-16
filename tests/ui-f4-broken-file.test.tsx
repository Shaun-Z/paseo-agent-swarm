// @vitest-environment jsdom
import { act, cleanup, fireEvent, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mockPaseo, mockRpc, mockSettings, translate } from "./helpers/render-client";
import { renderEditor } from "./helpers/editor";
import { InfoTipHost } from "../client/InfoTipHost";
import { KitProvider } from "../client/kit/theme";
import { ResearchTeamEditor } from "../client/ResearchTeam";

const colors = { surface0: "#000000", surface1: "#111111", surface2: "#222222", border: "#333333", foreground: "#ffffff", foregroundMuted: "#aaaaaa", accent: "#3366ff", accentForeground: "#ffffff", statusSuccess: "#00aa00", statusWarning: "#ccaa00", statusDanger: "#cc0000" };
const ERROR = ".agents/swarms/a.yaml: members.0.roleId: unknown role", PROFILES = "Could not read Agent Profiles: Error: offline";
const ACTIONS = ["research.setup.createConfiguration", "editor.loadFile", "research.git.title"];
const button = (key: string) => screen.getByRole("button", { name: translate(key) });
const off = (key: string) => button(key).getAttribute("aria-disabled") === "true";
const calls = (name: string) => mockRpc.mock.calls.filter(([called]) => called === name).map(([, input]) => input);
let errors: string[], stored: unknown;
const editor = (target: { workspaceId: string } | { projectId: string } = { workspaceId: "wks" }) => renderEditor(<KitProvider colors={colors as never} compact={false}><InfoTipHost>
  <ResearchTeamEditor target={target} theme={{ colors } as never} layout={{ compact: false, width: 1000, height: 800 } as never} />
</InfoTipHost></KitProvider>);
/** useResearch reads again every five seconds. */
const nextRead = () => act(async () => { await vi.advanceTimersByTimeAsync(5500); });

beforeEach(() => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  errors = []; stored = null; mockSettings.mockReset(); mockRpc.mockReset();
  mockPaseo.mockReturnValue({ agents: { subscribe: () => () => {} }, providers: { snapshot: async () => ({ entries: [] }), subscribe: () => () => {}, listFeatures: async () => ({ features: [], error: null }) } });
  mockRpc.mockImplementation(async (name, input) => {
    if (name === "research.read") return { project: { id: "prj", name: "Demo", root: "/project" }, workspace: "Alpha", file: null, team: null, profiles: [], bindings: {}, identities: {}, members: [], errors };
    if (name === "research.create-draft.read") return { state: stored };
    if (name === "research.create-draft.write") { stored = (input as { state: unknown }).state; return { saved: true }; }
    return name === "research.draft.status" ? { status: "idle" } : name === "research.draft.context" ? { briefRequired: false } : {};
  });
});
afterEach(() => { cleanup(); vi.useRealTimers(); });

describe("the empty settings page while a swarm file cannot be used", () => {
  it.each([["Workspace", { workspaceId: "wks" }, "overview.brokenFileHint"], ["Project", { projectId: "prj" }, "editor.brokenInProject"]] as const)("says so below the error and turns the actions off: %s", async (_, target, hint) => {
    errors = [ERROR];
    editor(target);
    const title = await screen.findByText(translate("overview.brokenFile"));
    expect(screen.getByText(ERROR).compareDocumentPosition(title) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    for (const key of [hint, "editor.brokenActions"]) expect(screen.getByText(translate(key))).toBeDefined();
    for (const key of ["editor.emptyTitle", "editor.newSwarm", "editor.emptyText", "research.setup.createHint"]) expect(screen.queryByText(translate(key))).toBeNull();
    for (const key of ACTIONS) { expect(off(key), key).toBe(true); fireEvent.click(button(key)); }
    expect(screen.getByText(translate("overview.brokenFile"))).toBeDefined();
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("goes back to normal by itself after the file is repaired", async () => {
    errors = [ERROR];
    editor();
    await screen.findByText(translate("overview.brokenFile"));
    errors = [];
    await nextRead();
    await screen.findByText(translate("editor.emptyTitle"));
    expect(screen.queryByText(ERROR)).toBeNull();
    for (const key of ACTIONS) expect(off(key), key).toBe(false);
    fireEvent.click(button("research.setup.createConfiguration"));
    expect(button("createFlow.next")).toBeDefined();
  });

  it.each([["Workspace", { workspaceId: "wks" }, "editor.emptyTitle"], ["Project", { projectId: "prj" }, "editor.newSwarm"]] as const)("stays as it was when only the Profiles cannot be read: %s", async (_, target, title) => {
    errors = [PROFILES];
    editor(target);
    expect(await screen.findByText(translate(title))).toBeDefined();
    for (const key of ["editor.emptyText", "research.setup.createHint"]) expect(screen.getByText(translate(key))).toBeDefined();
    expect(screen.getByText(PROFILES)).toBeDefined();
    await waitFor(() => { for (const key of ACTIONS) expect(off(key), key).toBe(false); });
  });
});

describe("a draft that was started before a swarm file broke", () => {
  const goal = () => screen.getByLabelText(translate("research.goal")) as unknown as { value: string };
  it("keeps its fields open, discards nothing and shows the error above them, also after it is opened again", async () => {
    editor();
    await waitFor(() => expect(off("research.setup.createConfiguration")).toBe(false), { timeout: 3000 });
    fireEvent.click(await screen.findByRole("button", { name: translate("research.setup.createConfiguration") }));
    fireEvent.change(screen.getByLabelText(translate("research.goal")), { target: { value: "Ship it" } });
    errors = [ERROR];
    await nextRead();
    const check = async () => {
      const error = await screen.findByText(ERROR);
      expect(goal().value).toMatch(/^Ship it/);
      expect(error.compareDocumentPosition(screen.getByLabelText(translate("research.goal"))) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
      expect(screen.queryByText(translate("overview.brokenFile"))).toBeNull();
      expect(off("createFlow.next")).toBe(false);
    };
    await check();
    fireEvent.change(screen.getByLabelText(translate("research.goal")), { target: { value: "Ship it today" } });
    await waitFor(() => expect(JSON.stringify(stored)).toContain("Ship it today"), { timeout: 3000 });
    cleanup();
    editor();
    await screen.findByLabelText(translate("research.goal"));
    await check();
    expect(goal().value).toBe("Ship it today");
    expect(calls("research.create-draft.clear")).toEqual([]);
  });
});
