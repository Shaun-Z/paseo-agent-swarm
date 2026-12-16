import { View } from "react-native";
import { sessionGroups, type KernelState } from "../../shared/kernel-rpc";
import { Card, Section } from "../kit/layout";
import { CardText } from "../kit/rows";
import { space } from "../kit/theme";
import { Line, MessageLines, type OpenAgent, Reason, SessionLink, time, useTexts } from "./parts";

export function LastRunCard({ last, onOpenAgent }: { last: NonNullable<KernelState["last"]>; onOpenAgent: OpenAgent }) {
  const { t } = useTexts(), { details } = last;
  const sentence = last.state === "cancelled" && last.to === "native" ? "cancelledHandback" : last.state;
  return <Section title={t("kernelPanel.last.title")}><Card rows>
    <CardText>
      <Line>{t(`kernelPanel.last.${sentence}`, { time: time(last.at) })}</Line>
      {last.state === "cancelled" && last.reason && <Reason code={last.reason} result={last.to} />}
      {details && (["spawningStopped", "unpublishedApply", "reformatted"] as const).map(fact => details[fact] && <Line key={fact}>{t(`kernelPanel.last.${fact}`)}</Line>)}
      {!!details?.lost.length && <Line tone="warning">{t("kernelPanel.last.lost", { names: details.lost.join(", ") })}</Line>}
    </CardText>
    {(["not_sent", "uncertain"] as const).map(outcome => {
      const items = last.messages.filter(message => message.outcome === outcome);
      return items.length > 0 && <CardText key={outcome}><Line>{t(`kernelPanel.last.${outcome}`)}</Line><MessageLines items={items} /></CardText>;
    })}
    {details && sessionGroups.map(group => details.sessions[group].length > 0 && <CardText key={group}>
      <Line>{t(`kernelPanel.last.${group}`)}</Line>
      <View style={{ flexDirection: "row", flexWrap: "wrap", columnGap: space.lg, rowGap: space.xs }}>
        {details.sessions[group].map(({ memberId, agentId }, index) => <SessionLink key={agentId ?? index} member={memberId} agentId={agentId} onOpenAgent={onOpenAgent} />)}
      </View>
    </CardText>)}
  </Card></Section>;
}
