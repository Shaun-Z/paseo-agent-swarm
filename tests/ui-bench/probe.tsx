// Not a surface of the plugin: the SDK's settings controls inside an ordinary panel, to see whether they work there.
import { Modal, ScrollView, SettingsCard, SettingsRow, SettingsSelect } from "@getpaseo/plugin/client/ui";
import { useState } from "react";
import { Text, View } from "react-native";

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
