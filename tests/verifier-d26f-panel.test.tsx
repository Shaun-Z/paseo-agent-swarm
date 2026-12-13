// @vitest-environment jsdom
import { cleanup, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { mockRpc, mockSettings, renderClient, translate } from "./helpers/render-client";
import { KernelPanel } from "../client/KernelPanel";
import type { KernelState, SwitchCheck } from "../shared/kernel-rpc";

const p = (key: string, values?: Record<string, unknown>) => translate(`kernelPanel.${key}`, values);
const colors = new Proxy({}, { get: (_target, name) => `color-${String(name)}` });

afterEach(() => {
  cleanup();
});

describe("D2-6f KernelPanel hand-back messages", () => {
  it("lists hand-back messages with number, sender and recipient and offers no resend action", async () => {
    const rpcCalls: string[] = [];
    mockSettings.mockReset();
    mockRpc.mockImplementation(async (name: string) => {
      rpcCalls.push(name);
      if (name === "kernel.state") {
        return {
          available: true,
          charge: "paseo",
          enrolled: true,
          missing: [],
          supported: true,
          reloads: [],
          decisions: { items: [] },
          stranded: [],
          last: {
            to: "native",
            at: 7,
            state: "returned",
            messages: [
              { seq: 3, from: "lead", to: "dev", outcome: "not_sent" },
              { seq: 4, from: "dev", to: "lead", outcome: "uncertain" },
            ],
          },
        } satisfies KernelState & { available: true };
      }
      if (name === "kernel.check") {
        return { available: true, digest: "sha256:shown", reasons: [], waiting: [], sessions: [] } satisfies SwitchCheck;
      }
      throw new Error(`Unexpected RPC: ${name}`);
    });

    renderClient(
      <KernelPanel
        {...({
          workspaceId: "wks",
          theme: { colors },
          layout: { compact: false },
          navigation: { openAgent: () => {} },
        } as unknown as Parameters<typeof KernelPanel>[0])}
      />,
    );

    expect(await screen.findByText(p("last.message", { seq: 3, from: "lead", to: "dev", summary: "–" }))).toBeDefined();
    expect(screen.getByText(p("last.message", { seq: 4, from: "dev", to: "lead", summary: "–" }))).toBeDefined();
    expect(screen.queryByRole("button", { name: p("choice.send_again") })).toBeNull();
    expect(rpcCalls.every(name => name === "kernel.state" || name === "kernel.check")).toBe(true);
  });
});
