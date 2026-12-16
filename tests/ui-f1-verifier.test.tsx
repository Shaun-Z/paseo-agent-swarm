// @vitest-environment jsdom
/// <reference lib="dom" />
// Verifier tests for UI-F1 (base 7f9bde1): Draft swarm/Next busy state, route order, Chinese model tokens, AGENTS.md facts.
import { act, cleanup, fireEvent, screen, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { mockPaseo, mockRpc, mockSettings, renderClient, translate } from "./helpers/render-client";
import { renderEditor } from "./helpers/editor";
import { ResearchTeamEditor } from "../client/ResearchTeam";
import { SwarmProposals } from "../client/SwarmProposals";
import { InfoTipHost } from "../client/InfoTipHost";
import { KitProvider, type KitColors } from "../client/kit/theme";
import { zh } from "../shared/messages";

vi.setConfig({ testTimeout: 30000 });

const t = translate;
const colors: KitColors = {
  surface0: "#ffffff", surface1: "#fafafa", surface2: "#f4f4f5", border: "#e4e4e7", foreground: "#18181b", foregroundMuted: "#71717a",
  accent: "#3366ff", accentForeground: "#ffffff", statusSuccess: "#16a34a", statusWarning: "#d97706", statusDanger: "#dc2626",
};
const attrOf = (el: Element, name: string) => el.getAttribute(name);
const button = (name: string | RegExp) => screen.getByRole("button", { name });
const off = (key: string) => attrOf(button(t(key)), "aria-disabled") === "true";
const shown = (ui: React.ReactElement, compact = false) =>
  renderClient(<KitProvider colors={colors} compact={compact}><InfoTipHost>{ui}</InfoTipHost></KitProvider>);

type Deferred<T> = { promise: Promise<T>; resolve(value: T): void; reject(error: unknown): void };
function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void, reject!: (error: unknown) => void;
  const promise = new Promise<T>((ok, no) => { resolve = ok; reject = no; });
  return { promise, resolve, reject };
}
const emptyReadState = () => ({
  project: { id: "prj", name: "Demo", root: "/project" }, workspace: "Workspace", file: null, team: null, teamIdEditable: true,
  profiles: [], bindings: {}, identities: {}, members: [], errors: [],
});
const setupPaseo = () => {
  mockPaseo.mockReturnValue({
    agents: { subscribe: () => () => {} },
    providers: {
      subscribe: () => () => {},
      snapshot: async () => ({ entries: [{ provider: "test", enabled: true, status: "ready", modes: [{ id: "auto", label: "Auto" }], models: [{ id: "m", label: "Model M", isSelectable: true }] }] }),
      listFeatures: async () => ({ provider: "test/m", requestId: "f", fetchedAt: "", error: null, features: [] }),
    },
  });
  mockSettings.mockReturnValue({
    status: "ready", values: { launch: { provider: "test", model: "m", modeId: "auto" } }, revision: "1", saving: false, saveError: null,
    save: vi.fn(async () => true), reset: async () => true, reload: async () => {},
  });
};
const draft = {
  roles: [{ id: "anchor", name: "Anchor", promptText: "Coordinate QA." }],
  members: [{ id: "anchor-1", roleId: "anchor", launch: { provider: "test", model: "m", modeId: "auto" } }],
  orchestratorMemberId: "anchor-1", rationale: "Project README has TypeScript tests; brief requests QA.",
};
const openCreate = async () => {
  setupPaseo();
  renderEditor(<ResearchTeamEditor target={{ workspaceId: "wks" }} theme={{ colors } as never} layout={{ compact: false, width: 1000, height: 800 } as never} />);
  fireEvent.click(await screen.findByRole("button", { name: t("research.setup.createConfiguration") }));
  fireEvent.click(screen.getByRole("radio", { name: t("drafter.withAgent") }));
  fireEvent.change(screen.getByLabelText("Task brief"), { target: { value: "Run QA verification" } });
  await waitFor(() => expect(off("drafter.start")).toBe(false));
  // React Native Web applies a control's new press state in an effect; flush it before the click.
  await act(async () => {});
};

describe("UI-F1 1: Draft swarm and Next busy state", () => {
  it("turns Next off with the press while start is pending, refuses Next meanwhile, and turns it on only with the loaded draft", async () => {
    const start = deferred<{ agentId: string; warnings?: string[] }>();
    const starts: unknown[] = [];
    mockRpc.mockImplementation(async (name, input) => {
      if (name === "research.read") return emptyReadState();
      if (name === "research.draft.context") return { briefRequired: true };
      if (name === "research.draft.start") { starts.push(input); return start.promise; }
      if (name === "research.draft.status") return { status: "done", agentId: "draft-1", goal: "Run QA verification", revision: 1, draft, warnings: [], launchIssues: [] };
      return {};
    });
    await openCreate();
    expect(off("createFlow.next")).toBe(false);
    fireEvent.click(button(t("drafter.start")));
    expect(off("createFlow.next")).toBe(true);
    expect(screen.queryByRole("button", { name: t("drafter.cancel") })).toBeNull();
    fireEvent.click(button(t("createFlow.next")));
    expect(screen.getByLabelText("Task brief")).toBeDefined();
    await act(async () => {});
    expect(off("createFlow.next")).toBe(true);
    start.resolve({ agentId: "draft-1", warnings: [] });
    await waitFor(() => expect(off("createFlow.next")).toBe(false));
    expect(starts).toHaveLength(1);
    await act(async () => {});
    fireEvent.click(button(t("createFlow.next")));
    expect(await screen.findByText("Anchor")).toBeDefined();
  });

  it("keeps Next off between the start answer and the first draft status answer", async () => {
    const status = deferred<Record<string, unknown>>();
    mockRpc.mockImplementation(async (name) => {
      if (name === "research.read") return emptyReadState();
      if (name === "research.draft.context") return { briefRequired: true };
      if (name === "research.draft.start") return { agentId: "draft-1", warnings: [] };
      if (name === "research.draft.status") return status.promise;
      return {};
    });
    await openCreate();
    fireEvent.click(button(t("drafter.start")));
    const cancel = await screen.findByRole("button", { name: t("drafter.cancel") });
    expect(cancel).toBeDefined();
    await waitFor(() => expect(off("createFlow.next")).toBe(true));
    await act(async () => {});
    expect(off("createFlow.next")).toBe(true);
    status.resolve({ status: "done", agentId: "draft-1", goal: "Run QA verification", revision: 1, draft, warnings: [], launchIssues: [] });
    await waitFor(() => expect(off("createFlow.next")).toBe(false));
    await act(async () => {});
    fireEvent.click(button(t("createFlow.next")));
    expect(await screen.findByText("Anchor")).toBeDefined();
  });

  it("turns Next on after a failed start, turns it off again for a second start, and loads that draft", async () => {
    const starts: Deferred<{ agentId: string; warnings?: string[] }>[] = [];
    const inputs: unknown[] = [];
    mockRpc.mockImplementation(async (name, input) => {
      if (name === "research.read") return emptyReadState();
      if (name === "research.draft.context") return { briefRequired: true };
      if (name === "research.draft.start") {
        inputs.push(input);
        const next = deferred<{ agentId: string; warnings?: string[] }>();
        starts.push(next);
        return next.promise;
      }
      if (name === "research.draft.status") return { status: "done", agentId: "draft-1", goal: "Run QA verification", revision: 1, draft, warnings: [], launchIssues: [] };
      return {};
    });
    await openCreate();
    fireEvent.click(button(t("drafter.start")));
    expect(off("createFlow.next")).toBe(true);
    await waitFor(() => expect(starts).toHaveLength(1));
    starts[0]!.reject(new Error("no host"));
    expect(await screen.findByText(/no host/)).toBeDefined();
    await waitFor(() => expect(off("createFlow.next")).toBe(false));
    await waitFor(() => expect(off("drafter.start")).toBe(false));
    // Second start after the failure turns Next off at once and loads the new draft.
    await act(async () => {});
    fireEvent.click(button(t("drafter.start")));
    expect(off("createFlow.next")).toBe(true);
    await waitFor(() => expect(starts).toHaveLength(2));
    starts[1]!.resolve({ agentId: "draft-1", warnings: [] });
    await waitFor(() => expect(off("createFlow.next")).toBe(false));
    expect(inputs).toHaveLength(2);
    await act(async () => {});
    fireEvent.click(button(t("createFlow.next")));
    expect(await screen.findByText("Anchor")).toBeDefined();
  });

  it("keeps Next off while Cancel runs, allows a retry after a failed Cancel, and turns Next on after a successful Cancel", async () => {
    const cancels: Deferred<{ warnings: string[] }>[] = [];
    let cancelled = false;
    mockRpc.mockImplementation(async (name, input) => {
      if (name === "research.read") return emptyReadState();
      if (name === "research.draft.context") return { briefRequired: true };
      if (name === "research.draft.start") return { agentId: "draft-1", warnings: [] };
      if (name === "research.draft.status") {
        return !cancelled && (input as { agentId?: string }).agentId === "draft-1"
          ? { status: "running", agentId: "draft-1", goal: "Run QA verification", pending: true, running: true, warnings: [], launchIssues: [] }
          : { status: "idle" };
      }
      if (name === "research.draft.cancel") {
        const next = deferred<{ warnings: string[] }>();
        cancels.push(next);
        if (cancels.length === 2) cancelled = true;
        return next.promise;
      }
      return {};
    });
    await openCreate();
    fireEvent.click(button(t("drafter.start")));
    const cancel = await screen.findByRole("button", { name: t("drafter.cancel") });
    await waitFor(() => expect(off("createFlow.next")).toBe(true));
    await act(async () => {});
    fireEvent.click(cancel);
    await waitFor(() => expect(attrOf(button(t("drafter.cancel")), "aria-disabled")).toBe("true"));
    expect(off("createFlow.next")).toBe(true);
    await waitFor(() => expect(cancels).toHaveLength(1));
    cancels[0]!.reject(new Error("cancel failed"));
    expect(await screen.findByText(/cancel failed/)).toBeDefined();
    // A failed Cancel does not make Next usable while the pending draft remains, but retrying is possible.
    await waitFor(() => expect(attrOf(button(t("drafter.cancel")), "aria-disabled")).not.toBe("true"));
    expect(off("createFlow.next")).toBe(true);
    await act(async () => {});
    fireEvent.click(button(t("drafter.cancel")));
    await waitFor(() => expect(cancels).toHaveLength(2));
    expect(off("createFlow.next")).toBe(true);
    cancels[1]!.resolve({ warnings: [] });
    await waitFor(() => expect(off("createFlow.next")).toBe(false));
    await waitFor(() => expect(screen.queryByRole("button", { name: t("drafter.cancel") })).toBeNull());
    // Cancelling returns to the blank start mode: no Draft swarm button and Start blank is chosen.
    expect(screen.queryByRole("button", { name: t("drafter.start") })).toBeNull();
    expect(attrOf(screen.getByRole("radio", { name: t("drafter.blank") }), "aria-checked")).toBe("true");
    await act(async () => {});
    fireEvent.click(button(t("createFlow.next")));
    await waitFor(() => expect(screen.queryByLabelText("Task brief")).toBeNull());
  });
});

describe("UI-F1 2: route order in Proposals", () => {
  const routeEntry = (models: number[], modelId = "model-a") => ({
    modelId, displayName: "Model A", vendor: "Maker", verifiedAt: "2026-12-01",
    costTier: { value: 5, basis: "cited", sourceIndexes: [0] }, speedTier: { value: 3, basis: "inferred" },
    routes: models.map(n => ({ provider: "pi", model: `m-${n}`, costTier: { value: 31 + n, basis: "cited", sourceIndexes: [0] } })),
    strengths: ["coding"], weaknesses: [], thinkingNotes: "", notes: "", sources: [{ title: "Price list", url: "https://example.com/prices" }],
  });
  const routeOrder = (before: number[], after: number[], expected: number[]) => {
    mockRpc.mockResolvedValue({ proposals: [{ kind: "model-guide", id: "p", status: "pending", changes: [{ kind: "changed", before: routeEntry(before), after: routeEntry(after) }] }] });
    const { container } = shown(<SwarmProposals preferences={{ workspaceId: "wks" }} />, true);
    return { container, expected };
  };
  const checkOrder = (container: HTMLElement, expected: number[]) => {
    const text = container.textContent ?? "";
    const strengths = t("modelGuide.strengths", { tags: "" }).split(" · ")[0]!;
    const places = [...expected.map(n => `${t("modelGuide.route")} pi/m-${n}`), strengths, t("modelGuide.sources")]
      .map(word => text.indexOf(word));
    expect(places).not.toContain(-1);
    expect(places).toEqual([...places].sort((a, b) => a - b));
    for (const n of [0, 1, 2, 3, 4, 5, 6].filter(id => expected.includes(id))) {
      expect(screen.getAllByText(`${t("modelGuide.route")} pi/m-${n}`)).toHaveLength(1);
      expect(screen.getAllByText(new RegExp(`${31 + n} / 5 · Cited \\[1\\]`))).toHaveLength(1);
    }
    expect(screen.getAllByRole("link")).toHaveLength(1);
    expect(screen.getAllByText(/coding/).length).toBe(1);
  };
  it("keeps every new and removed route with the other routes, before Strengths and Sources, without loss or doubling", async () => {
    // New at the start, in the middle and after the last kept route; one old route removed.
    const { container } = routeOrder([1, 4, 6], [0, 1, 2, 4, 5], [0, 1, 2, 4, 5, 6]);
    await screen.findByText(t("modelGuide.title"));
    checkOrder(container, [0, 1, 2, 4, 5, 6]);
    cleanup();
    // Two consecutive new routes after the last route.
    const second = routeOrder([1], [1, 2, 3], [1, 2, 3]);
    await screen.findByText(t("modelGuide.title"));
    checkOrder(second.container, [1, 2, 3]);
    cleanup();
    // Removed route alone keeps its place among the routes.
    const third = routeOrder([1, 2, 3], [1, 3], [1, 2, 3]);
    await screen.findByText(t("modelGuide.title"));
    checkOrder(third.container, [1, 2, 3]);
  });
});

describe("UI-F1 3 and 5: Chinese model tokens and AGENTS.md facts", () => {
  it("uses 词元 for model tokens in Chinese and keeps 令牌 for kernel access tokens", () => {
    expect(zh.modelGuide.context_one).toContain("词元");
    expect(zh.modelGuide.context_other).toContain("词元");
    expect(zh.modelGuide.maxOutput_one).toContain("词元");
    expect(zh.modelGuide.maxOutput_other).toContain("词元");
    for (const value of Object.values(zh.modelGuide)) {
      expect(value).not.toContain("令牌");
      expect(value).not.toMatch(/\btokens?\b/i);
    }
    const leaves = (node: unknown, prefix = ""): Array<[string, string]> => typeof node === "string" ? [[prefix, node]]
      : node && typeof node === "object" ? Object.entries(node).flatMap(([key, value]) => leaves(value, prefix ? `${prefix}.${key}` : key)) : [];
    const zhLeaves = leaves(zh);
    for (const [key, value] of zhLeaves.filter(([key]) => /^(shadow|kernelPanel)\./.test(key))) {
      expect(value, key).not.toContain("词元");
    }
    for (const key of ["shadow.credentials", "shadow.step.tokens.title", "kernelPanel.setting.operatorTokenPath", "kernelPanel.group.tokens"]) {
      const value = zhLeaves.find(([entry]) => entry === key)?.[1] ?? "";
      expect(value, key).toContain("令牌");
    }
  });

  it("names existing files and folders in AGENTS.md and keeps the old building blocks and statements true", async () => {
    const { existsSync, readFileSync, statSync } = await import("node:fs");
    const { join } = await import("node:path");
    const root = join(__dirname, "..");
    const source = readFileSync(join(root, "AGENTS.md"), "utf8");
    for (const path of [
      "client/kit", "client/kit/theme.tsx", "client/kit/controls.tsx", "client/kit/Dialog.tsx", "client/InfoTip.tsx",
      "tests/ui-source-guard.test.ts", "client/dashboard", "client/editor", "client/feed", "client/kernel", "client/shadow",
    ]) expect(existsSync(join(root, path)), path).toBe(true);
    for (const dir of ["client/dashboard", "client/editor", "client/feed", "client/kernel", "client/shadow"]) expect(statSync(join(root, dir)).isDirectory(), dir).toBe(true);
    expect(source).not.toContain("client/ui.tsx");
    expect(source).not.toContain("TeamControls.tsx");
    expect(source).not.toContain("TeamAction");
    expect(source).toContain("client/kit/` holds the one set of sizes, colours and controls");
    expect(source).toContain("Take type, spacing, radii and colours from `client/kit/theme.tsx`");
    expect(source).toContain("tests/ui-source-guard.test.ts` refuses own sizes, layers and colours");
    expect(source).toContain("Use `client/InfoTip.tsx` for descriptive editor help");
    // The guard is real: it names the allowlist of computed sizes and rejects own tokens.
    const guard = readFileSync(join(root, "tests/ui-source-guard.test.ts"), "utf8");
    expect(guard).toContain("borderRadius: size / 3");
    expect(guard).toContain("MemberAvatar.tsx");
  });
});
