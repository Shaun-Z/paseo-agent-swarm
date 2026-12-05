// @vitest-environment jsdom
import { fireEvent, screen, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
// The helper registers the plugin/client mocks; import it before product components.
import { mockPaseo, renderClient } from "./helpers/render-client";
import { MemberLaunchEditor } from "../client/MemberLaunchEditor";
import type { TeamColors } from "../client/TeamControls";

const colors = {} as TeamColors;

function fixture() {
  return {
    providers: {
      snapshot: async () => ({
        entries: [
          { provider: "test", enabled: true, status: "ready", label: "Test provider", modes: [{ id: "plan", label: "Plan" }], models: [
            { id: "m", label: "Model M", isSelectable: true },
            { id: "m2", label: "Model M2", isSelectable: true },
            { id: "hidden", label: "Hidden model", isSelectable: false },
          ] },
          { provider: "other", enabled: true, status: "ready", label: "Other provider", modes: [], models: [{ id: "x", label: "Model X", isSelectable: true }] },
          { provider: "disabled", enabled: false, status: "ready", label: "Disabled provider", models: [{ id: "d", label: "Disabled model" }] },
        ],
      }),
      subscribe: () => () => {},
      listFeatures: async () => ({ features: [], error: null }),
    },
  };
}

describe("TASK-055 provider/model dropdown rendering", () => {
  it("renders catalog provider options, filters disabled providers, and resets the model on a provider change", async () => {
    mockPaseo.mockReturnValue(fixture());
    const onChange = vi.fn();
    renderClient(<MemberLaunchEditor value={{ provider: "test", model: "m" }} onChange={onChange} cwd="/project" colors={colors} catalogOnly />);

    fireEvent.click(screen.getAllByLabelText("Provider")[0]!);
    expect(await screen.findByRole("button", { name: "Test provider" })).toBeDefined();
    expect(screen.getByRole("button", { name: "Other provider" })).toBeDefined();
    expect(screen.queryByRole("button", { name: "Disabled provider" })).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Other provider" }));
    expect(onChange).toHaveBeenCalledWith({ provider: "other", model: "" });
  });

  it("renders only selectable model options for the current provider and selects one", async () => {
    mockPaseo.mockReturnValue(fixture());
    const onChange = vi.fn();
    renderClient(<MemberLaunchEditor value={{ provider: "test", model: "m" }} onChange={onChange} cwd="/project" colors={colors} catalogOnly />);

    fireEvent.click(screen.getAllByLabelText("Model")[0]!);
    expect(await screen.findByRole("button", { name: "Model M" })).toBeDefined();
    expect(screen.getByRole("button", { name: "Model M2" })).toBeDefined();
    expect(screen.queryByRole("button", { name: "Hidden model" })).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Model M2" }));
    expect(onChange).toHaveBeenCalledWith(expect.objectContaining({ provider: "test", model: "m2" }));
  });

  it("shows the retained typed value when the catalog is still loading and then lists choices", async () => {
    let resolveSnapshot!: (value: unknown) => void;
    const snapshot = new Promise(resolve => { resolveSnapshot = resolve; });
    mockPaseo.mockReturnValue({ providers: { snapshot: () => snapshot, subscribe: () => () => {}, listFeatures: async () => ({ features: [], error: null }) } });
    renderClient(<MemberLaunchEditor value={{ provider: "kept", model: "saved" }} onChange={vi.fn()} cwd="/project" colors={colors} catalogOnly />);

    expect(screen.getByText("kept")).toBeDefined();
    fireEvent.click(screen.getAllByLabelText("Provider")[0]!);
    expect(screen.getByText("Loading…")).toBeDefined();

    resolveSnapshot({ entries: [{ provider: "kept", enabled: true, status: "ready", label: "Kept provider", models: [{ id: "saved", label: "Saved model", isSelectable: true }] }] });
    await waitFor(() => expect(screen.getByRole("button", { name: "Kept provider" })).toBeDefined());
  });
});
