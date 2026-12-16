import type { RpcOutput } from "@getpaseo/plugin";
import { useTranslation } from "@getpaseo/plugin/client";
import { type ReactNode, useState } from "react";
import { Text, View } from "react-native";
import { buildMemberVisuals } from "../../shared/member-identity";
import type { KernelStop, researchReadRpc } from "../../shared/research-rpc";
import { messages } from "../i18n";
import { KernelStopNotice } from "../KernelStopNotice";
import { Button } from "../kit/controls";
import { Dialog } from "../kit/Dialog";
import { Card, Notice, Section } from "../kit/layout";
import { CardText, ExpandRow } from "../kit/rows";
import { type, useKit } from "../kit/theme";
import { MemberAvatar } from "../MemberAvatar";
import { CurrentMemberSettings, SettingsLine } from "../MemberSettings";

type Data = RpcOutput<typeof researchReadRpc>;

/** Members that other members started. They are not a part of the definition, so nothing here waits for Apply. */
export function GeneratedMembers({ data, providerIcons, tip, promote, remove, openAgent }: {
  data: Data; providerIcons: ReadonlyMap<string, string | undefined>; tip?: string; promote?: ReactNode;
  remove: { busy: boolean; error: unknown; kernel?: KernelStop; reset(): void; run(memberId: string): Promise<unknown> };
  openAgent?(agentId: string): void;
}) {
  const { t } = useTranslation(messages), { colors } = useKit();
  const [open, setOpen] = useState<string | null>(null), [asked, setAsked] = useState<string | null>(null);
  const members = data.generatedMembers ?? [], member = members.find(({ id }) => id === asked), close = () => setAsked(null);
  const visuals = buildMemberVisuals({ members, orchestratorMemberId: data.team?.orchestratorMemberId ?? "", colors: colors.raw, providerIcons });
  const plain = { ...colors.raw, foregroundMuted: colors.muted, statusWarning: colors.warning };
  return <Section title={t("generatedMembers.title")} count={members.length || undefined} tip={tip}>
    {promote}
    {members.length > 0 && <Card rows>{members.map(entry => {
      const name = entry.name ?? entry.id, { provider, model } = entry.launchSnapshot;
      return <ExpandRow key={entry.id} label={name} leading={<MemberAvatar visual={visuals.get(entry.id, name)} size={32} showOrchestratorRing={false} />} detail={`${entry.roleId} · ${provider} / ${model}`}
        open={open === entry.id} onPress={() => setOpen(open === entry.id ? null : entry.id)}>
        <CardText>
          <SettingsLine settings={entry.launchSnapshot} saved colors={plain} />
          <CurrentMemberSettings state={data.members.find(state => state.id === entry.id)} launchSnapshot={entry.launchSnapshot} colors={plain} />
          <View style={{ flexDirection: "row" }}><Button warns label={t("generatedMembers.remove")} accessibilityLabel={`${t("generatedMembers.remove")}: ${name}`} disabled={remove.busy} onPress={() => { remove.reset(); setAsked(entry.id); }} /></View>
        </CardText>
      </ExpandRow>;
    })}</Card>}
    {remove.kernel && <Card><KernelStopNotice stop={remove.kernel} colors={plain} onOpenAgent={openAgent} /></Card>}
    <Dialog title={t("generatedMembers.remove")} open={!!member} onClose={close} cancel={t("review.cancel")} cancelDisabled={remove.busy}
      action={member && { kind: "danger", label: t("generatedMembers.remove"), disabled: remove.busy, busy: remove.busy || undefined, onPress: () => { void remove.run(member.id).then(close, () => {}); } }}>
      <Text style={{ ...type.body, color: colors.text }}>{t("generatedMembers.confirmRemoval", { member: member?.name ?? member?.id ?? "" })}</Text>
      {!!remove.error && <Notice inCard tone="danger" text={`${t("generatedMembers.removeError")} ${String(remove.error)}`} />}
    </Dialog>
  </Section>;
}
