// @vitest-environment jsdom
import { screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
// The helper registers the plugin/client mocks; import it before product components.
import { renderClient } from "./helpers/render-client";
import { DeliveryTimeline } from "../client/ConcurrencyControls";
import { FeedMessageRow } from "../client/feed/FeedMessageRow";
import { KitProvider } from "../client/kit/theme";
import type { KitColors as TeamColors } from "../client/kit/theme";
import { buildMemberVisuals } from "../shared/member-identity";
import { en } from "../shared/messages";
import type { FeedMessage } from "../shared/team-feed";

const colors: TeamColors = {
  surface0: "#000000", surface1: "#111111", surface2: "#222222", border: "#333333",
  foreground: "#ffffff", foregroundMuted: "#aaaaaa", accent: "#3366ff", accentForeground: "#ffffff",
  statusSuccess: "#00aa00", statusWarning: "#ccaa00", statusDanger: "#cc0000",
};

const visuals = buildMemberVisuals({
  members: [
    { id: "lead", provider: "test" },
    { id: "coder-a", provider: "test" },
  ],
  orchestratorMemberId: "lead",
  colors,
  providerIcons: new Map(),
});

describe("TASK-066 legacy delivered UI compatibility", () => {
  it("renders persisted delivered status in DeliveryTimeline with the updated Accepted by Paseo label", () => {
    renderClient(
      <DeliveryTimeline
        item={{ data: { state: "delivered", seq: 7, recipient: "coder-a" } } as never}
        agentId="agent-lead"
        timestamp={new Date("2026-12-06T12:00:00.000Z")}
        host={{} as never}
        layout={{ compact: false, platform: "web" }}
        theme={{ colors } as never}
      />,
    );

    expect(
      screen.getByText(`#7 to coder-a · ${en.concurrency.delivered}`),
    ).toBeDefined();
    expect(screen.getByText(/Accepted by Paseo \(may wait for the recipient’s current turn\)/)).toBeDefined();
  });

  it("renders persisted delivered status in FeedMessageRow with the updated Accepted by Paseo label", () => {
    const message: FeedMessage = {
      id: "msg-1",
      seqNumber: 4,
      kind: "message",
      from: "lead",
      to: "coder-a",
      agentId: "agent-lead",
      memberId: "lead",
      timestamp: Date.parse("2026-12-06T12:00:00.000Z"),
      sequence: 4,
      summary: "Sync patch",
      body: "Body text",
      truncated: false,
      tags: [],
      fileCount: 0,
      status: "delivered",
      structured: true,
      threadId: "sync-patch",
    };

    const row = (expanded: boolean) => (
      <KitProvider colors={colors} compact={false}><FeedMessageRow
        message={message}
        context={{ byId: new Map([[message.id, message]]), nameOf: id => id, visualOf: id => visuals.get(id, id), activeIds: new Set(["agent-lead"]), onToggleExpand: vi.fn(), onJumpToMessage: vi.fn() }}
        density="normal"
        align="left"
        expanded={expanded}
        highlighted={false}
      /></KitProvider>
    );
    // The normal state says nothing while the message is closed, and the full sentence stands above the open text.
    const view = renderClient(row(false));
    expect(screen.getByText("Sync patch")).toBeDefined();
    expect(screen.queryByText(en.concurrency.delivered)).toBeNull();
    view.rerender(row(true));
    expect(screen.getByText(en.concurrency.delivered)).toBeDefined();
  });
});
