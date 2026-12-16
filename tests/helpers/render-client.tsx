import type { ModalProps, ModalContentProps, SettingsRowProps, SettingsSelectProps } from "@getpaseo/plugin/client/ui";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render } from "@testing-library/react";
import type { ReactElement, ReactNode } from "react";
import { afterEach, vi } from "vitest";
import { en } from "../../shared/messages";

// jsdom checks presence and interaction. RN layout, including TASK-008's zero-height ScrollView, needs a host or browser.
const mocks = vi.hoisted(() => ({
  rpc: vi.fn<(name: string, input: unknown) => Promise<unknown>>(),
  paseo: vi.fn<() => unknown>(),
  copyText: vi.fn<(text: string) => Promise<void>>(),
  settings: vi.fn<() => unknown>(),
  toastShow: vi.fn<(message: string) => void>(),
  toastError: vi.fn<(message: string) => void>(),
  composers: vi.fn<() => unknown>(() => []),
}));
export const { rpc: mockRpc, paseo: mockPaseo, copyText: mockCopyText, settings: mockSettings, toastShow: mockToastShow, toastError: mockToastError, composers: mockComposers } = mocks;

function lookup(key: string): unknown {
  let value: unknown = en;
  for (const part of key.split(".")) {
    if (typeof value !== "object" || value === null || !Object.hasOwn(value, part)) return undefined;
    value = (value as Record<string, unknown>)[part];
  }
  return value;
}

export function translate(key: string, values: Record<string, unknown> = {}) {
  const plural = typeof values.count === "number" ? lookup(`${key}_${values.count === 1 ? "one" : "other"}`) : undefined;
  const message = plural ?? lookup(key);
  if (typeof message !== "string") throw new Error(`Missing English translation: ${key}`);
  return message.replace(/{{\s*(\w+)\s*}}/g, (placeholder, name: string) =>
    Object.hasOwn(values, name) ? String(values[name]) : placeholder);
}

vi.mock("@getpaseo/plugin/client", async () => {
  const { useState } = await import("react");
  return {
    defineTranslations: (value: Record<string, unknown>) => ({ ...value, message: translate }),
    useTranslation: () => ({ t: translate }),
    useRpc: ({ name }: { name: string }) => (input: unknown) => mocks.rpc(name, input),
    useComposers: () => mocks.composers(),
    usePaseo: mocks.paseo,
    useSettings: () => mocks.settings() ?? {
      status: "ready",
      values: {},
      revision: "1",
      saving: false,
      saveError: null,
      save: async () => true,
      reset: async () => true,
      reload: async () => {},
    },
    useTabState: (
      tab: { state?: unknown; setState?: (next: unknown) => void } | undefined,
      schema: { safeParse(value: unknown): { success: boolean; data?: unknown } } | undefined,
      initial: unknown,
    ) => {
      const [local, setLocal] = useState(initial);
      if (tab && typeof tab === "object" && "setState" in tab && typeof tab.setState === "function") {
        const parsed = schema?.safeParse?.(tab.state);
        return [parsed?.success ? parsed.data : initial, tab.setState];
      }
      return [local, setLocal];
    },
  };
});

vi.mock("@getpaseo/plugin/client/ui", async () => {
  const { ScrollView, Text, TextInput, View } = await import("react-native");
  return {
    Icon: () => null,
    Loading: () => null,
    Markdown: ({ children }: { children: ReactNode }) => <Text>{children}</Text>,
    SidebarRow: () => null,
    WorkspaceRowBadge: ({ label, accessibilityLabel }: { label?: string; accessibilityLabel?: string }) => (
      <View accessibilityLabel={accessibilityLabel}>{label ? <Text>{label}</Text> : null}</View>
    ),
    ScrollView,
    TextInput,
    Modal: Object.assign(
      ({ open, onOpenChange, title, children }: ModalProps) => open ? (
        <div role="dialog" aria-label={title}>
          <button type="button" data-testid="paseo-modal-close" aria-label="Close modal" onClick={() => onOpenChange(false)} />
          {children}
        </div>
      ) : null,
      { Content: ({ children }: ModalContentProps) => <View>{children}</View> },
    ),
    SettingsSection: ({ children }: { children: ReactNode }) => <View>{children}</View>,
    SettingsCard: ({ children }: { children: ReactNode }) => <View>{children}</View>,
    SettingsRow: ({ label, hint, error }: SettingsRowProps) => <View><Text>{label}</Text>{hint ? <Text>{hint}</Text> : null}{error ? <Text>{error}</Text> : null}</View>,
    SettingsSelect: ({ label, hint, error, value, options, onValueChange, disabled }: SettingsSelectProps) => <div>
      <select aria-label={label} value={value} disabled={disabled} onChange={event => onValueChange((event.currentTarget as unknown as { value: string }).value)}>
        {options.map(option => <option key={option.value} value={option.value}>{option.label}</option>)}
      </select>{hint ? <Text>{hint}</Text> : null}{error ? <Text>{error}</Text> : null}
    </div>,
    copyText: mocks.copyText,
    useToast: () => ({ show: mocks.toastShow, error: mocks.toastError }),
  };
});

const clients = new Set<QueryClient>();
afterEach(() => {
  cleanup();
  for (const client of clients) client.clear();
  clients.clear();
  mockRpc.mockReset();
  mockPaseo.mockReset();
  mockCopyText.mockReset();
  mockToastShow.mockReset();
  mockToastError.mockReset();
  mockComposers.mockReset();
  mockComposers.mockReturnValue([]);
});

export function renderClient(ui: ReactElement) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: Infinity }, mutations: { retry: false } } });
  clients.add(queryClient);
  return {
    ...render(ui, { wrapper: ({ children }) => <QueryClientProvider client={queryClient}>{children}</QueryClientProvider> }),
    queryClient,
  };
}
