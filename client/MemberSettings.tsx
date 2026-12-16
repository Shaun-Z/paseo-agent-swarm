import type { RpcOutput } from "@getpaseo/plugin";
import type { PluginWorkspacePanelProps } from "@getpaseo/plugin/client";
import { useTranslation } from "@getpaseo/plugin/client";
import { Text, type TextStyle, View } from "react-native";
import type { researchReadRpc } from "../shared/research-rpc";
import { isDefaultThinking, sessionThinking, thinkingDiffers, type SessionSettings } from "../shared/member-settings";
import type { Member } from "../shared/research-team";
import { messages } from "./i18n";
import { space, type } from "./kit/theme";

type Colors = PluginWorkspacePanelProps["theme"]["colors"];
type MemberState = RpcOutput<typeof researchReadRpc>["members"][number];
type LaunchSnapshot = Member["launchSnapshot"];
export function SettingsLine({ settings, saved = false, bare, launchSnapshot, colors, style }: {
  settings: SessionSettings | LaunchSnapshot; saved?: boolean; /** Only the settings, without saying whose they are. */ bare?: boolean; launchSnapshot?: LaunchSnapshot; colors: Colors; style?: TextStyle;
}) {
  const { t } = useTranslation(messages);
  const thinking = "effectiveThinkingOptionId" in settings ? sessionThinking(settings) : settings.thinkingOptionId ?? null;
  const missing = t(saved ? "research.ui.providerDefault" : "research.ui.notReported");
  const modelChanged = launchSnapshot && (settings.provider !== launchSnapshot.provider || settings.model !== null && settings.model !== launchSnapshot.model);
  const thinkingChanged = launchSnapshot && !isDefaultThinking(settings.thinkingOptionId) && thinking !== launchSnapshot.thinkingOptionId
    && thinkingDiffers(launchSnapshot.thinkingOptionId, settings.thinkingOptionId, thinking);
  const savedValue = (value: string) => ` ${t("research.ui.savedValue", { value })}`;
  return <Text style={style ?? { ...type.small, color: colors.foregroundMuted }}>
    {!bare && `${t(saved ? "research.ui.savedSettings" : "research.ui.sessionSettings")}: `}{settings.provider} / {settings.model ?? missing}
    {modelChanged && savedValue(`${launchSnapshot.provider} / ${launchSnapshot.model}`)}
    {settings.modeId ? ` · ${settings.modeId}` : ""} · {t("research.ui.thinkingLevel")}: {thinking ?? missing}
    {thinkingChanged && savedValue(launchSnapshot.thinkingOptionId ?? t("research.ui.providerDefault"))}
  </Text>;
}
export function CurrentMemberSettings({ state, launchSnapshot, colors }: { state?: MemberState; launchSnapshot?: LaunchSnapshot; colors: Colors }) {
  const { t } = useTranslation(messages);
  if (!state?.sessionSettings) return null;
  return <View style={{ gap: space.xs }}>
    <SettingsLine settings={state.sessionSettings} launchSnapshot={launchSnapshot} colors={colors} />
    {!!state.staleSessionIds?.length && <Text accessibilityRole="alert" style={{ ...type.small, color: colors.statusWarning }}>
      {t("research.ui.staleSessions")}
    </Text>}
    {state.settingsChanged && <>
      <Text style={{ ...type.small, color: colors.statusWarning }}>{t("research.ui.settingsChanged")}</Text>
      <Text style={{ ...type.small, color: colors.foregroundMuted }}>{t("research.ui.resetUsesSaved")}</Text>
    </>}
  </View>;
}
