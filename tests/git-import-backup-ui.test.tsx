// @vitest-environment jsdom
import { fireEvent, screen, waitFor } from "@testing-library/react";
import { expect, it } from "vitest";
// The helper registers the plugin/client mocks; import it before product components.
import { mockRpc, renderClient, translate } from "./helpers/render-client";
import { GitTeamImport } from "../client/GitTeamImport";
import { gitTeamChanges } from "../shared/git-team";
import { ResearchTeamSchema } from "../shared/research-team";
import { teamFixture } from "./fixtures/research";

const colors = new Proxy({}, { get: () => "#000000" });

it("selects a new member together with its backup and clears both with the member (REQ-1e)", async () => {
  const before = teamFixture();
  const incoming = ResearchTeamSchema.parse({ ...before, members: [...before.members, { id: "coder-c", roleId: "programmer",
    launchSnapshot: { provider: "test", model: "m" }, backup: { launch: { provider: "other", model: "m" } } }] });
  const changes = gitTeamChanges(before, incoming), imports: unknown[] = [];
  mockRpc.mockImplementation(async (name, input) => {
    if (name === "research.git.fetch") return { sourceId: "s", commit: "c", configFiles: ["team.yaml"] };
    if (name === "research.git.compare") return { planId: "p", commit: "c", configFile: "team.yaml", before, incoming, changes };
    if (name === "research.git.import") imports.push(input);
    return { file: "team.yaml", team: incoming, changedFiles: [] };
  });
  renderClient(<GitTeamImport target={{ workspaceId: "w" }} theme={{ colors } as never} onImported={async () => {}} onBusyChange={() => {}} />);
  fireEvent.click(screen.getByLabelText(translate("research.git.title")));
  fireEvent.change(screen.getByLabelText(translate("research.git.repository")), { target: { value: "https://example.com/team.git" } });
  fireEvent.click(screen.getByLabelText(translate("research.git.fetch")));
  fireEvent.click(await screen.findByLabelText(translate("research.git.compare")));
  await screen.findAllByRole("checkbox");
  const box = (field: string) => screen.getAllByRole("checkbox").find(entry => (entry as unknown as { getAttribute(name: string): string | null })
    .getAttribute("aria-label") === `${translate("research.git.member")} coder-c ${field}`)!;
  const count = (selected: number) => screen.getByText(translate("research.git.selected", { count: selected, total: 2 }));
  fireEvent.click(box("backup")); count(2);
  fireEvent.click(box("")); count(0);
  fireEvent.click(box("")); count(1);
  fireEvent.click(box("backup")); fireEvent.click(box("backup")); count(1);
  fireEvent.click(box("backup"));
  fireEvent.click(screen.getByLabelText(translate("research.git.importSelected")));
  await waitFor(() => expect(imports).toEqual([{ workspaceId: "w", planId: "p", selected: changes.map(change => change.id) }]));
});
