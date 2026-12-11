// @vitest-environment jsdom
import { waitFor } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { mockComposers, mockRpc, mockToastShow, renderClient } from "./helpers/render-client";
import { PendingLiveSync } from "../client/LiveSettingsSync";
import type { LiveUpdate } from "../shared/research-rpc";

/** One member whose model change the server still records as unconfirmed. */
const update = (agentId: string, fingerprint = "fp-1"): LiveUpdate => ({
  memberId: "coder-a", agentId, fingerprint, settings: { model: "alternative" },
});

function composer() {
  return { context: "agent" as const, setModel: async () => {}, setMode: async () => {}, setThinking: async () => {} };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(next => { resolve = next; });
  return { promise, resolve };
}

const liveSyncCalls = () => mockRpc.mock.calls.filter(([name]) => name === "research.live-sync");

describe("TASK-069 D: the panel retries a pending update once per mount", () => {
  it("keeps one in-flight attempt per agent and fingerprint across mounted panels, and retries on a later mount", async () => {
    const pending = deferred<{ synced: boolean }>();
    mockRpc.mockImplementation(async (name: string) => {
      if (name === "research.live-sync") return pending.promise;
      throw new Error(`Unexpected RPC: ${name}`);
    });
    const client = composer();
    mockComposers.mockReturnValue([client]);
    const live = update("agent-a");

    const first = renderClient(<PendingLiveSync workspaceId="wks" updates={[live]} />);
    await waitFor(() => expect(liveSyncCalls()).toHaveLength(1));

    // A second panel mounting while the first attempt is in flight must not start another push.
    const second = renderClient(<PendingLiveSync workspaceId="wks" updates={[live]} />);
    await waitFor(() => expect(mockToastShow).not.toHaveBeenCalled());
    expect(liveSyncCalls()).toHaveLength(1);

    pending.resolve({ synced: true });
    await waitFor(() => expect(mockToastShow).not.toHaveBeenCalled());
    expect(liveSyncCalls()).toHaveLength(1);
    first.unmount();
    second.unmount();

    // The update is still pending server-side: a later mount tries once more.
    const third = renderClient(<PendingLiveSync workspaceId="wks" updates={[live]} />);
    await waitFor(() => expect(liveSyncCalls()).toHaveLength(2));
    third.unmount();
  });

  it("does not loop inside one mount after a failed confirmation, and warns for the next mount", async () => {
    mockRpc.mockImplementation(async (name: string) => {
      if (name === "research.live-sync") return { synced: false };
      throw new Error(`Unexpected RPC: ${name}`);
    });
    mockComposers.mockReturnValue([composer()]);
    const live = update("agent-b");

    const first = renderClient(<PendingLiveSync workspaceId="wks" updates={[live]} />);
    await waitFor(() => expect(liveSyncCalls()).toHaveLength(1));
    await waitFor(() => expect(mockToastShow).toHaveBeenCalledTimes(1));
    const message = String(mockToastShow.mock.calls[0]![0]);
    expect(message).toContain("coder-a");
    expect(message).toMatch(/retr(y|ies|ied)|again/i);

    // Give the mount time to misbehave: no second attempt, no repeated toast.
    await new Promise(resolve => setTimeout(resolve, 50));
    expect(liveSyncCalls()).toHaveLength(1);
    expect(mockToastShow).toHaveBeenCalledTimes(1);
    first.unmount();

    // A later mount is the retry point.
    const second = renderClient(<PendingLiveSync workspaceId="wks" updates={[live]} />);
    await waitFor(() => expect(liveSyncCalls()).toHaveLength(2));
    second.unmount();
  });

  it("pushes the model, mode and thinking of an update, without options", async () => {
    mockRpc.mockImplementation(async (name: string) => {
      if (name === "research.live-sync") return { synced: true };
      throw new Error(`Unexpected RPC: ${name}`);
    });
    const calls: string[] = [];
    mockComposers.mockReturnValue([{
      context: "agent" as const,
      setModel: async (model: string) => { calls.push(`model:${model}`); },
      setMode: async (mode: string) => { calls.push(`mode:${mode}`); },
      setThinking: async (thinking: string) => { calls.push(`thinking:${thinking}`); },
    }]);
    const live: LiveUpdate = { memberId: "coder-a", agentId: "agent-c", fingerprint: "fp-c",
      settings: { model: "alternative", modeId: "auto", thinkingOptionId: "high" } };

    const mounted = renderClient(<PendingLiveSync workspaceId="wks" updates={[live]} />);
    await waitFor(() => expect(liveSyncCalls()).toHaveLength(1));
    // Thinking belongs to its model, so the model is set first.
    expect(calls).toEqual(["model:alternative", "mode:auto", "thinking:high"]);
    const payload = liveSyncCalls()[0]![1] as Record<string, unknown>;
    expect(payload).toMatchObject({ workspaceId: "wks", memberId: "coder-a", agentId: "agent-c", fingerprint: "fp-c" });
    expect(payload).not.toHaveProperty("settings");
    expect(mockToastShow).not.toHaveBeenCalled();
    mounted.unmount();
  });
});
