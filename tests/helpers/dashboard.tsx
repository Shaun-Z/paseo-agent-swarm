import { fireEvent, screen, within } from "@testing-library/react";
import { type ComponentProps, useRef } from "react";
import { NeedsYou, type MemberState } from "../../client/dashboard/NeedsYou";
import { InfoTipHost } from "../../client/InfoTipHost";
import { KitProvider } from "../../client/kit/theme";
import { BackupControl, useBackupMoves } from "../../client/MemberBackups";
import { type MapPlaces, MemberConstellation } from "../../client/MemberConstellation";
import type { KitColors as TeamColors } from "../../client/kit/theme";
import { en } from "../../shared/messages";
import { membersInNeed } from "../../shared/needs-you";
import type { Member } from "../../shared/research-team";

const button = (name: string | RegExp) => screen.findByRole("button", { name });
/** The map is a window of its own. */
export const openMap = async () => { fireEvent.click(await button(en.overview.openMap)); return screen.findByTestId("constellation-viewport"); };
export const closeMap = async () => { fireEvent.click(await button(en.research.constellation.close)); };
/** Opens the details of a member from its card. */
export const openMember = async (id: string) => { fireEvent.click(await screen.findByTestId(`member-card-${id}`)); return screen.findByTestId("member-dialog"); };
/** The time of the messages, chosen in the menu of the Messages section. */
export const chooseRange = async (range: "1h" | "24h" | "7d" | "all") => {
  fireEvent.click(await button(/^Message time range: /));
  fireEvent.click(await screen.findByRole("menuitemradio", { name: en.research.messageRange[range] }));
};
/** The same choice inside the map. */
export const chooseMapRange = (range: "1h" | "24h" | "7d" | "all") => { fireEvent.click(screen.getByRole("tab", { name: en.research.messageRange[range] })); };

/** The Messages section. The card of a member repeats the newest message to it, so a search over the whole page finds that twice. */
export const inMessages = () => within(screen.getByTestId("swarm-messages"));

type MapProps = ComponentProps<typeof MemberConstellation>;
export function MapUnderTest({ colors, ...props }: Omit<MapProps, "needsYou" | "places" | "onClose"> & Partial<Pick<MapProps, "needsYou" | "places" | "onClose">> & { colors: TeamColors }) {
  const places = useRef<MapPlaces | undefined>(undefined);
  return <KitProvider colors={colors} compact={false}><MemberConstellation needsYou={new Set()} places={places} onClose={() => {}} {...props} /></KitProvider>;
}

const palette: TeamColors = {
  surface0: "#000000", surface1: "#111111", surface2: "#222222", border: "#333333", foreground: "#ffffff", foregroundMuted: "#aaaaaa",
  accent: "#3366ff", accentForeground: "#ffffff", statusSuccess: "#00aa00", statusWarning: "#ccaa00", statusDanger: "#cc0000",
};
type Opens = Partial<Pick<ComponentProps<typeof NeedsYou>, "openChat" | "openSettings">>;
/** "Needs you" as the dashboard builds it. A member that needs nobody shows its backup as the member dialog does. */
export function ShowNeedsYou({ states, members, kernel = false, ...open }: { states: readonly MemberState[]; members?: readonly Member[]; kernel?: boolean } & Opens) {
  return <KitProvider colors={palette} compact={false}><InfoTipHost><Rows {...open} states={states} kernel={kernel}
    members={members ?? states.map(({ id }) => ({ id, name: id, roleId: "r", launchSnapshot: { provider: "claude", model: "opus" } }) as Member)} /></InfoTipHost></KitProvider>;
}
function Rows({ states, members, kernel, ...open }: { states: readonly MemberState[]; members: readonly Member[]; kernel: boolean } & Opens) {
  const moves = useBackupMoves("wks", kernel), byId = new Map(states.map(state => [state.id, state])), nameOf = (id: string) => id.toUpperCase();
  const rows = membersInNeed(members, byId, id => moves.newsOf(id, byId.get(id)?.agentId));
  return <>
    <NeedsYou {...open} workspaceId="wks" rows={rows} states={byId} moves={moves} kernel={kernel} nameOf={nameOf}
      visualOf={id => ({ id, name: id, isUser: false, isOrchestrator: false, monogram: "A", avatarBg: "#333333", avatarFg: "#ffffff", nameColor: "#ffffff" }) as never} />
    {members.filter(member => !rows.some(row => row.member.id === member.id)).map(member => <BackupControl key={member.id} member={member} name={nameOf(member.id)} state={byId.get(member.id)!} kernel={kernel} moves={moves} />)}
  </>;
}
