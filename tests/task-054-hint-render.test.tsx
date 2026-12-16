// @vitest-environment jsdom
import { fireEvent, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
// The helper registers the plugin/client mocks; import it before product components.
import { mockRpc, renderClient, translate } from "./helpers/render-client";
import { GuidanceTip, type HintPreferences } from "../client/GuidanceTip";
import type { KitColors as TeamColors } from "../client/kit/theme";
import type { HintId } from "../shared/research-rpc";

const colors = {} as TeamColors;
const preferences = (dismissedHints: HintId[] = []): HintPreferences => ({ workspaceId: "wks", dismissedHints });

describe("TASK-054 persistent hint rendering via passive GuidanceTip", () => {
  it("renders passive merged InfoTip paragraphs with no dismiss control and respects legacy dismissedHints", () => {
    const first = renderClient(
      <GuidanceTip
        preferences={preferences()}
        label="Spawn policy"
        hints={[
          { id: "spawn-grant", text: "First hint paragraph." },
          { id: "spawn-roles", text: "Second hint paragraph." },
        ]}
        colors={colors}
      />,
    );

    expect(screen.queryByRole("button", { name: translate("guidance.dismiss") })).toBeNull();
    expect(screen.queryByRole("button", { name: "Dismiss hint" })).toBeNull();
    const tips = screen.getAllByRole("button", { name: translate("info.more", { label: "Spawn policy" }) });
    expect(tips).toHaveLength(1);
    expect(screen.queryByText(/First hint paragraph/)).toBeNull();

    fireEvent.click(tips[0]!);
    expect(screen.getByText("First hint paragraph.\n\nSecond hint paragraph.", { normalizer: value => value })).toBeDefined();
    expect(mockRpc).not.toHaveBeenCalled();

    // Partially dismissed legacy record leaves the remaining paragraph visible.
    first.rerender(
      <GuidanceTip
        preferences={preferences(["spawn-grant"])}
        label="Spawn policy"
        hints={[
          { id: "spawn-grant", text: "First hint paragraph." },
          { id: "spawn-roles", text: "Second hint paragraph." },
        ]}
        colors={colors}
      />,
    );
    expect(screen.getByText("Second hint paragraph.")).toBeDefined();
    expect(screen.queryByText(/First hint paragraph/)).toBeNull();

    // Fully dismissed legacy record renders nothing.
    first.rerender(
      <GuidanceTip
        preferences={preferences(["spawn-grant", "spawn-roles"])}
        label="Spawn policy"
        hints={[
          { id: "spawn-grant", text: "First hint paragraph." },
          { id: "spawn-roles", text: "Second hint paragraph." },
        ]}
        colors={colors}
      />,
    );
    expect(screen.queryByRole("button", { name: translate("info.more", { label: "Spawn policy" }) })).toBeNull();
    expect(screen.queryByText(/Second hint paragraph/)).toBeNull();
  });
});
