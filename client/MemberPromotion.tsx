import { useRpc, useTranslation } from "@getpaseo/plugin/client";
import { useMutation } from "@tanstack/react-query";
import { useState } from "react";
import { Text, View } from "react-native";
import { researchPromotionConfirmRpc, researchPromotionPreviewRpc } from "../shared/research-rpc";
import { ResearchIdSchema, type Member } from "../shared/research-team";
import { grantLine } from "./editor/grant-line";
import { messages } from "./i18n";
import { Button } from "./kit/controls";
import { Dialog } from "./kit/Dialog";
import { Card, Notice, Section } from "./kit/layout";
import { CardText, CheckRow, FieldRow } from "./kit/rows";
import { space, type, useKit } from "./kit/theme";
import { SettingsLine } from "./MemberSettings";

/** The button, and the dialog with the steps in their order: choose, name, check, confirm. */
export function MemberPromotion({ workspaceId, members, disabled, onPromoted }: {
  workspaceId: string; members: Member[]; disabled: boolean; onPromoted(): Promise<void>;
}) {
  const { t } = useTranslation(messages), { colors } = useKit(), small = { ...type.small, color: colors.muted };
  const preview = useRpc(researchPromotionPreviewRpc);
  const confirm = useRpc(researchPromotionConfirmRpc);
  const [active, setActive] = useState(false);
  const [selected, setSelected] = useState<string[]>([]);
  const [names, setNames] = useState(new Map<string, { specMemberId?: string; specRoleId?: string }>());
  const previewMutation = useMutation({
    mutationFn: async () => {
      const request = { workspaceId, members: selected.map(memberId => ({ memberId, ...names.get(memberId) })) };
      return { request, result: await preview(request) };
    },
  });
  const promoteMutation = useMutation({
    mutationFn: async () => {
      const { request, result } = previewMutation.data!;
      return confirm({ ...request, promotionId: result.promotionId, previewHash: result.previewHash });
    },
    onSuccess: async () => {
      leave();
      await onPromoted();
    },
  });
  const leave = () => { setActive(false); setSelected([]); setNames(new Map()); previewMutation.reset(); promoteMutation.reset(); };
  const busy = previewMutation.isPending || promoteMutation.isPending;
  const controlsDisabled = disabled || busy;
  const invalidIds = selected.some(id => Object.values(names.get(id) ?? {}).some(value => !ResearchIdSchema.safeParse(value).success));
  const toggle = (id: string) => {
    setSelected(current => current.includes(id) ? current.filter(other => other !== id) : [...current, id]);
    previewMutation.reset();
    promoteMutation.reset();
  };
  const result = previewMutation.data?.result, error = previewMutation.error ?? promoteMutation.error;
  return <>
    <View style={{ flexDirection: "row" }}><Button label={t("promotion.start")} icon="ArrowUp" disabled={disabled} onPress={() => setActive(true)} /></View>
    {disabled && <Text style={small}>{t("promotion.saveDraft")}</Text>}
    <Dialog long title={t("promotion.start")} open={active} onClose={leave} cancel={t("review.cancel")} cancelDisabled={busy}
      second={{ label: t("promotion.preview"), disabled: controlsDisabled || invalidIds || !selected.length, busy: previewMutation.isPending || undefined, onPress: () => previewMutation.mutate() }}
      action={{ label: t("promotion.confirm"), disabled: controlsDisabled || !result, busy: promoteMutation.isPending || undefined, onPress: () => promoteMutation.mutate() }}
      lastIs={result} last={<Section title={`2. ${t("promotion.stepPreview")}`}>
        {result ? <Card rows>{result.items.map(item => <CardText key={item.memberId}>
          <Text style={{ ...type.strong, color: colors.text }}>{t("promotion.member", { id: item.member.id })}</Text>
          <View>
            <Text style={{ ...type.body, color: colors.text }}>{t("promotion.role", { id: item.role.id, name: item.role.name })}</Text>
            {item.role.grants?.map((grant, index) => <Text key={index} style={small}>{grantLine(grant)}</Text>)}
          </View>
          <Text selectable style={{ ...type.body, color: colors.text }}>{t("promotion.prompt", { path: item.promptPath })}</Text>
          <View>
            <Text style={{ ...type.body, color: colors.text }}>{t("promotion.launch")}</Text>
            <SettingsLine settings={item.member.launchSnapshot} saved bare colors={colors.raw} style={small} />
          </View>
          {item.keepsSession ? <Text style={small}>{t("promotion.keepSession")}</Text> : <Notice inCard standing tone="warning" text={t("promotion.newSession")} />}
        </CardText>)}</Card> : <Card><Text style={{ ...type.body, color: colors.muted }}>{t("promotion.noPreview")}</Text></Card>}
      </Section>}
      note={error && <Notice inCard tone="danger" text={`${t("promotion.error")} ${String(error)}`} />}>
      <Section title={`1. ${t("promotion.stepMembers")}`}><Card rows>
        {members.map(member => {
          const changes = names.get(member.id);
          const field = (key: "specMemberId" | "specRoleId", original: string, label: string) => <FieldRow plain label={label} name={`${label}: ${member.name ?? member.id}`} disabled={controlsDisabled}
            value={changes?.[key] ?? original} onChange={value => {
              setNames(previous => new Map(previous).set(member.id, { ...previous.get(member.id), [key]: value }));
              previewMutation.reset();
              promoteMutation.reset();
            }} />;
          return <CheckRow key={member.id} label={member.name ?? member.id} detail={member.roleId} checked={selected.includes(member.id)} disabled={controlsDisabled} onPress={() => toggle(member.id)}>
            {selected.includes(member.id) && <View style={{ paddingLeft: space.xxl }}>
              {field("specMemberId", member.id, t("promotion.memberId"))}
              {field("specRoleId", member.roleId, t("promotion.roleId"))}
              {changes?.specMemberId !== undefined && changes.specMemberId.trim() !== member.id && <CardText><Notice inCard standing tone="warning" text={t("promotion.newSession")} /></CardText>}
            </View>}
          </CheckRow>;
        })}
      </Card></Section>
    </Dialog>
  </>;
}
