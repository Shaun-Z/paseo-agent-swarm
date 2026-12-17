// @vitest-environment jsdom
import { fireEvent, screen, waitFor } from "@testing-library/react";
import { useState } from "react";
import { describe, expect, it } from "vitest";
// The helper registers the plugin/client mocks; import it before product components.
import { mockPaseo, mockRpc, translate } from "./helpers/render-client";
import { renderEditor } from "./helpers/editor";
import { MemberBackupEditor, newDraftBackup, type BackupIssue } from "../client/MemberBackupEditor";
import type { DraftMemberBackup } from "../shared/create-draft";

const primary = { provider: "test", model: "m", modeId: "ask" };

function setup(quotaProviders: string[] = [], byHand?: string[]) {
  mockPaseo.mockReturnValue({
    providers: {
      subscribe: () => () => {},
      snapshot: async () => ({ entries: [
        { provider: "test", enabled: true, status: "ready", modes: [{ id: "ask", label: "Ask" }], models: [{ id: "m", label: "M" }] },
        { provider: "other", enabled: true, status: "ready", modes: [{ id: "full", label: "Full", isUnattended: true }], models: [{ id: "m", label: "M" }] },
      ] }),
      listFeatures: async () => ({ provider: "x", requestId: "f", fetchedAt: "", error: null, features: [] }),
    },
  });
  const calls: string[] = [];
  mockRpc.mockImplementation(async name => {
    calls.push(name);
    return name === "research.backup.quota" ? { available: true, providers: quotaProviders, ...(byHand && { byHand }) } : {};
  });
  return calls;
}

function Harness({ initial, issues = [], seen }: { initial?: DraftMemberBackup; issues?: BackupIssue[]; seen: Array<DraftMemberBackup | undefined> }) {
  const [value, setValue] = useState(initial);
  return <MemberBackupEditor value={value} primary={primary} cwd="/project" issues={issues}
    onChange={next => { seen.push(next); setValue(next); }} />;
}

describe("backup launch editor (REQ-1e)", () => {
  it("adds a backup with the three failure conditions and no quota condition", async () => {
    setup();
    const seen: Array<DraftMemberBackup | undefined> = [];
    renderEditor(<Harness seen={seen} />);
    fireEvent.click(screen.getByLabelText(translate("backup.add")));
    expect(seen.at(-1)).toEqual(newDraftBackup());
    expect(newDraftBackup().when).toEqual({ failure: { usageLimitOver: "2h", signedOutAfter: "10m", runtimeLostAfter: "10m" } });
    expect(await screen.findByText(translate("backup.handoff"))).toBeTruthy();
    expect(screen.getByText(translate("backup.consent"))).toBeTruthy();
    expect(screen.getByText(translate("backup.noReading"))).toBeTruthy();
  });

  it("says that conditions do nothing until they are applied, and nothing without conditions", async () => {
    setup();
    const editor = (value: DraftMemberBackup) => <MemberBackupEditor value={value} primary={primary} cwd="/project" issues={[]} onChange={() => {}} notApplied />;
    const view = renderEditor(editor(newDraftBackup()));
    expect(await screen.findByText(translate("backup.notApplied"))).toBeTruthy();
    view.unmount();
    renderEditor(editor({ launch: { provider: "other", model: "m" } }));
    expect(await screen.findByText(translate("backup.noAutomatic"))).toBeTruthy();
    expect(screen.queryByText(translate("backup.notApplied"))).toBeNull();
  });

  it("warns when the backup's mode runs unattended and the primary's does not", async () => {
    setup();
    renderEditor(<Harness seen={[]} initial={{ launch: { provider: "other", model: "m", modeId: "full" } }} />);
    expect(await screen.findByText(translate("backup.allowsMore"))).toBeTruthy();
  });

  it("switches only by button when automatic switching is off", async () => {
    setup();
    const seen: Array<DraftMemberBackup | undefined> = [];
    renderEditor(<Harness seen={seen} initial={newDraftBackup()} />);
    fireEvent.click(screen.getByLabelText(translate("backup.automatic")));
    expect(seen.at(-1)).toEqual({ launch: { provider: "", model: "" } });
    expect(screen.getByText(translate("backup.noAutomatic"))).toBeTruthy();
    expect(screen.queryByText(translate("backup.consent"))).toBeNull();
  });

  it("says when remaining quota cannot be read for the primary's provider", async () => {
    const calls = setup(["claude"]);
    const seen: Array<DraftMemberBackup | undefined> = [];
    renderEditor(<Harness seen={seen} initial={newDraftBackup()} />);
    fireEvent.click(screen.getByLabelText(translate("backup.quota")));
    expect(seen.at(-1)!.when!.quota).toEqual({ remainingAtMost: 10 });
    expect(await screen.findByText(translate("backup.quotaUnavailable"))).toBeTruthy();
    expect(calls).toContain("research.backup.quota");
  });

  it("does not show the notice when the provider's quota can be read, and keeps the percent as typed", async () => {
    setup(["test"]);
    const seen: Array<DraftMemberBackup | undefined> = [];
    renderEditor(<Harness seen={seen} initial={{ launch: { provider: "other", model: "m" }, when: { quota: { remainingAtMost: 10 } } }} />);
    await waitFor(() => expect(mockRpc).toHaveBeenCalledWith("research.backup.quota", {}));
    const inputs = screen.getAllByLabelText(translate("backup.quota"));
    fireEvent.change(inputs.at(-1)!, { target: { value: "25" } });
    expect(seen.at(-1)!.when!.quota!.remainingAtMost).toBe("25");
    for (const typed of ["1.5", "-1", "2a5", ""]) {
      fireEvent.change(inputs.at(-1)!, { target: { value: typed } });
      expect(seen.at(-1)!.when!.quota!.remainingAtMost).toBe(typed);
      expect((inputs.at(-1) as unknown as { value: string }).value).toBe(typed);
    }
    expect(screen.queryByText(translate("backup.quotaUnavailable"))).toBeNull();
  });

  it.each([["that counts now", ["test"]], ["that does not count", []]])("says how long the condition works after a refresh by hand, for a reading %s", async (_what, providers) => {
    setup(providers, ["test"]);
    renderEditor(<Harness seen={[]} initial={{ launch: { provider: "other", model: "m" }, when: { quota: { remainingAtMost: 10 } } }} />);
    expect(await screen.findByText(translate("backup.quotaByHand"))).toBeTruthy();
    expect(screen.queryByText(translate("backup.quotaUnavailable"))).toBeNull();
  });

  it("shows validation errors in words", () => {
    setup();
    renderEditor(<Harness seen={[]} initial={newDraftBackup()} issues={[
      { path: ["launch"], params: { kind: "backupSameLaunch" } },
      { path: ["when", "failure", "usageLimitOver"], params: { kind: "backupDuration" } },
      { path: ["when", "quota", "remainingAtMost"] },
      { path: ["when"], params: { kind: "backupNoCondition" } },
    ]} />);
    for (const key of ["sameLaunch", "duration", "percent", "noCondition"]) expect(screen.getByText(translate(`backup.error.${key}`))).toBeTruthy();
  });
});

it("does not silently turn a fractional quota threshold into a different integer", async () => {
  setup(["test"]);
  const seen: Array<DraftMemberBackup | undefined> = [];
  renderEditor(<Harness seen={seen} initial={{ launch: { provider: "other", model: "m" }, when: { quota: { remainingAtMost: 10 } } }} />);
  await waitFor(() => expect(mockRpc).toHaveBeenCalledWith("research.backup.quota", {}));
  fireEvent.change(screen.getAllByLabelText(translate("backup.quota")).at(-1)!, { target: { value: "1.5" } });
  expect(seen.at(-1)?.when?.quota?.remainingAtMost).not.toBe(15);
});
