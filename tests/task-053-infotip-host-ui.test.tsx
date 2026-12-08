// @vitest-environment jsdom
import { act, fireEvent, screen, waitFor } from "@testing-library/react";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { Pressable, ScrollView, Text, View } from "react-native";
import { describe, expect, it, vi } from "vitest";
// Register plugin/client mocks before product components.
import { mockPaseo, mockRpc, renderClient, translate } from "./helpers/render-client";
import { InfoTip } from "../client/InfoTip";
import { InfoTipHost, useDismissInfoTipOnScroll } from "../client/InfoTipHost";
import { SpawnControls } from "../client/SpawnControls";
import { TeamConfigTransfer } from "../client/TeamConfigTransfer";
import { TeamPanel } from "../client/TeamPanel";
import { TeamAction, type TeamColors } from "../client/TeamControls";
import type { ResearchTeam } from "../shared/research-team";
import { SpawnPolicySchema } from "../shared/spawn-policy";
import { en, ja, ko, zh } from "../shared/messages";

const DOCUMENT_POSITION_FOLLOWING = 4;

type MeasuredRect = { x: number; y: number; width: number; height: number };
type DomNode = {
  className?: string;
  textContent?: string | null;
  firstElementChild?: DomNode | null;
  lastElementChild?: DomNode | null;
  parentElement?: DomNode | null;
  style?: { left?: string; top?: string; width?: string };
  contains?(other: unknown): boolean;
  compareDocumentPosition?(other: unknown): number;
  getAttribute?(name: string): string | null;
  measureInWindow?: (cb: (x: number, y: number, width: number, height: number) => void) => void;
  __reactLayoutHandler?: (event: { nativeEvent: { layout: { x: number; y: number; width: number; height: number } } }) => void;
};

const domOf = (el: unknown) => el as DomNode;

const colors: TeamColors = {
  surface0: "#000000", surface1: "#111111", surface2: "#222222", border: "#333333",
  foreground: "#ffffff", foregroundMuted: "#aaaaaa", accent: "#3366ff", accentForeground: "#ffffff",
  statusSuccess: "#00aa00", statusWarning: "#ccaa00", statusDanger: "#cc0000",
};

function mockMeasure(el: unknown, rect: MeasuredRect) {
  domOf(el).measureInWindow = cb => cb(rect.x, rect.y, rect.width, rect.height);
}

function setupBasicTeamSurface() {
  mockPaseo.mockReturnValue({
    agents: { subscribe: () => () => {} },
    providers: {
      snapshot: async () => ({
        entries: [{
          provider: "test", enabled: true, status: "ready", label: "Test provider",
          modes: [{ id: "auto", label: "Auto" }], models: [{ id: "m", label: "Model M", isSelectable: true }],
        }],
      }),
      subscribe: () => () => {},
      listFeatures: async () => ({ features: [], error: null }),
    },
  });
  mockRpc.mockImplementation(async name => {
    if (name === "research.read") {
      return {
        workspace: { id: "wks", name: "research", title: "research", path: "/project" },
        project: { id: "prj", name: "Research", root: "/project" },
        team: null,
        draft: null,
        file: null,
        files: [],
        teamIdEditable: true,
        bindings: {},
        identities: {},
        profiles: [],
        members: [],
        errors: [],
        warnings: [],
        spawnPolicy: { autoApprove: false, maxGeneratedMembers: 6, maxDepth: 2, allowedProviders: [] },
        generatedMembers: [],
        dismissedHints: [],
        prompts: {},
      };
    }
    if (name === "research.create-draft.read") return { draft: null };
    if (name === "research.browse-host") return { directory: "/project", parent: null, entries: [], truncated: false };
    return {};
  });
}

describe("TASK-053 InfoTipHost overlay and placement", () => {
  it("(a) renders the hosted popup as a final host descendant outside the trigger row with pointerEvents none", async () => {
    const view = renderClient(
      <InfoTipHost>
        <View testID="surface-content">
          <Text>Surface body</Text>
          <View testID="tip-row">
            <InfoTip label="Scope help" text="Hosted popup text" colors={colors} />
          </View>
        </View>
      </InfoTipHost>,
    );

    const hostEl = domOf(view.container).firstElementChild!;
    const surfaceEl = domOf(screen.getByTestId("surface-content"));
    const rowEl = domOf(screen.getByTestId("tip-row"));
    const btn = screen.getByRole("button", { name: translate("info.more", { label: "Scope help" }) });

    fireEvent.click(btn);
    const popupText = await screen.findByText("Hosted popup text");
    const popupBox = domOf(popupText).parentElement!;

    expect(hostEl.contains?.(popupBox)).toBe(true);
    expect(rowEl.contains?.(popupBox)).toBe(false);
    expect((surfaceEl.compareDocumentPosition?.(popupBox) ?? 0) & DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(hostEl.lastElementChild?.contains?.(popupBox) || hostEl.lastElementChild === popupBox).toBe(true);
    expect(popupBox.className).toContain("pointerEvents");

    const hostSrc = readFileSync(resolve(__dirname, "../client/InfoTipHost.tsx"), "utf8");
    expect(hostSrc).toContain('pointerEvents="none"');
  });

  it("(b) opens only one tip at a time so opening a second closes the first across tap and hover", async () => {
    renderClient(
      <InfoTipHost>
        <View>
          <InfoTip label="First" text="First body" colors={colors} />
          <InfoTip label="Second" text="Second body" colors={colors} />
        </View>
      </InfoTipHost>,
    );

    const first = screen.getByRole("button", { name: translate("info.more", { label: "First" }) });
    const second = screen.getByRole("button", { name: translate("info.more", { label: "Second" }) });

    fireEvent.click(first);
    expect(await screen.findByText("First body")).toBeDefined();
    expect(screen.queryByText("Second body")).toBeNull();

    fireEvent.click(second);
    expect(await screen.findByText("Second body")).toBeDefined();
    expect(screen.queryByText("First body")).toBeNull();

    fireEvent.mouseEnter(first);
    expect(await screen.findByText("First body")).toBeDefined();
    expect(screen.queryByText("Second body")).toBeNull();
  });

  it("(c) closes a tap-opened tip on outside press or scroll while preserving hover, focus, and outside action", async () => {
    const outsidePress = vi.fn();

    function ScrollSurface() {
      const dismissOnScroll = useDismissInfoTipOnScroll();
      return (
        <ScrollView testID="scroll-surface" onScroll={dismissOnScroll}>
          <Pressable testID="outside-btn" onPress={outsidePress}>
            <Text>Outside</Text>
          </Pressable>
          <InfoTip label="Tap help" text="Tap opened body" colors={colors} />
        </ScrollView>
      );
    }

    renderClient(
      <InfoTipHost>
        <ScrollSurface />
      </InfoTipHost>,
    );

    const btn = screen.getByRole("button", { name: translate("info.more", { label: "Tap help" }) });
    const outside = screen.getByTestId("outside-btn");
    const scroller = screen.getByTestId("scroll-surface");

    // Hover and focus open/close normally.
    fireEvent.mouseEnter(btn);
    expect(await screen.findByText("Tap opened body")).toBeDefined();
    fireEvent.mouseLeave(btn);
    expect(screen.queryByText("Tap opened body")).toBeNull();

    fireEvent.focus(btn);
    expect(await screen.findByText("Tap opened body")).toBeDefined();
    fireEvent.blur(btn);
    expect(screen.queryByText("Tap opened body")).toBeNull();

    // Tapping trigger keeps tap open if pointerDown hits trigger, and closes on outside pointerDown while still allowing outside click.
    fireEvent.click(btn);
    expect(await screen.findByText("Tap opened body")).toBeDefined();
    fireEvent.pointerDown(btn);
    expect(screen.getByText("Tap opened body")).toBeDefined();

    fireEvent.pointerDown(outside);
    fireEvent.click(outside);
    expect(screen.queryByText("Tap opened body")).toBeNull();
    expect(outsidePress).toHaveBeenCalledTimes(1);

    // Outside touchStart also closes a tap-opened tip.
    fireEvent.click(btn);
    expect(await screen.findByText("Tap opened body")).toBeDefined();
    const touch = { identifier: 0, pageX: 0, pageY: 0, force: 0 };
    fireEvent.touchStart(outside, { touches: [touch], changedTouches: [touch] });
    fireEvent.mouseUp(outside);
    fireEvent.mouseMove(outside);
    expect(screen.queryByText("Tap opened body")).toBeNull();

    // Scroll closes open tip via useDismissInfoTipOnScroll.
    fireEvent.click(btn);
    expect(await screen.findByText("Tap opened body")).toBeDefined();
    fireEvent.scroll(scroller);
    expect(screen.queryByText("Tap opened body")).toBeNull();
  });

  it("(d) retains inline fallback rendering inside the InfoTip container when no InfoTipHost is mounted", () => {
    renderClient(
      <View testID="unhosted-row">
        <InfoTip label="Standalone" text="Inline fallback body" colors={colors} />
      </View>,
    );

    const row = domOf(screen.getByTestId("unhosted-row"));
    const btn = screen.getByRole("button", { name: translate("info.more", { label: "Standalone" }) });

    fireEvent.click(btn);
    const popupText = screen.getByText("Inline fallback body");
    expect(row.contains?.(popupText)).toBe(true);

    fireEvent.click(btn);
    expect(screen.queryByText("Inline fallback body")).toBeNull();
  });

  it("(e) flips placement above near the bottom, refines on onLayout, and clamps width/left within the host bounds", async () => {
    const view = renderClient(
      <InfoTipHost>
        <View>
          <InfoTip label="TopRight" text="Top right clamped" colors={colors} />
          <InfoTip label="BottomRight" text="Bottom flipped body" colors={colors} />
          <InfoTip label="Narrow" text="Narrow clamped" colors={colors} />
        </View>
      </InfoTipHost>,
    );

    const hostEl = domOf(view.container).firstElementChild!;
    const topBtn = screen.getByRole("button", { name: translate("info.more", { label: "TopRight" }) });
    const bottomBtn = screen.getByRole("button", { name: translate("info.more", { label: "BottomRight" }) });
    const narrowBtn = screen.getByRole("button", { name: translate("info.more", { label: "Narrow" }) });

    // Host at (100, 50), 800x600: top-right anchor should stay below anchor and clamp right edge inside host.
    mockMeasure(hostEl, { x: 100, y: 50, width: 800, height: 600 });
    mockMeasure(domOf(topBtn).parentElement!, { x: 860, y: 70, width: 24, height: 24 });
    fireEvent.click(topBtn);

    const topPopup = domOf(await screen.findByText("Top right clamped")).parentElement!;
    const topLeft = parseFloat(topPopup.style?.left ?? "NaN");
    const topWidth = parseFloat(topPopup.style?.width ?? "NaN");
    expect(parseFloat(topPopup.style?.top ?? "NaN")).toBe(48); // anchorY(20) + anchorHeight(24) + gap(4)
    expect(topLeft).toBeGreaterThanOrEqual(0);
    expect(topLeft + topWidth).toBeLessThanOrEqual(800);

    // Near bottom in 320x400 host: flips above anchor and refines top after measured onLayout height=60.
    mockMeasure(hostEl, { x: 100, y: 50, width: 320, height: 400 });
    mockMeasure(domOf(bottomBtn).parentElement!, { x: 390, y: 390, width: 24, height: 24 });
    fireEvent.click(bottomBtn);

    const bottomPopup = domOf(await screen.findByText("Bottom flipped body")).parentElement!;
    const clampedLeft = parseFloat(bottomPopup.style?.left ?? "NaN");
    const clampedWidth = parseFloat(bottomPopup.style?.width ?? "NaN");
    expect(clampedLeft).toBe(12);
    expect(clampedLeft + clampedWidth).toBe(308);
    expect(parseFloat(bottomPopup.style?.top ?? "NaN")).toBe(156); // anchorY(340) - gap(4) - initialHeight(180)

    act(() => {
      bottomPopup.__reactLayoutHandler?.({ nativeEvent: { layout: { x: 0, y: 0, width: clampedWidth, height: 60 } } });
    });
    expect(parseFloat(bottomPopup.style?.top ?? "NaN")).toBe(276); // anchorY(340) - gap(4) - measuredHeight(60)

    // Ultra-narrow host clamps tip width to host width cleanly.
    mockMeasure(hostEl, { x: 0, y: 0, width: 100, height: 250 });
    mockMeasure(domOf(narrowBtn).parentElement!, { x: 80, y: 20, width: 24, height: 24 });
    fireEvent.click(narrowBtn);

    const narrowPopup = domOf(await screen.findByText("Narrow clamped")).parentElement!;
    expect(parseFloat(narrowPopup.style?.left ?? "NaN")).toBe(0);
    expect(parseFloat(narrowPopup.style?.width ?? "NaN")).toBe(100);
  });

  it("(f) preserves accessibility props, 4-locale keys, RN/theme invariants, and hosts surface/modal popups", async () => {
    const hostSrc = readFileSync(resolve(__dirname, "../client/InfoTipHost.tsx"), "utf8");
    const tipSrc = readFileSync(resolve(__dirname, "../client/InfoTip.tsx"), "utf8");
    for (const src of [hostSrc, tipSrc]) {
      expect(src).not.toMatch(/#[0-9a-fA-F]{3,8}\b/);
      expect(src).not.toMatch(/from\s+["']react-dom["']|<div\b|<button\b/);
    }
    expect(tipSrc).toContain('accessibilityRole="button"');
    expect(tipSrc).toContain('t("info.more", { label })');
    expect(tipSrc).toContain("accessibilityHint={text}");
    expect(Object.keys(en.info)).toEqual(Object.keys(ko.info));
    expect(Object.keys(en.info)).toEqual(Object.keys(ja.info));
    expect(Object.keys(en.info)).toEqual(Object.keys(zh.info));

    // Real TeamPanel surface mounts InfoTipHost at its root.
    setupBasicTeamSurface();
    const panelProps = {
      workspaceId: "wks",
      theme: { colors },
      layout: { compact: false, width: 1000, height: 800 },
    } as unknown as Parameters<typeof TeamPanel>[0];
    const panel = renderClient(<TeamPanel {...panelProps} />);
    const hostEl = domOf(panel.container).firstElementChild!;
    const panelTipBtn = await screen.findByRole("button", { name: translate("info.more", { label: translate("research.setup.createConfiguration") }) });
    expect(domOf(panelTipBtn).getAttribute?.("aria-label")).toBe(translate("info.more", { label: translate("research.setup.createConfiguration") }));
    fireEvent.click(panelTipBtn);
    const panelTipText = await screen.findByText(translate("research.setup.createHint"));
    expect(hostEl.contains?.(panelTipText)).toBe(true);
    expect(domOf(panelTipBtn).parentElement!.contains?.(panelTipText)).toBe(false);
    panel.unmount();

    // Real TeamConfigTransfer modal mounts an InfoTipHost inside its Modal content.
    renderClient(
      <TeamConfigTransfer
        target={{ workspaceId: "wks" }}
        hasFile={true}
        fileName="team.yaml"
        theme={{ colors } as never}
        onLoaded={async () => {}}
        onBusyChange={() => {}}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: translate("research.transfer.load") }));
    const dialog = domOf(await screen.findByRole("dialog"));
    const transferBtn = screen.getByRole("button", { name: translate("info.more", { label: translate("research.transfer.sourcePath") }) });
    fireEvent.click(transferBtn);
    await waitFor(() => {
      const hintText = screen.getByText(/\.json, \.yaml, \.yml\./);
      expect(dialog.contains?.(hintText)).toBe(true);
      expect(domOf(transferBtn).parentElement!.contains?.(hintText)).toBe(false);
    });
  });

  it("hosts TeamAction icon-only tooltips as final host child, shares single bubble with InfoTip, closes on press, and falls back inline", async () => {
    const onLoad = vi.fn();
    const onExport = vi.fn();

    const hosted = renderClient(
      <InfoTipHost>
        <View testID="toolbar-surface">
          <View testID="action-row">
            <TeamAction label="Load file" icon="FolderOpen" iconOnly tooltipAlign="start" colors={colors} onPress={onLoad} />
            <TeamAction label="Export file" icon="Download" iconOnly tooltipAlign="end" colors={colors} onPress={onExport} />
            <InfoTip label="Help tip" text="Tip body" colors={colors} />
          </View>
        </View>
      </InfoTipHost>,
    );

    const hostEl = domOf(hosted.container).firstElementChild!;
    const rowEl = domOf(screen.getByTestId("action-row"));
    const loadBtn = screen.getByRole("button", { name: "Load file" });
    const exportBtn = screen.getByRole("button", { name: "Export file" });
    const tipBtn = screen.getByRole("button", { name: translate("info.more", { label: "Help tip" }) });

    // Tapping icon-only TeamAction invokes onPress without opening tooltip.
    fireEvent.click(loadBtn);
    expect(onLoad).toHaveBeenCalledTimes(1);
    expect(screen.queryByTestId("infotip-hosted")).toBeNull();

    // Hovering TeamAction renders hosted bubble as host's last child, outside action row.
    fireEvent.mouseEnter(loadBtn);
    const hostedBubble = await screen.findByTestId("infotip-hosted");
    expect(hostEl.contains?.(hostedBubble)).toBe(true);
    expect(rowEl.contains?.(hostedBubble)).toBe(false);
    expect(hostEl.lastElementChild === domOf(hostedBubble) || hostEl.lastElementChild?.contains?.(hostedBubble)).toBe(true);
    expect(domOf(hostedBubble).className).toContain("pointerEvents");
    expect(screen.getByText("Load file")).toBeDefined();

    // Opening InfoTip replaces TeamAction tooltip (single bubble at a time).
    fireEvent.click(tipBtn);
    expect(await screen.findByText("Tip body")).toBeDefined();
    expect(screen.queryByText("Load file")).toBeNull();

    // Focusing second TeamAction replaces open InfoTip tooltip, then press closes it and fires onExport.
    fireEvent.focus(exportBtn);
    expect(await screen.findByText("Export file")).toBeDefined();
    expect(screen.queryByText("Tip body")).toBeNull();
    fireEvent.click(exportBtn);
    expect(onExport).toHaveBeenCalledTimes(1);
    expect(screen.queryByTestId("infotip-hosted")).toBeNull();
    hosted.unmount();

    // Without InfoTipHost, icon-only TeamAction renders inline infotip-inline inside its row.
    renderClient(
      <View testID="inline-action-row">
        <TeamAction label="Reload" icon="RotateCw" iconOnly colors={colors} onPress={() => {}} />
      </View>,
    );
    const inlineRow = domOf(screen.getByTestId("inline-action-row"));
    const reloadBtn = screen.getByRole("button", { name: "Reload" });
    fireEvent.mouseEnter(reloadBtn);
    const inlineBubble = screen.getByTestId("infotip-inline");
    expect(inlineRow.contains?.(inlineBubble)).toBe(true);
    expect(screen.getByText("Reload")).toBeDefined();
    fireEvent.mouseLeave(reloadBtn);
    expect(screen.queryByTestId("infotip-inline")).toBeNull();
  });

  it("merges Spawn policy descriptive hints into one InfoTip without dismiss X while keeping inline warnings visible", async () => {
    const policy = SpawnPolicySchema.parse({ autoApprove: true, maxGeneratedMembers: 6, maxDepth: 2, allowedProviders: [] });
    const roles = [{ id: "coder", name: "Coder", promptFiles: ["prompts/coder.md"] }] as ResearchTeam["roles"];
    const onAllowSpawn = vi.fn();

    renderClient(
      <InfoTipHost>
        <SpawnControls
          preferences={{ workspaceId: "wks", dismissedHints: [] }}
          saved={policy}
          hasMembers={false}
          roles={roles}
          onAllowSpawn={onAllowSpawn}
          colors={colors}
        />
      </InfoTipHost>,
    );

    expect(screen.queryByRole("button", { name: translate("guidance.dismiss") })).toBeNull();
    expect(screen.getByText(translate("guidance.autoWithoutSpawn"))).toBeDefined();
    expect(screen.getByRole("button", { name: translate("permissions.allowOrchestratorSpawn") })).toBeDefined();

    const policyTips = screen.getAllByRole("button", { name: translate("info.more", { label: translate("spawn.policy") }) });
    expect(policyTips).toHaveLength(1);
    fireEvent.click(policyTips[0]!);
    const mergedText = await screen.findByText(new RegExp(translate("guidance.noSpawnRoles").replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
    expect(domOf(mergedText).textContent).toContain(translate("guidance.spawnGrant"));
  });
});
