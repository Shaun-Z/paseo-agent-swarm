// @vitest-environment jsdom
import { fireEvent, screen, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
// The helper registers the plugin/client mocks; import it before product components.
import { mockPaseo } from "./helpers/render-client";
import { renderEditor, rowText, valueRow } from "./helpers/editor";
import { MemberLaunchEditor } from "../client/MemberLaunchEditor";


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
    renderEditor(<MemberLaunchEditor value={{ provider: "test", model: "m" }} onChange={onChange} cwd="/project" catalogOnly />);

    fireEvent.click(valueRow("role.provider"));
    expect(await screen.findByRole("menuitemradio", { name: /^Test provider(,|$)/ })).toBeDefined();
    expect(await screen.findByRole("menuitemradio", { name: /^Other provider(,|$)/ })).toBeDefined();
    expect(screen.queryByRole("menuitemradio", { name: /^Disabled provider(,|$)/ })).toBeNull();

    fireEvent.click(await screen.findByRole("menuitemradio", { name: /^Other provider(,|$)/ }));
    expect(onChange).toHaveBeenCalledWith({ provider: "other", model: "" });
  });

  it("renders only selectable model options for the current provider and selects one", async () => {
    mockPaseo.mockReturnValue(fixture());
    const onChange = vi.fn();
    renderEditor(<MemberLaunchEditor value={{ provider: "test", model: "m" }} onChange={onChange} cwd="/project" catalogOnly />);

    fireEvent.click(valueRow("role.model"));
    expect(await screen.findByRole("menuitemradio", { name: /^Model M(,|$)/ })).toBeDefined();
    expect(await screen.findByRole("menuitemradio", { name: /^Model M2(,|$)/ })).toBeDefined();
    expect(screen.queryByRole("menuitemradio", { name: /^Hidden model(,|$)/ })).toBeNull();

    fireEvent.click(await screen.findByRole("menuitemradio", { name: /^Model M2(,|$)/ }));
    expect(onChange).toHaveBeenCalledWith(expect.objectContaining({ provider: "test", model: "m2" }));
  });

  it("shows the retained typed value when the catalog is still loading and then lists choices", async () => {
    let resolveSnapshot!: (value: unknown) => void;
    const snapshot = new Promise(resolve => { resolveSnapshot = resolve; });
    mockPaseo.mockReturnValue({ providers: { snapshot: () => snapshot, subscribe: () => () => {}, listFeatures: async () => ({ features: [], error: null }) } });
    renderEditor(<MemberLaunchEditor value={{ provider: "kept", model: "saved" }} onChange={vi.fn()} cwd="/project" catalogOnly />);

    expect(rowText("role.provider")).toBe("kept");
    fireEvent.click(valueRow("role.provider"));
    expect(await screen.findByText("Loading…")).toBeDefined();

    resolveSnapshot({ entries: [{ provider: "kept", enabled: true, status: "ready", label: "Kept provider", models: [{ id: "saved", label: "Saved model", isSelectable: true }] }] });
    expect(await screen.findByRole("menuitemradio", { name: /^Kept provider(,|$)/ })).toBeDefined();
  });
});
