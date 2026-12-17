import type { RpcOutput } from "@getpaseo/plugin";
import { useTranslation } from "@getpaseo/plugin/client";
import { Text, View } from "react-native";
import type { MemberVisual } from "../../shared/member-identity";
import type { membersInNeed, Need } from "../../shared/needs-you";
import type { researchReadRpc } from "../../shared/research-rpc";
import type { Member } from "../../shared/research-team";
import { messages } from "../i18n";
import { Button } from "../kit/controls";
import { Card, Notice, Section } from "../kit/layout";
import { space, type, useKit } from "../kit/theme";
import { MemberAvatar } from "../MemberAvatar";
import { BackupButton, type BackupMoves, BackupText, canMove, MoveAnswer } from "../MemberBackups";
import { canTryAgain, TryAgainButton, useOutageText, useRelease } from "../MemberOutages";

export type MemberState = RpcOutput<typeof researchReadRpc>["members"][number];
type Row = ReturnType<typeof membersInNeed<Member>>[number];
export type NeedsYouProps = {
  workspaceId: string; rows: readonly Row[]; states: ReadonlyMap<string, MemberState>; moves: BackupMoves; kernel: boolean;
  nameOf(memberId: string): string; visualOf(memberId: string): MemberVisual;
  openChat?(agentId: string): void; openSettings?(): void;
};

/** Everybody who cannot go on without the user, with the steps that help. */
export function NeedsYou({ rows, ...shared }: NeedsYouProps) {
  const { t } = useTranslation(messages);
  // Above the list, so that an error stays with its row while other members come and go.
  const release = useRelease(shared.workspaceId);
  if (!rows.length) return null;
  return <View testID="needs-you"><Section title={t("overview.needsYou")} count={rows.length}>
    <Card rows>{rows.map(row => <NeedRow key={row.member.id} {...row} {...shared} release={release} />)}</Card>
  </Section></View>;
}

function NeedRow({ member, needs, states, moves, kernel, nameOf, visualOf, openChat, openSettings, release }: Row & Omit<NeedsYouProps, "rows" | "workspaceId"> & { release: ReturnType<typeof useRelease> }) {
  const { t } = useTranslation(messages);
  const { colors } = useKit(), outageText = useOutageText();
  const state = states.get(member.id), name = nameOf(member.id), outage = state?.outage;
  const moved = moves.newsOf(member.id, state?.agentId), outageInfo = outage && outageText(outage, name);
  const said: Record<Exclude<Need, "outage">, { title: string; detail?: string }> = {
    error: { title: t("overview.hasError", { member: name }), detail: state?.error || t("overview.errorHint") },
    asks: { title: t("overview.asks", { member: name }), detail: t("overview.asksHint") },
    attention: { title: t("overview.attention", { member: name }), detail: t("overview.attentionHint") },
    missing: { title: t("overview.missing", { member: name }), detail: t("overview.missingHint") },
    unavailable: { title: t("overview.attention", { member: name }), detail: t("overview.attentionHint") },
    primary: { title: t("overview.onBackup", { member: name }) },
    move: { title: t(moved === "asks" ? "overview.moveAsks" : moved === "unhandled" ? "overview.moveUnhandled" : "overview.moveFailed", { member: name }) },
    quota: { title: t("overview.quotaGap", { member: name }), detail: state?.quotaGap && t(`overview.quota.${state.quotaGap}`, { provider: member.launchSnapshot.provider }) },
  };
  const of = (need: Need) => need === "outage" ? outageInfo! : said[need];
  // A launch matters here only if the member stopped, works on its backup, or is being moved.
  const launches = state && member.backup && (outage || state.onBackup || state.moving || moved);
  const agentId = state?.agentId, tryAgain = canTryAgain(outage), move = launches && canMove(member, state, kernel);
  const settings = (needs.includes("missing") || needs.includes("quota")) && openSettings;
  const chat = agentId && openChat && (needs.some(need => need === "error" || need === "asks" || need === "attention" || need === "unavailable") || !tryAgain && !move && needs.some(need => need !== "quota"));
  return <View testID={`needs-you-${member.id}`} style={{ flexDirection: "row", gap: space.md, padding: space.lg }}>
    <MemberAvatar visual={visualOf(member.id)} size={32} showOrchestratorRing={false} />
    <View style={{ flex: 1, minWidth: 0, gap: space.sm }}>
      <View style={{ gap: space.line }}>
        <Text accessibilityRole="alert" style={{ ...type.strong, color: colors.text }}>{of(needs[0]!).title}</Text>
        {needs.map(need => of(need).detail).map((detail, index) => detail && <Text key={index} numberOfLines={5} selectable style={{ ...type.small, color: colors.muted }}>{detail}</Text>)}
        {outageInfo?.refused && <Text accessibilityRole="alert" style={{ ...type.small, color: colors.danger }}>{outageInfo.refused}</Text>}
        {outageInfo?.lastKnown && <Text style={{ ...type.small, color: colors.muted }}>{outageInfo.lastKnown}</Text>}
        {launches && <BackupText member={member} state={state} kernel={kernel} />}
      </View>
      {(tryAgain || move || settings || chat) && <View style={{ flexDirection: "row", flexWrap: "wrap", gap: space.sm }}>
        {tryAgain && outage && <TryAgainButton outage={outage} member={name} disabled={release.isPending} onPress={() => release.mutate(member.id)} />}
        {move && <BackupButton member={member} name={name} state={state} moves={moves} />}
        {settings && <Button label={t("research.ui.openConfiguration")} accessibilityLabel={`${t("research.ui.openConfiguration")}: ${name}`} onPress={settings} />}
        {chat && <Button label={t("research.constellation.openChat")} accessibilityLabel={`${t("research.constellation.openChat")}: ${name}`} onPress={() => openChat(agentId)} />}
      </View>}
      {state && <MoveAnswer member={member} name={name} state={state} moves={moves} />}
      {release.isError && release.variables === member.id && <Notice inCard tone="danger" text={String(release.error)} />}
    </View>
  </View>;
}
