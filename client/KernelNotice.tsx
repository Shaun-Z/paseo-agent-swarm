import type { RpcOutput } from "@getpaseo/plugin";
import { useTranslation } from "@getpaseo/plugin/client";
import { createContext, useContext } from "react";
import { Text } from "react-native";
import { messages } from "./i18n";
import type { researchReadRpc } from "../shared/research-rpc";

/** Opens the kernel panel of the same Workspace. The entry file provides it. */
export const KernelPanelLink = createContext<(() => void) | undefined>(undefined);

/** Says that the kernel does not answer, and how old the shown state is. Empty while Paseo serves the swarm. */
export function KernelNotice({ kernel, color, fontSize }: {
  kernel: RpcOutput<typeof researchReadRpc>["kernel"]; color: string; fontSize?: number;
}) {
  const { t } = useTranslation(messages);
  const open = useContext(KernelPanelLink);
  if (kernel?.state !== "unavailable") return null;
  const text = <Text accessibilityRole="alert" style={{ color, fontSize }}>{[t("concurrency.kernelUnavailable"),
    ...(kernel.confirmedAt === undefined ? [] : [t("concurrency.kernelConfirmed", { time: new Date(kernel.confirmedAt).toLocaleString() })])].join(" ")}</Text>;
  return open ? <>{text}<Text accessibilityRole="link" onPress={open} style={{ color, fontSize, textDecorationLine: "underline" }}>{t("kernelPanel.button.open")}</Text></> : text;
}
