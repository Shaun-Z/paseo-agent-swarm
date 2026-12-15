type Box = { x: number; y: number; width: number; height: number };
export type MenuPlace = { left?: number; right?: number; top?: number; bottom?: number; minWidth: number; maxWidth: number; maxHeight: number };

const MARGIN = 8, GAP = 4;
export const menuRowHeight = (compact: boolean) => compact ? 44 : 36;

/** Where a menu goes in its host: below its control, or above when there is more room for it. All numbers are relative to the host. `atEnd` is for a row across the page with its value at the right. */
export function placeMenu(anchor: Box, host: { width: number; height: number }, wanted: number, atEnd = false): MenuPlace {
  const below = host.height - (anchor.y + anchor.height) - GAP - MARGIN, above = anchor.y - GAP - MARGIN;
  const up = wanted > below && above > below, room = up ? above : below;
  const maxWidth = Math.max(0, Math.min(320, host.width - 2 * MARGIN)), minWidth = Math.min(220, maxWidth);
  const atRight = atEnd || anchor.x + anchor.width / 2 > host.width / 2;
  const inside = (edge: number) => Math.max(MARGIN, Math.min(edge, host.width - maxWidth - MARGIN));
  // A control that nearly fills a low host leaves no room on either side. Then the menu lies over it.
  const vertical = room < Math.min(wanted, 120) ? { top: MARGIN, maxHeight: Math.max(0, host.height - 2 * MARGIN) }
    : up ? { bottom: Math.max(MARGIN, host.height - anchor.y + GAP), maxHeight: room } : { top: anchor.y + anchor.height + GAP, maxHeight: room };
  return { ...vertical, ...(atRight ? { right: inside(host.width - anchor.x - anchor.width) } : { left: inside(anchor.x) }), minWidth, maxWidth };
}
