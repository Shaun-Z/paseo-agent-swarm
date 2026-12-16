// Runs inside the page and returns the faults that can be measured. Plain script, because the plugin's type check has no browser types.
// The result is a list of { kind, text, x, y, width, height, detail }. Nobody should read it without the picture next to it.
(() => {
  const faults = [];
  const round = value => Math.round(value * 10) / 10;
  const name = element => (element.getAttribute?.("aria-label") || element.textContent || element.getAttribute?.("data-testid") || element.tagName).trim().replace(/\s+/g, " ").slice(0, 70);
  const add = (kind, element, rect, detail) => faults.push({ kind, text: name(element), x: round(rect.left), y: round(rect.top), width: round(rect.width), height: round(rect.height), detail });
  const styleOf = new Map();
  const css = element => { if (!styleOf.has(element)) styleOf.set(element, getComputedStyle(element)); return styleOf.get(element); };
  const parents = element => { const list = []; for (let at = element; at && at !== document.documentElement; at = at.parentElement) list.push(at); return list; };
  const opacity = element => parents(element).reduce((value, at) => value * Number(css(at).opacity), 1);
  const visible = element => {
    const rect = element.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0 && css(element).visibility !== "hidden" && opacity(element) > 0.02;
  };
  const cross = (a, b) => ({ left: Math.max(a.left, b.left), top: Math.max(a.top, b.top), right: Math.min(a.right, b.right), bottom: Math.min(a.bottom, b.bottom) });
  const clips = value => value === "hidden" || value === "clip";
  const scrolls = value => value === "auto" || value === "scroll";
  /** What is left of a box after every parent has clipped it. */
  const seen = (element, rect) => {
    let left = rect;
    for (const at of parents(element).slice(1)) if (css(at).overflowX !== "visible" || css(at).overflowY !== "visible") left = cross(left, at.getBoundingClientRect());
    return left;
  };

  // Every piece of text with the element that holds it.
  const texts = [];
  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  const holders = new Set();
  while (walker.nextNode()) {
    const holder = walker.currentNode.parentElement;
    if (!walker.currentNode.textContent.trim() || !holder || ["SCRIPT", "STYLE"].includes(holder.tagName) || !visible(holder)) continue;
    holders.add(holder);
  }
  for (const holder of holders) {
    const range = document.createRange();
    range.selectNodeContents(holder);
    const own = range.getBoundingClientRect(), style = css(holder);
    const rect = own.width ? own : holder.getBoundingClientRect(); // The text of a multi-line input has no place of its own.
    // What numberOfLines hides is not painted. The fault "shortened" names it.
    texts.push({ holder, rect: clips(style.overflowX) && style.textOverflow === "ellipsis" ? cross(rect, holder.getBoundingClientRect()) : rect });
  }

  for (const { holder, rect } of texts) {
    const style = css(holder), box = holder.getBoundingClientRect();
    const lines = style.webkitLineClamp !== "none" && style.webkitLineClamp !== "";
    // Text that its own box cuts: with dots (numberOfLines) or without.
    if (clips(style.overflowX) && holder.scrollWidth > holder.clientWidth + 1 || clips(style.overflowY) && holder.scrollHeight > holder.clientHeight + 2)
      add(style.textOverflow === "ellipsis" || lines ? "shortened" : "cut", holder, box, `${holder.scrollWidth}×${holder.scrollHeight} in ${holder.clientWidth}×${holder.clientHeight}`);
    for (const at of parents(holder).slice(1)) {
      const edge = at.getBoundingClientRect(), x = css(at).overflowX, y = css(at).overflowY;
      if (scrolls(x) && scrolls(y)) break;
      if (!scrolls(x) && clips(x) && (rect.right > edge.right + 1 || rect.left < edge.left - 1) && holder.scrollWidth <= holder.clientWidth + 1) { add("cut", holder, rect, "a parent cuts it at the side"); break; }
      if (!scrolls(y) && clips(y) && (rect.bottom > edge.bottom + 1 || rect.top < edge.top - 1) && holder.scrollHeight <= holder.clientHeight + 2) { add("cut", holder, rect, "a parent cuts it at the top or bottom"); break; }
      if (scrolls(x) || scrolls(y)) break;
      // The first parent with an edge that can be seen.
      const border = parseFloat(css(at).borderRightWidth) + parseFloat(css(at).borderBottomWidth) > 0 || !/, 0\)$|^transparent$/.test(css(at).backgroundColor);
      if (border) { if (rect.right > edge.right + 1 || rect.left < edge.left - 1 || rect.bottom > edge.bottom + 1 || rect.top < edge.top - 1) add("outside", holder, rect, "it runs out of its box"); break; }
    }
    if (rect.right > innerWidth + 1 && !parents(holder).some(at => scrolls(css(at).overflowX) && at.scrollWidth > at.clientWidth)) add("outside", holder, rect, "it runs out of the window");
    if (parseFloat(style.fontSize) < 11) add("small", holder, box, `${style.fontSize}`);
  }

  // Contrast of text against what is painted behind it. Pictures and gradients are not considered.
  const color = value => { const n = (value.match(/[\d.]+/g) ?? []).map(Number); return n.length < 3 ? [0, 0, 0, 0] : [n[0], n[1], n[2], n[3] ?? 1]; };
  const over = (top, under) => top.slice(0, 3).map((value, i) => value * top[3] + under[i] * (1 - top[3]));
  const light = rgb => { const [r, g, b] = rgb.map(value => { const c = value / 255; return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4; }); return 0.2126 * r + 0.7152 * g + 0.0722 * b; };
  const behind = element => {
    let rgb = color(css(document.body).backgroundColor)[3] ? color(css(document.body).backgroundColor).slice(0, 3) : [255, 255, 255];
    for (const at of parents(element).reverse()) { const paint = color(css(at).backgroundColor); if (paint[3]) rgb = over(paint, rgb); }
    return rgb;
  };
  for (const { holder, rect } of texts) {
    const ground = behind(holder), paint = color(css(holder).color), off = opacity(holder);
    const [a, b] = [light(over([...paint.slice(0, 3), paint[3] * off], ground)), light(ground)];
    const ratio = (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
    if (ratio < 4.5) add("contrast", holder, rect, `${ratio.toFixed(2)}:1${off < 0.99 ? `, opacity ${off.toFixed(2)}` : ""}, ${css(holder).fontSize}${parents(holder).some(at => at.getAttribute("aria-disabled") === "true" || at.disabled) ? ", disabled" : ""}`);
  }

  // Controls that a finger has to hit.
  const controls = [...document.querySelectorAll("button, a, input, textarea, select, [role=button], [role=link], [role=switch], [role=checkbox], [role=tab], [role=menuitem], [role=menuitemradio]")].filter(visible);
  for (const control of controls) {
    const rect = control.getBoundingClientRect();
    if ((rect.right > innerWidth + 1 || rect.left < -1) && !parents(control).some(at => scrolls(css(at).overflowX) && at.scrollWidth > at.clientWidth)) add("outside", control, rect, "the control runs out of the window");
  }
  if (innerWidth <= 400) for (const control of controls) {
    const rect = control.getBoundingClientRect();
    if (parents(control).slice(1).some(at => at.matches("button, [role=button], [role=switch], [role=link]"))) continue;
    // The map takes a tap near a member itself, within 22 px at every zoom.
    if (control.closest("[data-testid=constellation-viewport]")) continue;
    if (rect.width < 31.5 || rect.height < 31.5) add("target", control, rect, `${Math.round(rect.width)}×${Math.round(rect.height)}`);
  }

  // The word of a button, a tab or a badge in more than one line. A row of a list may wrap; its text starts at the left.
  for (const { holder } of texts) {
    const tag = parents(holder).slice(1, 3).find(at => at.matches("button, [role=button], [role=tab]") ? css(at).justifyContent === "center"
      : parseFloat(css(at).borderTopLeftRadius) >= 12 && css(at).flexDirection === "row" && at.offsetWidth < 320 && at.offsetHeight < 64);
    if (!tag) continue;
    const range = document.createRange();
    range.selectNodeContents(holder);
    const tops = [...range.getClientRects()].filter(rect => rect.width > 1).map(rect => rect.top).sort((a, b) => a - b);
    const lines = tops.filter((top, index) => !index || top - tops[index - 1] > 8).length;
    if (lines > 1) add("wrapped", holder, range.getBoundingClientRect(), `${lines} lines`);
  }

  // Turned thin boxes are the lines of the graph.
  for (const line of document.querySelectorAll("div")) {
    const turn = /^matrix\(([^)]+)\)/.exec(css(line).transform)?.[1].split(",").map(Number);
    if (!turn || Math.abs(turn[1]) < 0.01 && Math.abs(turn[0]) > 0.99 || line.offsetHeight > 3 || line.offsetWidth < 20 || !visible(line)) continue;
    const box = line.getBoundingClientRect(), falls = turn[0] * turn[1] > 0;
    for (const { holder, rect } of texts) {
      // Is a point of the line inside the text?
      const hit = Array.from({ length: 101 }, (_, i) => i / 100).some(at => {
        const x = box.left + box.width * at, y = falls ? box.top + box.height * at : box.bottom - box.height * at;
        return x > rect.left + 1 && x < rect.right - 1 && y > rect.top + 2 && y < rect.bottom - 2;
      });
      // Only lines of the same window count, and none that the own ground of the text covers.
      const window = line.closest("[role=dialog]");
      if (window && !window.contains(holder)) continue;
      if (color(css(holder).backgroundColor)[3] === 1) continue;
      if (hit) add("line", holder, rect, "a line of the graph runs through it");
    }
  }

  // "On" that is shown by colour only, and a state that assistive technology cannot read.
  const strong = value => { const [r, g, b, a] = color(value); return a > 0.5 && Math.max(r, g, b) - Math.min(r, g, b) > 40; };
  for (const box of document.querySelectorAll("[role=checkbox], [role=radio], [role=switch]")) {
    if (!visible(box)) continue;
    if (!box.hasAttribute("aria-checked")) add("no-state", box, box.getBoundingClientRect(), `role ${box.getAttribute("role")} without aria-checked`);
    const on = box.getAttribute("role") === "radio" ? [...box.querySelectorAll("*")].some(at => strong(css(at).color))
      : box.getAttribute("role") === "checkbox" && [...box.querySelectorAll("*")].some(at => at.offsetWidth <= 20 && at.offsetHeight <= 20 && strong(css(at).backgroundColor));
    if (on && !box.querySelector("svg, img") && !/[✓✔]/.test(box.textContent)) add("colour-only", box, box.getBoundingClientRect(), "on and off differ by colour only");
  }

  // Fields next to each other that do not line up.
  const fields = controls.map(element => ({ element, rect: element.getBoundingClientRect() })).filter(({ element, rect }) => rect.height >= 24 && rect.width >= 80 && element.matches("input, textarea, [aria-expanded]"));
  for (const a of fields) for (const b of fields) {
    const gap = Math.abs(a.rect.top - b.rect.top);
    if (a.rect.right <= b.rect.left && gap > 2 && gap < 20 && Math.abs(a.rect.height - b.rect.height) < 4) add("uneven", a.element, a.rect, `${Math.round(gap)} px higher or lower than "${name(b.element)}"`);
  }

  // Open tips, menus and dialogs. A tip lets clicks through, so it takes part in the test only for this moment.
  // An open menu of the host covers the whole window with a backdrop, so only the menu itself is tested then.
  const menus = [...document.querySelectorAll("[data-menusurface], [data-menu-surface], [role=menu]")].filter(visible);
  const dialogs = [...document.querySelectorAll("[role=dialog], [aria-modal=true]")].filter(visible);
  const layers = menus.length ? menus : [...document.querySelectorAll("*")].filter(element => {
    if (!visible(element) || element.id === "overlay-root") return false;
    const style = css(element);
    return element.matches("[role=dialog], [role=menu], [role=listbox], [role=tooltip], [aria-modal=true]")
      || element.matches("[data-testid=info-tip]") || ["absolute", "fixed"].includes(style.position) && Number(style.zIndex) >= 30 && element.textContent.trim() && color(style.backgroundColor)[3] > 0;
  });
  const rowHeight = innerWidth < 600 ? 44 : 36;
  for (const menu of menus) for (const row of menu.querySelectorAll("[role=menuitem], [role=menuitemradio]")) if (row.offsetHeight < rowHeight - 0.5) add("menu-row", row, row.getBoundingClientRect(), `${row.offsetHeight} high, ${rowHeight} wanted`);
  const restore = [];
  for (const layer of layers) for (const element of [layer, ...layer.querySelectorAll("*")]) { restore.push([element, element.style.pointerEvents]); element.style.setProperty("pointer-events", "auto", "important"); }
  for (const layer of layers) {
    const rect = layer.getBoundingClientRect();
    if (rect.left < -0.5 || rect.top < -0.5 || rect.right > innerWidth + 0.5 || rect.bottom > innerHeight + 0.5) add("layer", layer, rect, "part of it is outside the window");
    const covered = [[rect.left + 4, rect.top + 4], [rect.right - 4, rect.top + 4], [rect.left + 4, rect.bottom - 4], [rect.right - 4, rect.bottom - 4]].flatMap(([x, y]) => {
      const top = document.elementFromPoint(x, y);
      return !top || layer.contains(top) || top.contains(layer) ? [] : [name(top)];
    });
    if (covered.length) add("layer", layer, rect, `${covered.length} of 4 corners are covered by: ${[...new Set(covered)].join(" | ")}`);
  }

  const covering = new Map();
  // Two things on the same spot although neither holds the other.
  const items = [...texts.map(({ holder, rect }) => ({ element: holder, rect: seen(holder, rect) })),
    ...controls.map(element => ({ element, rect: seen(element, element.getBoundingClientRect()) }))]
    .filter(({ element, rect }) => rect.right - rect.left > 2 && rect.bottom - rect.top > 2 && !(menus.length && rect.right - rect.left >= innerWidth && rect.bottom - rect.top >= innerHeight));
  // What lies in a dialog, a sheet or a menu covers the page on purpose.
  const surface = document.querySelector("[data-testid=bench-surface]");
  const layerOf = element => layers.find(layer => layer.contains(element)) ?? dialogs.find(dialog => dialog.contains(element)) ?? (surface?.contains(element) ? surface : null);
  for (const item of items) item.layer = layerOf(item.element);
  items.sort((a, b) => a.rect.top - b.rect.top);
  for (let i = 0; i < items.length; i++) for (let k = i + 1; k < items.length && items[k].rect.top < items[i].rect.bottom - 2; k++) {
    const [a, b] = [items[i], items[k]], both = cross(a.rect, b.rect);
    if (a.layer !== b.layer || both.right - both.left <= 2 || both.bottom - both.top <= 2) continue;
    if (a.element === b.element || a.element.contains(b.element) || b.element.contains(a.element)) continue;
    // A small control in the corner of a large one, for example "..." on a card. The texts of the large one are compared on their own.
    const within = (small, large) => controls.includes(small.element) && controls.includes(large.element) && small.rect.left >= large.rect.left && small.rect.right <= large.rect.right && small.rect.top >= large.rect.top && small.rect.bottom <= large.rect.bottom;
    if ((within(a, b) || within(b, a)) && a.element.offsetWidth * a.element.offsetHeight !== b.element.offsetWidth * b.element.offsetHeight) continue;
    // A transparent control that lies over its own row on purpose is named, so that the reader can decide.
    const empty = [a, b].find(item => !item.element.textContent.trim() && item.element.tagName !== "INPUT" && item.element.tagName !== "TEXTAREA");
    // A control behind its content is how a canvas takes a press on its background.
    if (empty && empty.element.offsetWidth * empty.element.offsetHeight > innerWidth * 200) continue;
    // One report for a control that covers many texts, for example a row that opens on a press.
    if (empty) { const known = covering.get(empty.element); if (known) { known.detail = `and ${++known.more} more`; continue; } }
    faults.push({ kind: empty ? "under-control" : "overlap", text: `${name(a.element)} ↔ ${name(b.element)}`, x: round(both.left), y: round(both.top), width: round(both.right - both.left), height: round(both.bottom - both.top), detail: "" });
    if (empty) covering.set(empty.element, Object.defineProperty(faults.at(-1), "more", { value: 0, writable: true }));
  }
  for (const [element, value] of restore) element.style.pointerEvents = value;
  return faults;
})()
