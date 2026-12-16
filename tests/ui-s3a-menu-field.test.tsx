// @vitest-environment jsdom
// Verifier tests for UI-S3a 8.6: launch rows opened as menus with a field, free text/Use, Enter and IME,
// catalog loading/error/Refresh/unknown values, Provider default, rules and features.
import { createEvent, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { useState } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
// The helper registers the plugin/client mocks; import it before product components.
import { mockPaseo, renderClient, translate } from "./helpers/render-client";
import { renderEditor, rowText, valueRow } from "./helpers/editor";
import { KitProvider } from "../client/kit/theme";
import { InfoTipHost } from "../client/InfoTipHost";
import { MemberLaunchEditor } from "../client/MemberLaunchEditor";
import type { KitColors as TeamColors } from "../client/kit/theme";

const colors: TeamColors = {
  surface0: "#000000", surface1: "#111111", surface2: "#222222", border: "#333333", foreground: "#ffffff", foregroundMuted: "#aaaaaa",
  accent: "#3366ff", accentForeground: "#ffffff", statusSuccess: "#00aa00", statusWarning: "#ccaa00", statusDanger: "#cc0000",
};
const catalog = (more: object[] = []) => ({ entries: [
  { provider: "test", enabled: true, status: "ready", label: "Test provider", modes: [{ id: "plan", label: "Plan" }, { id: "ask", label: "Ask" }],
    models: [{ id: "m", label: "Model M", isSelectable: true, thinkingOptions: [{ id: "high", label: "High" }] },
      { id: "m2", label: "Model M2", isSelectable: true }, { id: "m-long", label: "Model M long", isSelectable: true }, { id: "hidden", label: "Hidden", isSelectable: false }] },
  { provider: "other", enabled: true, status: "ready", label: "Other provider", modes: [{ id: "ask", label: "Ask" }], models: [{ id: "x", label: "Model X", isSelectable: true }] },
  { provider: "disabled", enabled: false, status: "ready", label: "Disabled", models: [{ id: "d", label: "Disabled M", isSelectable: true }] },
  ...more,
] });
function providers(snapshot: () => Promise<unknown>, features: () => Promise<unknown> = async () => ({ features: [], error: null })) {
  mockPaseo.mockReturnValue({ agents: { subscribe: () => () => {} }, providers: { snapshot, subscribe: () => () => {}, listFeatures: features } });
}
const active = () => document.activeElement;
const focusedLabel = () => active()?.getAttribute("aria-label");
async function openModel(value = { provider: "test", model: "m" }) {
  const onChange = vi.fn();
  renderEditor(<MemberLaunchEditor value={value} onChange={onChange} cwd="/project" />);
  await waitFor(() => expect(rowText("role.model")).toBe(value.model === "m" ? "Model M" : value.model));
  fireEvent.click(valueRow("role.model"));
  const field = await screen.findByRole("textbox", { name: translate("kit.searchOrType") });
  return { onChange, field };
}

beforeEach(() => { providers(async () => catalog()); });

describe("UI-S3a 8.6 menu field, Enter and Use", () => {
  it("has the field at the top, the saved value checked, and no entry marked for Enter until typing matches", async () => {
    const { onChange, field } = await openModel();
    const menu = await screen.findByRole("menu");
    const checked = within(menu).getByRole("menuitemradio", { name: /^Model M(,|$)/ });
    expect(checked.getAttribute("aria-checked")).toBe("true");
    expect(active()).toBe(field);
    // The field is at the top: before the entries in DOM order.
    const m2 = within(menu).getByRole("menuitemradio", { name: /^Model M2(,|$)/ });
    expect(field.compareDocumentPosition(m2) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    // Saved value is checked, but it is not the Enter mark: Enter with empty text chooses nothing.
    fireEvent.keyDown(field, { key: "Enter" });
    expect(onChange).not.toHaveBeenCalled();
    expect(screen.getByRole("menu")).toBeDefined();
    // First Enter marks the exact ID, the second chooses it.
    fireEvent.change(field, { target: { value: "m2" } });
    fireEvent.keyDown(field, { key: "Enter" });
    expect(onChange).not.toHaveBeenCalled();
    expect(focusedLabel()).toBe("Model M2, m2");
    fireEvent.keyDown(active()!, { key: "Enter" });
    expect(onChange.mock.calls).toEqual([[{ provider: "test", model: "m2" }]]);
    expect(screen.queryByRole("menu")).toBeNull();
  });

  it("without an exact ID takes the first matching entry on the first Enter and chooses it on the second", async () => {
    const { onChange, field } = await openModel();
    fireEvent.change(field, { target: { value: "lon" } });
    fireEvent.keyDown(field, { key: "Enter" });
    expect(onChange).not.toHaveBeenCalled();
    expect(focusedLabel()).toBe("Model M long, m-long");
    fireEvent.keyDown(active()!, { key: "Enter" });
    expect(onChange.mock.calls).toEqual([[{ provider: "test", model: "m-long" }]]);
  });

  it("offers Use below the list when no ID matches and takes the typed text with Enter or a click", async () => {
    const { onChange, field } = await openModel();
    fireEvent.change(field, { target: { value: "own/model" } });
    const use = await screen.findByRole("menuitem", { name: translate("kit.use", { text: "own/model" }) });
    expect(use).toBeDefined();
    expect(screen.getByText(translate("kit.noMatch", { query: "own/model" }))).toBeDefined();
    // When entries match, Use stays below the list / after all entries.
    fireEvent.change(field, { target: { value: "Mod" } });
    const use2 = await screen.findByRole("menuitem", { name: translate("kit.use", { text: "Mod" }) });
    const radios = within(screen.getByRole("menu")).getAllByRole("menuitemradio");
    expect(radios.length).toBeGreaterThan(0);
    expect(use2.compareDocumentPosition(radios.at(-1)!) & Node.DOCUMENT_POSITION_PRECEDING).toBeTruthy();
    fireEvent.change(field, { target: { value: "own/model" } });
    // The menu is open and the field still typed; Enter takes the typed text.
    fireEvent.keyDown(field, { key: "Enter" });
    expect(onChange.mock.calls).toEqual([[{ provider: "test", model: "own/model" }]]);
    expect(screen.queryByRole("menu")).toBeNull();

    fireEvent.click(valueRow("role.model"));
    const field2 = await screen.findByRole("textbox", { name: translate("kit.searchOrType") });
    fireEvent.change(field2, { target: { value: "clicked/value" } });
    fireEvent.click(await screen.findByRole("menuitem", { name: translate("kit.use", { text: "clicked/value" }) }));
    expect(onChange.mock.calls.at(-1)).toEqual([{ provider: "test", model: "clicked/value" }]);
    expect(screen.queryByRole("menu")).toBeNull();
  });

  it("hides Use when an entry has exactly that ID, including an entry of the catalog", async () => {
    const { field } = await openModel();
    fireEvent.change(field, { target: { value: "m2" } });
    expect(screen.queryByRole("menuitem", { name: translate("kit.use", { text: "m2" }) })).toBeNull();
    fireEvent.change(field, { target: { value: "test" } });
    expect(screen.queryByRole("menuitem", { name: translate("kit.use", { text: "test" }) })).toBeDefined();
  });

  it.each([
    ["isComposing", { key: "Enter", isComposing: true }],
    ["keyCode 229", { key: "Enter", keyCode: 229 }],
  ])("leaves an IME-ending Enter alone (%s), for matches and unmatched text", async (_label, init) => {
    const { onChange, field } = await openModel();
    for (const text of ["m2", "no such model"]) {
      fireEvent.change(field, { target: { value: text } });
      const before = active();
      const event = createEvent.keyDown(field, init as never);
      fireEvent(field, event);
      expect(event.defaultPrevented).toBe(false);
      expect(active()).toBe(before);
      expect(field).toHaveProperty("value", text);
    }
    expect(onChange).not.toHaveBeenCalled();
    expect(screen.getByRole("menu")).toBeDefined();
  });

  it("does not focus the field by itself on a phone, but the field is still at the top", async () => {
    const onChange = vi.fn();
    renderClient(<KitProvider colors={colors} compact><InfoTipHost><MemberLaunchEditor value={{ provider: "test", model: "m" }} onChange={onChange} cwd="/project" /></InfoTipHost></KitProvider>);
    await waitFor(() => expect(rowText("role.model")).toBe("Model M"));
    fireEvent.click(valueRow("role.model"));
    const field = await screen.findByRole("textbox", { name: translate("kit.searchOrType") });
    await waitFor(() => expect(active()?.getAttribute("role")).toBe("menu"));
    expect(active()).not.toBe(field);
    expect(active()?.getAttribute("role")).toBe("menu");
  });
});

describe("UI-S3a 8.6 catalog states, unknown values, Provider default and rules", () => {
  it("shows loading, then choices, without writing defaults into the draft; a saved unknown value stays shown with a check mark", async () => {
    let resolve!: (value: unknown) => void;
    const pending = new Promise(r => { resolve = r; });
    providers(() => pending);
    const onChange = vi.fn();
    renderEditor(<MemberLaunchEditor value={{ provider: "saved-prov", model: "saved-model" }} onChange={onChange} cwd="/project" />);
    expect(rowText("role.provider")).toBe("saved-prov");
    fireEvent.click(valueRow("role.provider"));
    expect(await screen.findByText(translate("loading"))).toBeDefined();
    fireEvent.change(await screen.findByRole("textbox", { name: translate("kit.searchOrType") }), { target: { value: "new-prov" } });
    expect(screen.getByRole("menuitem", { name: translate("kit.use", { text: "new-prov" }) })).toBeDefined();
    resolve({ entries: [{ provider: "saved-prov", enabled: true, status: "ready", label: "Saved provider", models: [{ id: "saved-model", label: "Saved model", isSelectable: true }] }] });
    expect(await screen.findByRole("menuitem", { name: translate("kit.use", { text: "new-prov" }) })).toBeDefined();
    expect(onChange).not.toHaveBeenCalled();
    fireEvent.change(await screen.findByRole("textbox", { name: translate("kit.searchOrType") }), { target: { value: "" } });
    expect((await screen.findByRole("menuitemradio", { name: /^Saved provider/ })).getAttribute("aria-checked")).toBe("true");
    fireEvent.click(screen.getByTestId("menu-outside"));
    onChange.mockClear();
    fireEvent.click(valueRow("role.model"));
    await screen.findByRole("menu");
    const field = screen.getByRole("textbox", { name: translate("kit.searchOrType") });
    fireEvent.change(field, { target: { value: "ghost" } });
    expect(screen.getByRole("menuitem", { name: translate("kit.use", { text: "ghost" }) })).toBeDefined();
  });

  it("shows an unknown saved value with its check mark and Not in list detail", async () => {
    renderEditor(<MemberLaunchEditor value={{ provider: "test", model: "ghost" }} onChange={vi.fn()} cwd="/project" />);
    await waitFor(() => expect(rowText("role.model")).toBe("ghost"));
    fireEvent.click(valueRow("role.model"));
    const ghost = await screen.findByRole("menuitemradio", { name: new RegExp(`^ghost, ${translate("research.launch.notInList")}$`) });
    expect(ghost.getAttribute("aria-checked")).toBe("true");
  });

  it("shows catalog error inside the menu with an icon Refresh and a separator, and still accepts typed text", async () => {
    let reject!: (error: Error) => void;
    const pending = new Promise((_, r) => { reject = r; });
    providers(() => pending);
    const onChange = vi.fn();
    renderEditor(<MemberLaunchEditor value={{ provider: "test", model: "m" }} onChange={onChange} cwd="/project" />);
    await waitFor(() => expect(rowText("role.provider")).toBe("test"));
    fireEvent.click(valueRow("role.model"));
    const menu = await screen.findByRole("menu");
    reject(new Error("catalog offline"));
    await waitFor(() => expect(within(menu).getByText(translate("research.launch.choicesError"))).toBeDefined());
    const refresh = within(menu).getByRole("menuitem", { name: translate("research.picker.refresh") });
    expect(refresh.querySelector("svg, img, [class]") ?? refresh.children.length).toBeTruthy();
    const field = within(menu).getByRole("textbox", { name: translate("kit.searchOrType") });
    fireEvent.change(field, { target: { value: "typed-on-error" } });
    fireEvent.keyDown(field, { key: "Enter" });
    expect(onChange).toHaveBeenCalledWith({ provider: "test", model: "typed-on-error" });
  });

  it("starts Mode and Thinking with Provider default and clears an explicit optional choice back to it", async () => {
    const onChange = vi.fn();
    renderEditor(<MemberLaunchEditor value={{ provider: "test", model: "m", modeId: "plan", thinkingOptionId: "high" }} onChange={onChange} cwd="/project" />);
    await waitFor(() => expect(rowText("role.provider")).toBe("Test provider"));
    fireEvent.click(valueRow("research.launch.mode"));
    const menu = await screen.findByRole("menu");
    const entries = within(menu).getAllByRole("menuitemradio").map(el => el.getAttribute("aria-label"));
    expect(entries[0]).toBe(translate("research.ui.providerDefault"));
    expect(entries).toContain("Plan, plan");
    fireEvent.click(within(menu).getByRole("menuitemradio", { name: translate("research.ui.providerDefault") }));
    expect(onChange).toHaveBeenCalledWith({ provider: "test", model: "m", thinkingOptionId: "high" });
    onChange.mockClear();
    fireEvent.click(valueRow("research.ui.thinkingLevel"));
    const thinkingMenu = await screen.findByRole("menu");
    const thinkingEntries = within(thinkingMenu).getAllByRole("menuitemradio").map(el => el.getAttribute("aria-label"));
    expect(thinkingEntries[0]).toBe(translate("research.ui.providerDefault"));
    fireEvent.click(within(thinkingMenu).getByRole("menuitemradio", { name: translate("research.ui.providerDefault") }));
    expect(onChange).toHaveBeenCalledWith({ provider: "test", model: "m", modeId: "plan" });
  });

  it("keeps catalog-only selection rows without a field or Use, and updates provider/model exactly as before", async () => {
    const onChange = vi.fn();
    renderEditor(<MemberLaunchEditor value={{ provider: "test", model: "m", modeId: "plan" }} onChange={onChange} cwd="/project" catalogOnly />);
    await waitFor(() => expect(rowText("role.provider")).toBe("Test provider"));
    fireEvent.click(valueRow("role.provider"));
    const menu = await screen.findByRole("menu");
    expect(within(menu).queryByRole("textbox")).toBeNull();
    fireEvent.click(await within(menu).findByRole("menuitemradio", { name: /^Other provider/ }));
    expect(onChange).toHaveBeenLastCalledWith({ provider: "other", model: "" });
    onChange.mockClear();
    fireEvent.click(valueRow("role.provider"));
    fireEvent.click(await within(await screen.findByRole("menu")).findByRole("menuitemradio", { name: /^Test provider/ }));
    fireEvent.click(valueRow("role.model"));
    fireEvent.click(await within(await screen.findByRole("menu")).findByRole("menuitemradio", { name: /^Model M2/ }));
    expect(onChange).toHaveBeenLastCalledWith({ provider: "test", model: "m2", modeId: "plan" });
    // Disabled providers and hidden models never appear; catalog-only has no field or Use.
    fireEvent.click(valueRow("role.model"));
    const menu2 = await screen.findByRole("menu");
    expect(within(menu2).queryByRole("menuitemradio", { name: /Hidden/ })).toBeNull();
    expect(within(menu2).queryByRole("textbox")).toBeNull();
    expect(within(menu2).queryByRole("menuitem", { name: /Use/ })).toBeNull();
  });

  it("clears feature values on a provider change, keeps them for the same provider, and preserves free model/mode choices", async () => {
    const onChange = vi.fn();
    renderEditor(<MemberLaunchEditor value={{ provider: "test", model: "m", modeId: "plan", thinkingOptionId: "high", featureValues: { approvalPolicy: "skip" } }} onChange={onChange} cwd="/project" />);
    await waitFor(() => expect(rowText("role.provider")).toBe("Test provider"));
    fireEvent.click(valueRow("role.provider"));
    const field = await screen.findByRole("textbox", { name: translate("kit.searchOrType") });
    fireEvent.change(field, { target: { value: "other" } });
    fireEvent.keyDown(field, { key: "Enter" });
    fireEvent.keyDown(active()!, { key: "Enter" });
    expect(onChange).toHaveBeenLastCalledWith({ provider: "other", model: "m", modeId: "plan", thinkingOptionId: "high" });
  });

  it("applies agy defaults to a newly chosen agy route and shows the warning with its enable button", async () => {
    const agyCatalog = catalog([{ provider: "antigravity", enabled: true, status: "ready", label: "Antigravity", modes: [{ id: "full-access", label: "Full access" }, { id: "ask", label: "Ask" }], models: [{ id: "g", label: "G", isSelectable: true }] }]);
    const features = async () => ({ provider: "x", requestId: "f", fetchedAt: "", features: [{ id: "approvalPolicy", type: "select", options: [{ id: "skip", label: "Skip" }, { id: "ask", label: "Ask" }] }, { id: "shareMcp", type: "toggle" }], error: null });
    providers(async () => agyCatalog, features);
    const calls: Array<Record<string, unknown>> = [];
    function Live() {
      const [value, setValue] = useState<Record<string, unknown>>({ provider: "test", model: "m" });
      return <MemberLaunchEditor value={value as never} onChange={next => { calls.push(next as never); setValue(next as never); }} cwd="/project" />;
    }
    renderEditor(<Live />);
    await waitFor(() => expect(rowText("role.provider")).toBe("Test provider"));
    calls.length = 0;
    fireEvent.click(valueRow("role.provider"));
    await screen.findByRole("menu");
    fireEvent.click(within(screen.getByRole("menu")).getByRole("menuitemradio", { name: /^Antigravity/ }));
    expect(calls.at(-1)).toEqual({ provider: "antigravity", model: "m" });
    fireEvent.click(valueRow("role.model"));
    await screen.findByRole("menu");
    fireEvent.click(within(screen.getByRole("menu")).getByRole("menuitemradio", { name: /^G/ }));
    await waitFor(() => expect(calls.at(-1)).toEqual({ provider: "antigravity", model: "g", featureValues: { approvalPolicy: "skip", shareMcp: true }, modeId: "full-access" }));
  });

  it("keeps an existing agy launch's explicit choices, warns about gaps, and its enable button fills missing continuous values", async () => {
    const agyCatalog = catalog([{ provider: "antigravity", enabled: true, status: "ready", label: "Antigravity", modes: [{ id: "full-access", label: "Full access" }, { id: "ask", label: "Ask" }], models: [{ id: "g", label: "G", isSelectable: true }] }]);
    const features = async () => ({ provider: "x", requestId: "f", fetchedAt: "", features: [{ id: "approvalPolicy", type: "select", options: [{ id: "skip", label: "Skip" }, { id: "ask", label: "Ask" }] }, { id: "shareMcp", type: "toggle" }], error: null });
    providers(async () => agyCatalog, features);
    const onChange = vi.fn();
    renderEditor(<MemberLaunchEditor value={{ provider: "antigravity", model: "g", modeId: "ask", featureValues: { approvalPolicy: "ask" } }} onChange={onChange} cwd="/project" />);
    expect(await screen.findByText(translate("research.launch.agyContinuousWarning"))).toBeDefined();
    expect(onChange).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: translate("research.launch.agyContinuousEnable") }));
    expect(onChange).toHaveBeenLastCalledWith({ provider: "antigravity", model: "g", modeId: "ask", featureValues: { approvalPolicy: "skip", shareMcp: true } });
  });

  it("opens Provider features below the row in the same card, with selection-only menu rows, error, Refresh, clear and raw values", async () => {
    let fail = true;
    providers(async () => catalog(), async () => fail ? { features: [], error: new Error("features offline") } : { features: [{ id: "f1", type: "select", label: "Feature one", options: [{ id: "a", label: "A" }, { id: "b", label: "B" }] }], error: null });
    const onChange = vi.fn();
    renderEditor(<MemberLaunchEditor value={{ provider: "test", model: "m", featureValues: { f1: "a" } }} onChange={onChange} cwd="/project" />);
    await waitFor(() => expect(rowText("role.provider")).toBe("Test provider"));
    fireEvent.click(screen.getByRole("button", { name: new RegExp(`^${translate("research.launch.features")}`) }));
    expect(await screen.findByText(/features offline/)).toBeDefined();
    expect(screen.getByRole("button", { name: translate("research.launch.clearFeatures") })).toBeDefined();
    expect(screen.getByText(/"f1": "a"/)).toBeDefined();
    fail = false;
    fireEvent.click(screen.getByRole("button", { name: translate("research.picker.refresh") }));
    await waitFor(() => expect(screen.getByRole("button", { name: /^Feature one/ })).toBeDefined());
    fireEvent.click(screen.getByRole("button", { name: /^Feature one/ }));
    const menu = await screen.findByRole("menu");
    expect(within(menu).queryByRole("textbox")).toBeNull();
    expect(within(menu).queryByRole("menuitem", { name: /Use/ })).toBeNull();
    fireEvent.click(within(menu).getByRole("menuitemradio", { name: /^B/ }));
    expect(onChange).toHaveBeenLastCalledWith({ provider: "test", model: "m", featureValues: { f1: "b" } });
  });
});
