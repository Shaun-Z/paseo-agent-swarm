import type { PluginWorkspacePanelProps } from "@getpaseo/plugin/client";
import { useRpc, useTranslation } from "@getpaseo/plugin/client";
import { useMutation } from "@tanstack/react-query";
import { useState } from "react";
import { Pressable, Text, TextInput, View } from "react-native";
import { researchPromotionConfirmRpc, researchPromotionPreviewRpc } from "../shared/research-rpc";
import { ResearchIdSchema, type Member } from "../shared/research-team";
import { messages } from "./i18n";
import { SettingsLine } from "./MemberSettings";
import { TeamAction } from "./TeamControls";

type Colors = PluginWorkspacePanelProps["theme"]["colors"];

function ItemCheckbox({ label, checked, disabled, change, colors }: {
  label: string; checked: boolean; disabled: boolean; change(): void; colors: Colors;
}) {
  return <Pressable accessibilityRole="checkbox" accessibilityLabel={label} accessibilityState={{ checked, disabled }}
    disabled={disabled} onPress={change} style={{ flexDirection: "row", gap: 8, alignItems: "center" }}>
    <View style={{ height: 16, width: 16, borderRadius: 4, borderWidth: 1,
      borderColor: checked ? colors.accent : colors.border, backgroundColor: checked ? colors.accent : colors.surface0 }} />
    <Text selectable={false} style={{ color: colors.foreground, flexShrink: 1 }}>{label}</Text>
  </Pressable>;
}

export function MemberPromotion({ workspaceId, members, colors, disabled, onPromoted }: {
  workspaceId: string; members: Member[]; colors: Colors; disabled: boolean; onPromoted(): Promise<void>;
}) {
  const { t } = useTranslation(messages);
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
      setActive(false);
      setSelected([]);
      setNames(new Map());
      previewMutation.reset();
      await onPromoted();
    },
  });
  const busy = previewMutation.isPending || promoteMutation.isPending;
  const controlsDisabled = disabled || busy;
  const invalidIds = selected.some(id => Object.values(names.get(id) ?? {}).some(value => !ResearchIdSchema.safeParse(value).success));
  const toggle = (id: string) => {
    setSelected(current => current.includes(id) ? current.filter(other => other !== id) : [...current, id]);
    previewMutation.reset();
    promoteMutation.reset();
  };
  const inputStyle = { color: colors.foreground, borderWidth: 1, borderColor: colors.border, borderRadius: 6, padding: 7 };
  if (!active) return <View style={{ gap: 6 }}>
    <TeamAction label={t("promotion.start")} icon="ArrowUp" disabled={disabled} colors={colors} onPress={() => setActive(true)} />
    {disabled && <Text style={{ color: colors.foregroundMuted }}>{t("promotion.saveDraft")}</Text>}
  </View>;
  return <View style={{ gap: 10 }}>
    {members.map(member => {
      const checked = selected.includes(member.id);
      const changes = names.get(member.id);
      const field = (key: "specMemberId" | "specRoleId", original: string, label: string) =>
        <TextInput accessibilityLabel={label} editable={!controlsDisabled} style={inputStyle}
          placeholder={label} placeholderTextColor={colors.foregroundMuted} autoCapitalize="none" autoCorrect={false}
          value={changes?.[key] ?? original} onChangeText={value => {
            setNames(previous => new Map(previous).set(member.id, { ...previous.get(member.id), [key]: value }));
            previewMutation.reset();
            promoteMutation.reset();
          }} />;
      return <View key={member.id} style={{ gap: 6 }}>
        <ItemCheckbox label={member.name ?? member.id} checked={checked} disabled={controlsDisabled} change={() => toggle(member.id)} colors={colors} />
        {checked && <>
          {field("specMemberId", member.id, t("promotion.memberId"))}
          {field("specRoleId", member.roleId, t("promotion.roleId"))}
          {changes?.specMemberId !== undefined && changes.specMemberId.trim() !== member.id &&
            <Text style={{ color: colors.statusWarning }}>{t("promotion.newSession")}</Text>}
        </>}
      </View>;
    })}
    <TeamAction label={t("promotion.preview")} icon="FileText" colors={colors}
      disabled={controlsDisabled || invalidIds || !selected.length} onPress={() => previewMutation.mutate()} />
    {previewMutation.data?.result.items.map(item => {
      const change = () => toggle(item.memberId);
      return <View key={item.memberId} style={{ gap: 6, borderTopWidth: 1, borderColor: colors.border, paddingTop: 8 }}>
        <ItemCheckbox label={t("promotion.member", { id: item.member.id })} checked disabled={controlsDisabled} change={change} colors={colors} />
        <ItemCheckbox label={t("promotion.role", { id: item.role.id, name: item.role.name })} checked disabled={controlsDisabled} change={change} colors={colors} />
        {item.role.grants?.map((grant, i) => <Text key={i} style={{ color: colors.foregroundMuted }}>
          {grant.capability}{"scope" in grant && grant.scope ? ` · ${Array.isArray(grant.scope) ? grant.scope.join(", ") : grant.scope}` : ""}
        </Text>)}
        <ItemCheckbox label={t("promotion.prompt", { path: item.promptPath })} checked disabled={controlsDisabled} change={change} colors={colors} />
        <ItemCheckbox label={t("promotion.launch")} checked disabled={controlsDisabled} change={change} colors={colors} />
        <SettingsLine settings={item.member.launchSnapshot} saved colors={colors} />
        <Text style={{ color: item.keepsSession ? colors.foregroundMuted : colors.statusWarning }}>
          {t(item.keepsSession ? "promotion.keepSession" : "promotion.newSession")}
        </Text>
      </View>;
    })}
    {!!previewMutation.data && <TeamAction label={t("promotion.confirm")} icon="Check" colors={colors}
      disabled={controlsDisabled} onPress={() => promoteMutation.mutate()} />}
    <TeamAction label={t("review.cancel")} icon="X" colors={colors} disabled={busy} onPress={() => {
      setActive(false); setSelected([]); setNames(new Map()); previewMutation.reset(); promoteMutation.reset();
    }} />
    {(previewMutation.error || promoteMutation.error) && <Text accessibilityRole="alert" style={{ color: colors.statusDanger }}>
      {t("promotion.error")} {String(previewMutation.error ?? promoteMutation.error)}
    </Text>}
  </View>;
}
