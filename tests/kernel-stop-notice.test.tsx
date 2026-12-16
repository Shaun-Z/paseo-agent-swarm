// @vitest-environment jsdom
import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
// The helper registers the plugin/client mocks; import it before product components.
import { mockRpc, renderClient, translate } from "./helpers/render-client";
import { renderEditor } from "./helpers/editor";
import { KernelStopNotice } from "../client/KernelStopNotice";
import { SpawnControls } from "../client/SpawnControls";
import type { KernelStop } from "../shared/research-rpc";
import { GeneratedFeedEventSchema } from "../shared/swarm-spawn";
import { SpawnPolicySchema } from "../shared/spawn-policy";

const colors = {
  surface0: "#000000", surface1: "#111111", surface2: "#222222", border: "#333333",
  foreground: "#ffffff", foregroundMuted: "#aaaaaa", accent: "#3366ff", accentForeground: "#ffffff",
  statusSuccess: "#00aa00", statusWarning: "#ccaa00", statusDanger: "#cc0000",
};

describe("the answer of a stop that involves the kernel", () => {
  it("shows nothing while Paseo serves the swarm", () => {
    renderClient(<KernelStopNotice colors={colors} />);
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it.each([
    [{ state: "stopped", sessionsEnd: "switch" }, ["stopped", "endsWithSwitch"]],
    [{ state: "stopped", sessionsEnd: "handback" }, ["stopped", "endsWithHandback"]],
    [{ state: "unknown" }, ["unknown"]], [{ state: "unavailable" }, ["unavailable"]], [{ state: "switching" }, ["switching"]],
    [{ state: "switch_cancelled" }, ["switchCancelled"]], [{ state: "after_handback" }, ["afterHandback"]],
    [{ state: "after_switch", unsaved: true }, ["afterSwitch", "unsaved"]],
  ] as const)("explains %o", (answer, keys) => {
    renderClient(<KernelStopNotice stop={{ ...answer, sessions: [] } as KernelStop} colors={colors} />);
    expect((screen.getByRole("alert") as unknown as { textContent: string | null }).textContent).toBe(keys.map(key => translate(`kernelStop.${key}`)).join(" "));
    expect(screen.queryByText(translate("kernelStop.sessions"))).toBeNull();
  });

  it("links each session and says when Paseo could not list them", () => {
    const open = vi.fn();
    renderClient(<KernelStopNotice stop={{ state: "unknown", sessions: [{ memberId: "helper", agentId: "agent-1" }, {}], unlisted: true }} colors={colors} onOpenAgent={open} />);
    expect(screen.getByText(translate("kernelStop.unlisted"))).toBeDefined();
    expect(screen.getByText(translate("kernelStop.unnamed"))).toBeDefined();
    fireEvent.click(screen.getByText("helper"));
    expect(open).toHaveBeenCalledExactlyOnceWith("agent-1");
  });

  it("appears below Stop All", async () => {
    mockRpc.mockResolvedValue({ terminated: [], failed: [], kernel: { state: "after_handback", sessions: [{ memberId: "helper", agentId: "agent-1" }] } });
    renderEditor(<SpawnControls preferences={{ workspaceId: "wks", dismissedHints: [] }} saved={SpawnPolicySchema.parse({})}
      hasMembers roles={[]} onOpenAgent={() => {}} />);
    fireEvent.click(screen.getByRole("button", { name: translate("spawn.stopAll") }));
    // It asks first. The question has a button with the same words.
    expect(mockRpc).not.toHaveBeenCalled();
    fireEvent.click(within(await screen.findByRole("dialog")).getByRole("button", { name: translate("spawn.stopAll") }));
    await waitFor(() => expect(screen.getByText(translate("kernelStop.afterHandback"))).toBeDefined());
    expect(screen.getByText("helper")).toBeDefined();
  });
});

it("keeps a Feed entry that names no person and no cause", () => {
  const event = { kind: "generated-member-ended", eventId: "e", at: "2026-12-01T00:00:00.000Z", memberId: "helper", agentId: "" };
  expect(GeneratedFeedEventSchema.parse(event)).toEqual(event);
  expect(translate("spawn.ended", { member: "helper" })).toMatch(/hand-back.*helper/);
});
