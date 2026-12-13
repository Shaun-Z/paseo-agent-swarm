import type { RpcOutput } from "@getpaseo/plugin";
import { useTranslation } from "@getpaseo/plugin/client";
import { Text } from "react-native";
import { messages } from "./i18n";
import type { researchReadRpc } from "../shared/research-rpc";

/** Says that the kernel does not answer, and how old the shown state is. Empty while Paseo serves the swarm. */
export function KernelNotice({ kernel, color, fontSize }: {
  kernel: RpcOutput<typeof researchReadRpc>["kernel"]; color: string; fontSize?: number;
}) {
  const { t } = useTranslation(messages);
  if (kernel?.state !== "unavailable") return null;
  return <Text accessibilityRole="alert" style={{ color, fontSize }}>{[t("concurrency.kernelUnavailable"),
    ...(kernel.confirmedAt === undefined ? [] : [t("concurrency.kernelConfirmed", { time: new Date(kernel.confirmedAt).toLocaleString() })])].join(" ")}</Text>;
}
