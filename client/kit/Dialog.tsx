import { Modal } from "@getpaseo/plugin/client/ui";
import { type ReactNode, useEffect, useRef } from "react";
import { View } from "react-native";
import { InfoTipHost } from "../InfoTipHost";
import { focusElement } from "./a11y";
import { Button } from "./controls";
import { KitValue, space, useKit } from "./theme";

type Action = { label: string; onPress(): void; kind?: "primary" | "danger"; disabled?: boolean; busy?: boolean };

/** The host's dialog with an overlay host of its own. Cancel has the first focus. */
export function Dialog({ title, open, onClose, cancel, cancelDisabled, action, second, children }: {
  title: string; open: boolean; onClose(): void; cancel: string; cancelDisabled?: boolean; action?: Action; /** Beside the main action. */ second?: Action; children: ReactNode;
}) {
  const kit = useKit(), closeMenu = useRef<() => boolean>(() => false), shownTitle = useRef(title);
  if (open) shownTitle.current = title; // The dialog fades out with the title that it had.
  // Escape first closes a menu that is open in the dialog. While Cancel is off, the dialog stays.
  const close = () => { if (!closeMenu.current() && !cancelDisabled) onClose(); };
  return <Modal title={shownTitle.current} open={open} onOpenChange={next => { if (!next) close(); }}>
    <Modal.Content contentContainerStyle={{ padding: 0 }}>
      {open && <KitValue value={kit}>
        <InfoTipHost closeOpenMenu={closeMenu} style={{ flexGrow: 0, flexShrink: 0, flexBasis: "auto" }}>
          <View style={{ gap: space.lg, padding: space.xxl }}>
            {children}
            <Actions cancel={cancel} cancelDisabled={cancelDisabled} onClose={close} action={action} second={second} />
          </View>
        </InfoTipHost>
      </KitValue>}
    </Modal.Content>
  </Modal>;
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
