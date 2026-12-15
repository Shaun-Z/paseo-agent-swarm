import { useTranslation } from "@getpaseo/plugin/client";
import { durationParts } from "../shared/member-outage";
import { messages } from "./i18n";

/** "2 h 10 min" in the user's language. */
export function useDuration() {
  const { t } = useTranslation(messages);
  return (ms: number) => {
    const { hours, minutes } = durationParts(ms);
    return [...(hours ? [t("outage.hours", { hours })] : []), ...(minutes ? [t("outage.minutes", { minutes })] : [])].join(" ");
  };
}
