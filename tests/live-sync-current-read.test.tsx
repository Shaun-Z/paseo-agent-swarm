// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { act, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it } from "vitest";
import { mockComposers, mockPaseo, mockRpc, renderClient } from "./helpers/render-client";
import { currentLiveUpdates, PendingLiveSync } from "../client/LiveSettingsSync";
import { useResearch } from "../client/ResearchTeam";
import type { LiveUpdate } from "../shared/research-rpc";
import { deferred } from "./fixtures/async";

/** The same wiring as the dashboard and the editor: one shared read, and the updates it currently lists. */
function Panel() {
  const query = useResearch({ workspaceId: "wks" });
  return <PendingLiveSync workspaceId="wks" updates={currentLiveUpdates(query)} />;
}
const Host = ({ open }: { open: boolean }) => open ? <Panel /> : null;

const listing = (liveUpdate?: LiveUpdate) => ({ members: [{ id: "coder-a", ...(liveUpdate && { liveUpdate }) }] });
const pushes: string[] = [];

/** Open a panel that pushes an update once, then close it. Its read stays cached. */
async function openedOnce(agentId: string) {
  const update: LiveUpdate = { memberId: "coder-a", agentId, fingerprint: "fp", settings: { model: "alternative" } };
  let read: () => Promise<unknown> = async () => listing(update);
  let reads = 0;
  mockRpc.mockImplementation(async (name: string) => {
    if (name === "research.read") { reads++; return read(); }
    if (name === "research.live-sync") return { synced: true };
    throw new Error(`Unexpected RPC: ${name}`);
  });
  const view = renderClient(<Host open />);
  await waitFor(() => expect(pushes).toEqual(["alternative"]));
  // Confirming refreshes the read. Let it finish, so that the next mount starts from settled cached data.
  await waitFor(() => expect(view.queryClient.isFetching()).toBe(0));
  view.rerender(<Host open={false} />);
  const query = () => view.queryClient.getQueryState(["research", { workspaceId: "wks" }])!;
  expect(query().data).toEqual(listing(update));
  return { update, view, query, setRead: (next: typeof read) => { read = next; }, reads: () => reads };
}

describe("a reopened panel pushes live updates only from a read of its own", () => {
  beforeEach(() => {
    pushes.length = 0;
    mockPaseo.mockReturnValue({ agents: { subscribe: () => () => {} } });
    mockComposers.mockReturnValue([{ context: "agent", setModel: async (model: string) => { pushes.push(model); }, setMode: async () => {}, setThinking: async () => {} }]);
  });

  it("does not push a cached update that the server no longer lists", async () => {
    const x = await openedOnce("agent-dropped");
    const answer = deferred<unknown>();
    x.setRead(() => answer.promise);
    const before = x.reads();
    x.view.rerender(<Host open />);
    await waitFor(() => expect(x.reads()).toBe(before + 1));
    expect(pushes).toHaveLength(1);
    await act(async () => { answer.resolve(listing()); });
    await waitFor(() => expect(x.query().data).toEqual(listing()));
    expect(pushes).toHaveLength(1);
  });

  it("does not push a cached update after the refetch failed, and pushes it after a read succeeds", async () => {
    const x = await openedOnce("agent-failed");
    x.setRead(async () => { throw new Error("offline"); });
    x.view.rerender(<Host open />);
    await waitFor(() => expect(x.query().status).toBe("error"));
    expect(x.query().data).toEqual(listing(x.update));
    expect(pushes).toHaveLength(1);

    x.setRead(async () => listing(x.update));
    await act(() => x.view.queryClient.refetchQueries());
    await waitFor(() => expect(pushes).toHaveLength(2));
  });

  it("is how both the dashboard and the editor choose their updates", () => {
    for (const file of ["AgentDashboard.tsx", "ResearchTeam.tsx"]) {
      const source = readFileSync(resolve(__dirname, "../client", file), "utf8");
      expect(source.match(/<PendingLiveSync [^>]*updates=\{currentLiveUpdates\(query\)\}/g), file).toHaveLength(1);
      expect(source.match(/<PendingLiveSync /g), file).toHaveLength(1);
    }
  });
});
