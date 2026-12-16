import { View } from "react-native";
import { behaviourDifferences, type SwitchCheck } from "../../shared/kernel-rpc";
import { Dialog } from "../kit/Dialog";
import { Card, Notice, Section, SwitchRow } from "../kit/layout";
import { space } from "../kit/theme";
import { Line, MessageLines, useTexts } from "./parts";

type Question = { open: boolean; busy: boolean; onClose(): void };

/** The questions before a switch. It shows one check, and the caller sends the digest of exactly that one. */
export function AskSwitch({ found, stale, open, busy, endBackgroundWork, onEndBackgroundWork, giveUp, onGiveUp, onClose, onConfirm }: Question & {
  found: SwitchCheck; /** The check is being read again, so nobody can agree to it now. */ stale: boolean; endBackgroundWork: boolean; onEndBackgroundWork(value: boolean): void; giveUp: boolean; onGiveUp(value: boolean): void; onConfirm(): void;
}) {
  const { t } = useTexts();
  const unknown = found.sessions.filter(session => session.backgroundWork === undefined), working = found.sessions.filter(session => session.backgroundWork);
  const out = found.waiting.filter(message => message.out), waiting = found.waiting.filter(message => !message.out);
  return <Dialog long open={open} title={t("kernelPanel.ask.switch")} cancel={t("kernelPanel.button.cancel")} cancelDisabled={busy} onClose={onClose}
    action={{ label: t("kernelPanel.button.switch"), disabled: busy || stale || (out.length > 0 && !giveUp), onPress: onConfirm }}
    note={out.length > 0 && !giveUp ? <Line tone="warning">{t("kernelPanel.ask.giveUpFirst")}</Line> : undefined}>
    <Section title={t("kernelPanel.ask.now")}><Card><Line>{t("kernelPanel.ask.switchText")}</Line></Card></Section>
    {out.length > 0 && <Section title={t("kernelPanel.ask.outTitle")}><Card flush>
      <View style={{ gap: space.sm, padding: space.lg, paddingBottom: space.sm }}>
        <Notice inCard standing tone="warning" text={t("kernelPanel.ask.out", { count: out.length })} />
        <MessageLines items={out} />
      </View>
      <SwitchRow label={t("kernelPanel.ask.giveUp")} value={giveUp} onValueChange={onGiveUp} disabled={busy} />
    </Card></Section>}
    {waiting.length > 0 && <Section title={t("kernelPanel.ask.waitingTitle")}><Card>
      <Line>{t("kernelPanel.ask.waiting", { count: waiting.length })}</Line>
      <MessageLines items={waiting} />
    </Card></Section>}
    <Section title={t("kernelPanel.ask.backgroundTitle")}><Card flush>
      {(working.length > 0 || unknown.length > 0) && <View style={{ gap: space.sm, padding: space.lg, paddingBottom: space.sm }}>
        {working.map(({ memberId, backgroundWork }) => <Line key={memberId}>{t("kernelPanel.ask.background", { member: memberId, count: backgroundWork! })}</Line>)}
        {unknown.length > 0 && <Line>{t("kernelPanel.ask.backgroundUnknown", { members: unknown.map(session => session.memberId).join(", ") })}</Line>}
      </View>}
      <SwitchRow label={t("kernelPanel.ask.endBackground")} hint={t("kernelPanel.ask.endBackgroundHint")} value={endBackgroundWork} onValueChange={onEndBackgroundWork} disabled={busy} />
    </Card></Section>
    <Section title={t("kernelPanel.ask.differencesTitle")}><Card>
      <Line>{t("kernelPanel.ask.differences")}</Line>
      {behaviourDifferences.map(item => <Line key={item}>{`• ${t(`kernelPanel.difference.${item}`)}`}</Line>)}
    </Card></Section>
    <Section title={t("kernelPanel.ask.limitsTitle")}><Card>
      <Line>{t("kernelPanel.ask.stage")}</Line>
      <Line>{t("kernelPanel.ask.native")}</Line>
      <Line>{t("kernelPanel.ask.composer")}</Line>
    </Card></Section>
  </Dialog>;
}

export function AskHandBack({ open, busy, loading, seen, onClose, onConfirm }: Question & {
  loading: boolean; /** Absent if the list could not be read. Then the question is a general one. */ seen?: readonly { seq: number; from: string; to: string; summary: string }[]; onConfirm(): void;
}) {
  const { t } = useTexts();
  return <Dialog long open={open} title={t("kernelPanel.ask.handBack")} cancel={t("kernelPanel.button.cancel")} cancelDisabled={busy} onClose={onClose}
    action={{ label: t("kernelPanel.button.handBack"), disabled: busy || loading, onPress: onConfirm }}>
    <Section title={t("kernelPanel.ask.now")}><Card><Line>{t("kernelPanel.ask.handBackText")}</Line></Card></Section>
    {(loading || !seen || seen.length > 0) && <Section title={t("kernelPanel.ask.outTitle")}><Card>
      {loading ? <Line tone="muted">{t("kernelPanel.loading")}</Line> : !seen ? <Line>{t("kernelPanel.ask.heldUnknown")}</Line> : <>
        <Line>{t("kernelPanel.ask.held", { count: seen.length })}</Line>
        <MessageLines items={seen} />
      </>}
    </Card></Section>}
  </Dialog>;
}
