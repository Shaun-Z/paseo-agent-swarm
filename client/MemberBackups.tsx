import { failureDue } from "../shared/backup-decision";
import type { RpcInput, RpcOutput } from "@getpaseo/plugin";
import { useRpc, useTranslation } from "@getpaseo/plugin/client";
import { useQueryClient } from "@tanstack/react-query";
import { useCallback, useRef, useState } from "react";
import { Text, View } from "react-native";
import type { MoveNews } from "../shared/needs-you";
import { researchBackupMoveRpc, type researchReadRpc } from "../shared/research-rpc";
import type { Member } from "../shared/research-team";
import { useDuration } from "./duration-text";
import { messages } from "./i18n";
import { Button } from "./kit/controls";
import { HintedButton } from "./kit/HintedButton";
import { Notice } from "./kit/layout";
import { space, type, useKit } from "./kit/theme";
import { invalidateTeamQueries } from "./team-cache";

type State = RpcOutput<typeof researchReadRpc>["members"][number];
type MoveMember = Pick<Member, "id" | "launchSnapshot" | "backup">;
type MoveRequest = RpcInput<typeof researchBackupMoveRpc>;
/** A move that the user started in this view. `agentId` is the session that the user saw then. */
type Move = { agentId: string; pending: boolean; answer?: RpcOutput<typeof researchBackupMoveRpc>; error?: string };

/** The launch that the member's session should have now. */
export const launchInUse = (member: Pick<Member, "launchSnapshot" | "backup">, state?: State) =>
  state?.onBackup && member.backup ? member.backup.launch : member.launchSnapshot;
const launchName = ({ provider, model, modeId }: Member["launchSnapshot"]) => `${provider} / ${model}${modeId ? ` · ${modeId}` : ""}`;

const nextMove = (member: MoveMember, state: State) => {
  const to = state.onBackup ? "primary" as const : "backup" as const;
  return { to, launch: to === "backup" && member.backup ? member.backup.launch : member.launchSnapshot };
};
export const canMove = (member: MoveMember, state: State | undefined, kernel: boolean) => !!member.backup && !!state?.agentId && !kernel && !state.moving;

/** The moves that the user starts, with their answers. "Needs you", the member dialog and the map show the same ones. */
export function useBackupMoves(workspaceId: string, kernel: boolean) {
  const request = useRpc(researchBackupMoveRpc);
  const cache = useQueryClient();
  const [moves, setMoves] = useState<ReadonlyMap<string, Move>>(new Map());
  const busy = useRef(new Set<string>());
  const put = (memberId: string, move?: Move) => setMoves(current => {
    const next = new Map(current);
    if (move) next.set(memberId, move); else next.delete(memberId);
    return next;
  });
  const start = async (member: MoveMember, state: State, confirmed = false) => {
    const { agentId } = state;
    if (!agentId || busy.current.has(member.id)) return;
    busy.current.add(member.id);
    put(member.id, { agentId, pending: true });
    // The session and the launch are those that the user sees now. If one of them is another one by then, the plugin refuses.
    const input: MoveRequest = { workspaceId, memberId: member.id, ...nextMove(member, state), agentId, ...(confirmed && { confirmed }) };
    try {
      const answer = await request(input);
      put(member.id, { agentId, pending: false, answer });
    } catch (error) {
      put(member.id, { agentId, pending: false, error: String(error) });
    } finally {
      busy.current.delete(member.id);
      void invalidateTeamQueries(cache);
    }
  };
  const newsOf = useCallback((memberId: string, agentId: string | null | undefined): MoveNews | undefined => {
    const move = moves.get(memberId);
    if (!move) return undefined;
    if (move.pending) return "running";
    if (move.answer?.status === "moved") return move.answer.unhandled ? "unhandled" : undefined;
    // A question or a refusal was about a session that the member no longer has.
    if (move.agentId !== agentId) return undefined;
    if (move.error !== undefined) return "failed";
    return move.answer?.status === "confirm" ? "asks" : kernel && move.answer?.status === "refused" && move.answer.reason === "kernel" ? undefined : "refused";
  }, [moves, kernel]);
  return { start, newsOf, moveOf: (memberId: string) => moves.get(memberId), dismiss: (memberId: string) => put(memberId) };
}
export type BackupMoves = ReturnType<typeof useBackupMoves>;

type Shared = { member: MoveMember; name: string; state: State; kernel: boolean };

/** Which launch the member uses, and what is known about the other one. */
export function BackupText({ member, state, kernel }: Omit<Shared, "name">) {
  const { t } = useTranslation(messages);
  const duration = useDuration(), { colors } = useKit();
  if (!member.backup) return null;
  const { onBackup, outage } = state;
  const primary = onBackup?.retryAfterMs === 0 ? t("backup.primaryReady")
    : !onBackup?.reason ? onBackup?.retryAfterMs !== undefined ? t("backup.primaryQuota", { duration: duration(onBackup.retryAfterMs) }) : undefined
    : onBackup.reason === "signed_out" || onBackup.reason === "runtime_lost" ? t("backup.primaryCheck", { reason: t(`outage.reason.${onBackup.reason}`) })
    : onBackup.retryAfterMs !== undefined ? t("backup.primaryLater", { reason: t(`outage.reason.${onBackup.reason}`), duration: duration(onBackup.retryAfterMs) })
    : t("backup.primaryUnknown", { reason: t(`outage.reason.${onBackup.reason}`) });
  // Only where the plugin would switch by itself otherwise.
  const waitsForPrimary = !kernel && !onBackup && !state.conditionsNotApplied && outage?.asked && failureDue({ reason: outage.reason, since: 0 }, member.backup.when, 0) !== undefined;
  const lines = [t(onBackup ? "backup.on" : "backup.available", { launch: launchName(member.backup.launch) }), primary, waitsForPrimary && t("backup.askedPrimary"),
    state.moving && t("backup.moving"), kernel && t("backup.refusal.kernel")].filter(line => !!line);
  return <>
    {lines.map(line => <Text key={String(line)} style={{ ...type.small, color: colors.muted }}>{line}</Text>)}
    {state.conditionsNotApplied && <Text style={{ ...type.small, color: colors.warning }}>{t("backup.notApplied")}</Text>}
  </>;
}

/** Moves the member to its other launch. */
export function BackupButton({ member, name, state, moves }: Omit<Shared, "kernel"> & { moves: BackupMoves }) {
  const { t } = useTranslation(messages);
  const { to, launch } = nextMove(member, state);
  return <HintedButton label={t(to === "backup" ? "backup.switch" : "backup.back")} subject={name} icon="ArrowLeftRight" disabled={moves.moveOf(member.id)?.pending}
    onPress={() => void moves.start(member, state)} hint={t("backup.moveHint", { launch: launchName(launch) })} />;
}

/** What the move answered: a question, a refusal, an error, or messages that nobody may have handled. */
export function MoveAnswer({ member, name, state, moves }: Omit<Shared, "kernel"> & { moves: BackupMoves }) {
  const { t } = useTranslation(messages);
  const duration = useDuration();
  const news = moves.newsOf(member.id, state.agentId), move = moves.moveOf(member.id), answer = move?.answer;
  if (!news || news === "running" || !move) return null;
  const dismiss = (label: string) => <Button label={label} accessibilityLabel={`${label}: ${name}`} onPress={() => moves.dismiss(member.id)} />;
  if (answer?.status === "confirm") return <Notice inCard tone="warning"
    text={(answer.reason ? t("backup.confirmOut", { provider: answer.provider, reason: t(`outage.reason.${answer.reason}`) })
      : t("backup.confirmLow", { provider: answer.provider, percent: answer.percentLeft ?? 0 })) + (answer.retryAfterMs ? ` ${t("outage.retry", { duration: duration(answer.retryAfterMs) })}` : "")}
    action={<View style={{ flexShrink: 1, flexDirection: "row", flexWrap: "wrap", gap: space.sm }}>
      <Button label={t("backup.confirm")} accessibilityLabel={`${t("backup.confirm")}: ${name}`} icon="ArrowLeftRight" onPress={() => void moves.start(member, state, true)} />
      {dismiss(t("review.cancel"))}
    </View>} />;
  const text = answer?.status === "refused" ? t(`backup.refusal.${answer.reason}`) : answer?.status === "moved" ? t("backup.unhandled", { count: answer.unhandled ?? 0 }) : move.error ?? "";
  return <Notice inCard tone={move.error === undefined ? "warning" : "danger"} text={text} action={dismiss(t("overview.dismiss"))} />;
}

/** The backup of one member in its details. */
export function BackupControl({ member, name, state, kernel, moves }: Shared & { moves: BackupMoves }) {
  if (!member.backup) return null;
  return <View testID={`member-backup-${member.id}`} style={{ gap: space.sm }}>
    <View style={{ gap: space.line }}><BackupText member={member} state={state} kernel={kernel} /></View>
    {canMove(member, state, kernel) && <View style={{ flexDirection: "row" }}><BackupButton member={member} name={name} state={state} moves={moves} /></View>}
    <MoveAnswer member={member} name={name} state={state} moves={moves} />
  </View>;
}
