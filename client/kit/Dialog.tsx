import { Modal, ScrollView } from "@getpaseo/plugin/client/ui";
import { type ComponentRef, type ReactNode, useEffect, useMemo, useRef } from "react";
import { View } from "react-native";
import { withAlpha } from "../../shared/color";
import { InfoTipHost, useDismissInfoTipOnScroll } from "../InfoTipHost";
import { focusElement } from "./a11y";
import { Button } from "./controls";
import { hairline, type Kit, KitValue, space, useKit } from "./theme";

type Action = { label: string; onPress(): void; kind?: "primary" | "danger"; disabled?: boolean; busy?: boolean };

/** The host's dialog with an overlay host of its own. Cancel has the first focus. */
export function Dialog({ title, open, onClose, cancel, cancelDisabled, action, second, long, page, head, foot, note, last, lastIs, children }: {
  title: string; open: boolean; onClose(): void; cancel: string; cancelDisabled?: boolean; action?: Action; /** Beside the main action. */ second?: Action;
  /** The content may be longer than the window. It scrolls, and the actions stay in view. */ long?: boolean; /** Another value starts at the top again. */ page?: string; /** Above and below the scrolling content. On a phone there is no room for that, so both scroll with it, before the content. */ head?: ReactNode; foot?: ReactNode; /** Warnings, errors and results. They stand above the actions, also on a phone, because they must be seen. */ note?: ReactNode; /** The last part of the content. It comes into view when `lastIs` gets another value. */ last?: ReactNode; lastIs?: unknown; children: ReactNode;
}) {
  const outer = useKit(), kit = useMemo<Kit>(() => ({ ...outer, dialog: true, inside: undefined }), [outer]), closeMenu = useRef<() => boolean>(() => false), shownTitle = useRef(title);
  if (open) shownTitle.current = title; // The dialog fades out with the title that it had.
  // Escape first closes a menu that is open in the dialog. While Cancel is off, the dialog stays.
  const close = () => { if (!closeMenu.current() && !cancelDisabled) onClose(); };
  return <Modal title={shownTitle.current} open={open} onOpenChange={next => { if (!next) close(); }}>
    <Modal.Content {...(long && { scrollable: false })} contentContainerStyle={long ? { flex: 1, minHeight: 0, padding: 0 } : { padding: 0 }}>
      {open && <KitValue value={kit}>
        {long ? <InfoTipHost closeOpenMenu={closeMenu}>
          {!kit.compact && head && <View style={{ paddingHorizontal: space.xxl, paddingTop: space.xl }}>{head}</View>}
          <Scroll key={page} last={last} lastIs={lastIs}>{kit.compact && head}{kit.compact && foot}{children}</Scroll>
          {!kit.compact && foot && <View style={{ paddingHorizontal: space.xxl, paddingBottom: space.lg }}>{foot}</View>}
          {note && <ScrollView keyboardShouldPersistTaps="handled" style={{ flexGrow: 0, flexShrink: 0, maxHeight: kit.compact ? 160 : 200 }} contentContainerStyle={{ paddingHorizontal: kit.compact ? space.lg : space.xxl, paddingBottom: kit.compact ? space.md : space.lg, ...(kit.compact && { paddingTop: space.md }) }}>{note}</ScrollView>}
          <View style={{ borderTopWidth: hairline, borderColor: withAlpha(kit.colors.text, 0.12), paddingHorizontal: kit.compact ? space.lg : space.xxl, paddingVertical: space.md }}>
            <Actions cancel={cancel} cancelDisabled={cancelDisabled} onClose={close} action={action} second={second} />
          </View>
        </InfoTipHost> : <InfoTipHost closeOpenMenu={closeMenu} style={{ flexGrow: 0, flexShrink: 0, flexBasis: "auto" }}>
          <View style={{ gap: space.lg, padding: space.xxl }}>
            {children}
            <Actions cancel={cancel} cancelDisabled={cancelDisabled} onClose={close} action={action} second={second} />
          </View>
        </InfoTipHost>}
      </KitValue>}
    </Modal.Content>
  </Modal>;
}

function Scroll({ children, last, lastIs }: { children: ReactNode; last?: ReactNode; lastIs?: unknown }) {
  const closeLayers = useDismissInfoTipOnScroll(), { compact } = useKit(), scroll = useRef<ComponentRef<typeof ScrollView>>(null), top = useRef(0);
  useEffect(() => {
    if (!lastIs) return;
    const timer = setTimeout(() => scroll.current?.scrollTo?.({ y: Math.max(0, top.current - space.lg), animated: true }), 50); // After the new content has its place.
    return () => clearTimeout(timer);
  }, [lastIs]);
  return <ScrollView ref={scroll} onScroll={closeLayers} scrollEventThrottle={100} keyboardShouldPersistTaps="handled" style={{ flex: 1, minHeight: 0 }} contentContainerStyle={{ gap: space.xl, padding: compact ? space.lg : space.xxl }}>{children}{last && <View onLayout={event => { top.current = event.nativeEvent.layout.y; }}>{last}</View>}</ScrollView>;
}

function Actions({ cancel, cancelDisabled, onClose, action, second }: { cancel: string; cancelDisabled?: boolean; onClose(): void; action?: Action; second?: Action }) {
  const first = useRef<View>(null);
  useEffect(() => { const timer = setTimeout(() => focusElement(first.current), 0); return () => clearTimeout(timer); }, []);
  return <View style={{ flexDirection: "row", flexWrap: "wrap", justifyContent: "flex-end", gap: space.sm }}>
    <Button ref={first} label={cancel} disabled={cancelDisabled} onPress={onClose} />
    {second && <Button kind="secondary" label={second.label} disabled={second.disabled} busy={second.busy} onPress={second.onPress} />}
    {action && <Button kind={action.kind ?? "primary"} label={action.label} disabled={action.disabled} busy={action.busy} onPress={action.onPress} />}
  </View>;
}
