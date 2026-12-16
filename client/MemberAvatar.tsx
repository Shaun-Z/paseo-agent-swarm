import { usePaseo } from "@getpaseo/plugin/client";
import { Icon } from "@getpaseo/plugin/client/ui";
import { useQuery } from "@tanstack/react-query";
import { useMemo } from "react";
import { Text, View } from "react-native";
import { radius } from "./kit/theme";
import { type MemberVisual } from "../shared/member-identity";
import { providerCatalogEntries } from "../shared/provider-catalog";

/** Shared provider snapshot icons map (reuses Dashboard's ["dashboard", "providers"] query cache). */
export function useProviderIcons(): ReadonlyMap<string, string | undefined> {
  const paseo = usePaseo();
  const providers = useQuery({
    queryKey: ["dashboard", "providers"],
    queryFn: () => paseo.providers.snapshot(),
    staleTime: 60_000,
  });
  return useMemo(
    () => new Map(providerCatalogEntries(providers.data).map(entry => [entry.provider, entry.iconSvg] as const)),
    [providers.data],
  );
}

/** Circular member avatar showing provider SVG icon (when available) or monogram over our colored badge. */
export function MemberAvatar({
  visual,
  size = 26,
  showOrchestratorRing = true,
}: {
  visual: MemberVisual;
  size?: number;
  showOrchestratorRing?: boolean;
}) {
  const iconSize = Math.max(10, Math.round(size * 0.54));
  const svgSize = Math.max(10, Math.round(size * 0.62));
  const fontSize = visual.monogram.length > 1
    ? Math.max(8, Math.round(size * 0.4))
    : Math.max(9, Math.round(size * 0.48));
  const ringed = showOrchestratorRing && visual.isOrchestrator;

  return (
    <View
      style={{
        width: size,
        height: size,
        borderRadius: radius.round,
        backgroundColor: visual.avatarBg,
        borderWidth: ringed ? (size >= 22 ? 1.5 : 1) : 0,
        borderColor: ringed ? visual.nameColor : "transparent",
        alignItems: "center",
        justifyContent: "center",
        flexShrink: 0,
      }}
    >
      {visual.isUser ? (
        <Icon name="User" size={iconSize} color={visual.avatarFg} />
      ) : visual.iconSvg ? (
        <Icon icon={{ svg: visual.iconSvg }} size={svgSize} color={visual.avatarFg} />
      ) : (
        <Text
          style={{
            color: visual.avatarFg,
            fontSize,
            fontWeight: "800",
          }}
        >
          {visual.monogram}
        </Text>
      )}
    </View>
  );
}
