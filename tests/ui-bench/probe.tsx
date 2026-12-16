// Not a surface of the plugin: the SDK's settings controls inside an ordinary panel, to see whether they work there.
import { Modal, ScrollView, SettingsCard, SettingsRow, SettingsSelect } from "@getpaseo/plugin/client/ui";
import { useState } from "react";
import { Text, View } from "react-native";
import { InfoTip } from "../../client/InfoTip";
import { InfoTipHost } from "../../client/InfoTipHost";
import { Badge, Button, IconButton, MenuButton, MenuIconButton, Segmented } from "../../client/kit/controls";
import { Dialog } from "../../client/kit/Dialog";
import { Card as KitCard, Disclosure, EmptyState, Notice, Page, Row, Section, SwitchRow } from "../../client/kit/layout";
import type { MenuEntry } from "../../client/kit/Menu";
import { KitProvider } from "../../client/kit/theme";
import type { KitColors as TeamColors } from "../../client/kit/theme";

const options = (text: string) => text.split(",").map(label => ({ label, value: label }));
const models = options(Array.from({ length: 40 }, (_, index) => `claude-model-${index + 1} with a rather long name`).join(","));

function Card({ muted }: { muted: string }) {
  const [range, setRange] = useState("24 hours"), [role, setRole] = useState("Reviewer"), [model, setModel] = useState(models[2]!.value);
  return <View style={{ gap: 8 }}>
    <Text style={{ color: muted, fontSize: 12 }}>A card inside a panel</Text>
    <SettingsCard>
      <SettingsRow label="Member" hint="An ordinary row with a hint"><Text style={{ color: muted, fontSize: 13 }}>Backend Engineer</Text></SettingsRow>
      <SettingsSelect label="Message range" value={range} options={options("1 hour,24 hours,7 days,All")} onValueChange={setRange} />
      <SettingsSelect label="Role" hint="What this member may do" value={role} options={options("Release Lead,Developer,Reviewer,Documentation Writer,Security and Compliance Reviewer")} onValueChange={setRole} />
      <SettingsSelect label="Model" value={model} options={models} onValueChange={setModel} />
    </SettingsCard>
  </View>;
}
type Props = { theme: { colors: Record<string, string> } };
export function PanelProbe({ theme: { colors } }: Props) {
  return <ScrollView style={{ flex: 1, backgroundColor: colors.surface0 }} contentContainerStyle={{ padding: 16, gap: 16 }}>
    <Card muted={colors.foregroundMuted!} />
    <View style={{ padding: 18, borderRadius: 12, borderWidth: 1, borderColor: colors.border, backgroundColor: colors.surface1 }}><Text style={{ color: colors.foreground }}>A later card, which an open menu has to cover</Text></View>
  </ScrollView>;
}
export function ModalProbe({ theme: { colors } }: Props) {
  return <Modal title="Dialog of the SDK" open onOpenChange={() => {}}><Modal.Content><Card muted={colors.foregroundMuted!} /></Modal.Content></Modal>;
}

const nothing = () => {}, roles = ["Reviewer", "Backend Engineer", "Documentation Writer", "Search and Indexing Specialist"];
const actions: MenuEntry[] = [
  { id: "open", icon: "Settings", label: "Open swarm settings", onPress: nothing },
  { id: "export", icon: "Download", label: "Export the definition", detail: "Writes one file on this computer", onPress: nothing },
  { id: "kernel", icon: "Server", label: "Swarm kernel", disabled: "The kernel is not set up on this computer", onPress: nothing },
  { id: "delete", icon: "Trash2", label: "Delete swarm", danger: true, onPress: nothing },
];
/** The shared components of client/kit on one page, or in a dialog. */
export function KitProbe({ theme: { colors }, layout, dialog }: { theme: { colors: TeamColors }; layout: { compact: boolean }; dialog?: boolean }) {
  const [role, setRole] = useState(roles[0]!), [view, setView] = useState("cards"), [on, setOn] = useState(true), [off, setOff] = useState(false), [model, setModel] = useState("claude-model-3 with a rather long name");
  const modelEntries = models.map(({ value }) => ({ id: value, label: value, checked: value === model, onPress: () => setModel(value) }));
  const content = <>
    <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
      <Button kind="primary" icon="Plus" label="Primary" onPress={nothing} /><Button label="Secondary" onPress={nothing} /><Button kind="plain" label="Plain" onPress={nothing} /><Button kind="danger" label="Danger" onPress={nothing} />
      <Button label="Disabled" disabled onPress={nothing} /><Button kind="primary" label="Busy" busy onPress={nothing} /><IconButton icon="RotateCw" label="Reload" onPress={nothing} />
      <InfoTip label="Buttons" text="A tip of today on the same overlay host." colors={colors} />
    </View>
    <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}><Badge label="Idle 4" /><Badge tone="good" label="Working 3" /><Badge tone="warning" label="Awaiting 1" /><Badge tone="danger" label="Cannot work" /></View>
  </>;
  return <KitProvider colors={colors} compact={layout.compact}><InfoTipHost>
    <Page title="Components" subtitle="One sentence with the state" action={<MenuButton kind="primary" icon="Plus" label="New swarm" entries={actions.slice(0, 2)} />}>
      <Segmented label="View" value={view} onChange={setView} options={[{ value: "cards", label: "Cards" }, { value: "rows", label: "Rows" }, { value: "all", label: "All agents 8" }]} />
      <Notice tone="warning" title="billing-api" text="The swarm runtime binding could not be used." detail="/home/dev/projects/billing-api/.agents/.runtime/swarm.json" action={<Button label="Try again" onPress={nothing} />} />
      {!dialog && content}
      <Section title="Rows" count={3}><KitCard rows>
        <Row title="handbook" detail="/home/dev/projects/handbook" trailing={<Button label="Create swarm" onPress={nothing} />} />
        <Row title="A row that can be pressed" onPress={nothing} />
        <Row title="Model" trailing={<MenuButton label={model} menuLabel="Model" entries={modelEntries} />} />
        <SwitchRow label="Keep development records" hint="The files stay on disk." value={on} onValueChange={setOn} />
        <SwitchRow label="Also archive Workspace" value={off} onValueChange={setOff} />
        <Disclosure title="Configuration paths to delete" count={2}><Text style={{ color: colors.foreground, fontSize: 12, lineHeight: 16 }}>.agents/swarms/a.yaml</Text></Disclosure>
      </KitCard></Section>
      <EmptyState title="No swarms yet" text="A swarm is a group of agents that work on one project together." action={<Button label="Create swarm" onPress={nothing} />} />
      <Section title="A menu near the lower edge"><KitCard rows><Row title="Checkout release" detail="storefront" trailing={<MenuIconButton label="More actions" entries={actions} />} /></KitCard></Section>
    </Page>
    <Dialog title="A dialog" open={!!dialog} onClose={nothing} cancel="Cancel" action={{ kind: "danger", label: "Delete Checkout release", onPress: nothing }}>
      {content}
      <KitCard rows><Row title="Role" trailing={<MenuButton label={role} menuLabel="Role" entries={roles.map(id => ({ id, label: id, checked: id === role, onPress: () => setRole(id) }))} />} /><SwitchRow label="Keep development records" value={on} onValueChange={setOn} /></KitCard>
    </Dialog>
  </InfoTipHost></KitProvider>;
}
export const KitDialogProbe = (props: Parameters<typeof KitProbe>[0]) => <KitProbe {...props} dialog />;
