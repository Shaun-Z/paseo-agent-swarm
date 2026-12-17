// @vitest-environment jsdom
import { fireEvent, screen, within } from "@testing-library/react";
import { Text, View } from "react-native";
import { expect, it } from "vitest";
// The helper registers the plugin/client mocks; import it before product components.
import { mockPaseo, mockRpc, translate } from "./helpers/render-client";
import { renderEditor } from "./helpers/editor";
import { teamFixture } from "./fixtures/research";
import { ResearchTeamEditor } from "../client/ResearchTeam";
import { Dialog } from "../client/kit/Dialog";
import { Card, OpenEntry, Section, SectionActions } from "../client/kit/layout";
import { KitProvider, radius } from "../client/kit/theme";

const colors = new Proxy({}, { get: () => "#808080" }), theme = { colors } as never, layout = { compact: false, width: 1000, height: 800 } as never;
const framed = (element: Element) => getComputedStyle(element as never).borderTopLeftRadius === `${radius.card}px`;
/** Every card around an element, the nearest first. */
const cards = (element: unknown) => { const found: Element[] = []; for (let at = (element as Element).parentElement; at; at = at.parentElement) if (framed(at)) found.push(at); return found; };

const parts = <>
  <Section title="Group"><Card rows><Text>one</Text><Text>two</Text></Card><Card rows more><Text>three</Text></Card><SectionActions><Text>act</Text></SectionActions></Section>
  <Card><Text>loose</Text></Card>
</>;
const show = (children: React.ReactNode) => renderEditor(<KitProvider colors={colors as never} compact={false}>{children}</KitProvider>);

it("draws the same parts as cards on a page, and without a frame of their own below an open entry", () => {
  show(<><View testID="page">{parts}</View><Card rows open={1}><Text>before</Text><OpenEntry head={<Text>Name</Text>}><View testID="entry">{parts}</View></OpenEntry><Text>after</Text></Card></>);
  const page = within(screen.getByTestId("page")), entry = within(screen.getByTestId("entry")), [card] = cards(screen.getByText("Name"));
  for (const text of ["one", "three", "loose"]) expect(cards(page.getByText(text)), text).toHaveLength(1);
  expect(new Set(["one", "three", "loose"].map(text => cards(page.getByText(text))[0])).size).toBe(3);
  expect(cards(page.getByText("act"))).toEqual([]);
  for (const text of ["Group", "one", "three", "act", "loose"]) expect(cards(entry.getByText(text)), text).toEqual([card]);
  for (const text of ["Name", "before", "after"]) expect(cards(screen.getByText(text)), text).toEqual([card]);
});

it("gives a dialog that belongs to an open entry its own cards", () => {
  show(<Card rows open={0}><OpenEntry head={<Text>Name</Text>}><Section title="Files"><Dialog title="Choose" open onClose={() => {}} cancel="Cancel"><Card><Text>inside</Text></Card></Dialog></Section></OpenEntry></Card>);
  const inside = cards(screen.getByText("inside"));
  expect(inside[0]).not.toBe(cards(screen.getByText("Name"))[0]);
  expect(inside[0]!.contains(screen.getByText("Name") as never)).toBe(false);
});

it("keeps the list one card while a member or a Role is open, with everything that belongs to it", async () => {
  const team = teamFixture();
  const coder = team.members[1];
  coder!.backup = { launch: { provider: "opencode", model: "flash" }, when: { failure: { usageLimitOver: "2h" }, quota: { remainingAtMost: 10 } } } as never;
  const role = team.roles.find(({ id }) => id === coder!.roleId)!;
  role.grants = [{ capability: "team.message" }];
  mockPaseo.mockReturnValue({ agents: { subscribe: () => () => {} }, providers: { snapshot: async () => ({ entries: [] }), subscribe: () => () => {}, listFeatures: async () => ({ features: [], error: null }) } });
  const state = { project: { id: "prj", name: "Demo", root: "/project" }, workspace: "research", file: ".agents/swarms/research.yaml", team, profiles: [], bindings: {}, identities: {}, errors: [],
    members: [{ id: coder!.id, agentId: "agent-x", status: "idle", pending: true, conditionsNotApplied: true, error: "Session lost." }] };
  mockRpc.mockImplementation(async name => name === "research.read" ? state : name === "research.create-draft.read" ? { state: null } : {});
  renderEditor(<ResearchTeamEditor target={{ workspaceId: "wks" }} theme={theme} layout={layout} />);
  const open = async (part: string, name: string) => {
    fireEvent.click(await screen.findByRole("tab", { name: new RegExp(`^${translate(part)}`) }));
    fireEvent.click(await screen.findByRole("button", { name: new RegExp(`^${name},`), expanded: false }));
    return cards(screen.getByRole("button", { name: `${translate("editor.done")}: ${name}` }));
  };
  const inCard = (card: Element | undefined, elements: unknown[]) => { for (const element of elements) expect(cards(element)).toEqual([card]); };
  const heading = (key: string) => screen.getByRole("heading", { name: translate(key) });

  const member = await open("research.members", coder!.name ?? coder!.id);
  expect(member).toHaveLength(1);
  inCard(member[0], [screen.getByRole("heading", { name: coder!.name ?? coder!.id }), screen.getByText("Session lost."), screen.getByText(translate("research.ui.pending")), screen.getByText(translate("backup.notApplied")),
    screen.getByLabelText(translate("editor.name")), heading("editor.runsOn"), heading("backup.title"), screen.getByRole("switch", { name: translate("backup.automatic") }), screen.getByText(translate("backup.handoff")),
    screen.getByRole("button", { name: translate("backup.remove") })]);
  // The other members stay rows of the same card. The Orchestrator is a setting of the swarm.
  const row = (name: string) => screen.getByRole("button", { name: new RegExp(`^${name},`), expanded: false });
  const others = team.members.filter(entry => entry !== coder);
  expect(others.length).toBeGreaterThan(1);
  inCard(member[0], others.map(entry => row(entry.name ?? entry.id)));
  expect(cards(screen.getByRole("button", { name: new RegExp(`^${translate("orchestrator")}, `), expanded: false }))).not.toContain(member[0]);
  expect(cards(screen.getByRole("button", { name: translate("research.addMember") }))).toEqual([]);

  // The settings lie on a ground of their own between the closed rows, and that ground holds nothing else.
  const ground = (element: unknown) => { for (let at = (element as Element).parentElement; at && at !== member[0]; at = at.parentElement) { const color = getComputedStyle(at as never).backgroundColor; if (color !== "rgba(0, 0, 0, 0)") return at; } };
  const settings = ground(screen.getByLabelText(translate("editor.name")));
  expect(settings).toBeDefined();
  expect(ground(screen.getByText(translate("backup.handoff")))).toBe(settings);
  for (const entry of others) expect(ground(row(entry.name ?? entry.id))).toBeUndefined();
  expect(ground(screen.getByRole("heading", { name: coder!.name ?? coder!.id }))).toBeUndefined();

  const opened = await open("research.roles", role.name ?? role.id);
  expect(opened).toHaveLength(1);
  inCard(opened[0], [screen.getByLabelText(translate("role.name")), heading("editor.promptFiles"), screen.getByRole("button", { name: `${translate("editor.chooseFiles")}: ${translate("editor.promptFiles")}` }), heading("permissions.title"),
    ...["swarm", "workspace"].map(group => heading(`permissions.groups.${group}`)), ...["swarm", "workspace"].map(group => screen.getByRole("button", { name: translate("editor.more", { name: translate(`permissions.groups.${group}`) }) })),
    screen.getByRole("switch", { name: translate("permissions.capabilities.shell.label") })]);
  // The groups are parts of Permissions, and their titles say so.
  const size = (key: string) => (heading(key) as unknown as { style: { fontSize: string } }).style.fontSize;
  expect(size("permissions.title")).toBe(size("editor.promptFiles"));
  for (const group of ["swarm", "workspace"]) expect(parseFloat(size(`permissions.groups.${group}`))).toBeLessThan(parseFloat(size("permissions.title")));
  expect(cards(screen.getByRole("button", { name: translate("review.addRole") }))).toEqual([]);
});
