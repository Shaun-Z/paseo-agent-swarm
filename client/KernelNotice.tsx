import type { RpcOutput } from "@getpaseo/plugin";
import { useTranslation } from "@getpaseo/plugin/client";
import { createContext, useContext } from "react";
import { Text } from "react-native";
import { messages } from "./i18n";
import { type } from "./kit/theme";
import type { researchReadRpc } from "../shared/research-rpc";

/** Opens the kernel panel of the same Workspace. The entry file provides it. */
export const KernelPanelLink = createContext<(() => void) | undefined>(undefined);

type Kernel = RpcOutput<typeof researchReadRpc>["kernel"];
/** Says that the kernel does not answer, and how old the shown state is. Nothing while messages work. */
export function useKernelNotice(kernel: Kernel): string | undefined {
  const { t } = useTranslation(messages);
  if (kernel?.state !== "unavailable") return undefined;
  return [t("concurrency.kernelUnavailable"), ...(kernel.confirmedAt === undefined ? [] : [t("concurrency.kernelConfirmed", { time: new Date(kernel.confirmedAt).toLocaleString() })])].join(" ");
}

export function KernelNotice({ kernel, color }: { kernel: Kernel; color: string }) {
  const { t } = useTranslation(messages);
  const open = useContext(KernelPanelLink), words = useKernelNotice(kernel);
  if (!words) return null;
  const text = <Text accessibilityRole="alert" style={{ ...type.body, color }}>{words}</Text>;
  return open ? <>{text}<Text accessibilityRole="link" onPress={open} style={{ ...type.body, color, textDecorationLine: "underline" }}>{t("kernelPanel.button.open")}</Text></> : text;
}
