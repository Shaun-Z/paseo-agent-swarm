// @vitest-environment jsdom
import { fireEvent, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
// The helper registers the plugin/client mocks; import it before product components.
import { mockPaseo, mockSettings, renderClient } from "./helpers/render-client";
import { ProviderErrorsSettings } from "../client/ProviderErrorsSettings";
import { en } from "../shared/messages";

const save = vi.fn(async (_values: unknown, _revision: string) => true);
const entry = (provider: string, label?: string) => ({ provider, label, enabled: true, status: "ready" });
const show = (settings: object, providers: object[] = [entry("claude", "Claude"), entry("antigravity-cli"), entry("claude-work", "Claude work"), entry("pi"), entry("omp")]) => {
  mockPaseo.mockReturnValue({ providers: { snapshot: async () => ({ entries: providers }) } });
  mockSettings.mockReturnValue({ status: "ready", values: { sameAs: {} }, revision: "r1", saving: false, saveError: null, save, ...settings });
  renderClient(<ProviderErrorsSettings {...({ theme: { colors: new Proxy({}, { get: (_target, name) => `color-${String(name)}` }) }, layout: { compact: false } } as unknown as Parameters<typeof ProviderErrorsSettings>[0])} />);
};
const select = async (provider: string) => await screen.findByLabelText(provider) as unknown as { value: string };
beforeEach(() => { save.mockClear(); });
afterEach(() => { mockSettings.mockReset(); });

it("asks only about providers that the plugin does not know, and saves the choice beside the others", async () => {
  show({ values: { sameAs: { omp: "codex" } } });
  expect((await select("Claude work (claude-work)")).value).toBe("");
  expect((await select("omp")).value).toBe("codex");
  expect(screen.getAllByRole("combobox")).toHaveLength(2);
  fireEvent.change(await select("Claude work (claude-work)") as never, { target: { value: "claude" } });
  expect(save).toHaveBeenLastCalledWith({ sameAs: { omp: "codex", "claude-work": "claude" } }, "r1");
  fireEvent.change(await select("omp") as never, { target: { value: "" } });
  expect(save).toHaveBeenLastCalledWith({ sameAs: {} }, "r1");
});

it("offers Pi as a choice, and shows no choice saved for a provider that the plugin knows by now", async () => {
  show({ values: { sameAs: { pi: "codex" } } });
  expect(screen.queryByLabelText("pi")).toBeNull();
  fireEvent.change(await select("omp") as never, { target: { value: "pi" } });
  expect(save).toHaveBeenLastCalledWith({ sameAs: { pi: "codex", omp: "pi" } }, "r1");
});

it("keeps the choice of a provider that is not on the host now", async () => {
  show({ values: { sameAs: { gone: "claude" } } }, [entry("claude")]);
  expect((await select("gone")).value).toBe("claude");
  expect(screen.getByText(en.providerErrors.missing)).toBeTruthy();
});

it("says when there is nothing to set, and when something cannot be read or saved", async () => {
  show({}, [entry("claude"), entry("codex"), entry("opencode"), entry("agy"), entry("pi")]);
  await waitFor(() => expect(screen.getByText(en.providerErrors.empty)).toBeTruthy());
  show({ status: "invalid", values: undefined, error: "x" });
  await waitFor(() => expect(screen.getByText(en.providerErrors.invalid)).toBeTruthy());
  fireEvent.change(await select("omp") as never, { target: { value: "codex" } });
  expect(save).toHaveBeenLastCalledWith({ sameAs: { omp: "codex" } }, "r1");
  show({ status: "error", values: undefined, error: "x" });
  await waitFor(() => expect(screen.getByText(en.providerErrors.loadFailed)).toBeTruthy());
  show({ saveError: "x" });
  await waitFor(() => expect(screen.getByText(en.providerErrors.saveFailed)).toBeTruthy());
});
