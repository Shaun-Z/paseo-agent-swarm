# UI bench

Takes pictures of the plugin's real surfaces in headless Chromium and measures them. It needs no daemon, no token and no model turn, and it opens no port. It is a development tool: it is not part of the plugin, and `npm test` does not run it.

```bash
node tests/ui-bench/start.mjs --out /tmp/pictures                   # every picture, with the checks in checks.json
node tests/ui-bench/start.mjs --only dashboard-8,feed-380 --sheets  # some pictures, with contact sheets
node tests/ui-bench/start.mjs --surface kernel,shadow               # every picture of some surfaces
node tests/ui-bench/start.mjs --only dashboard-8 --motion           # with animations; the normal run asks for reduced motion
node tests/ui-bench/start.mjs --only dashboard-8 --theme theme.json # writes Paseo's colours and sizes too
```

It needs an installed Paseo, Chromium and `npm install`. `rolldown`, which bundles the bench, comes with vitest. Run one bench at a time.

## How it works

- **Host:** the web app of the installed Paseo provides React, React Native Web, `Modal`, `Icon`, the inputs, the toasts and the themes. The bench reads it at run time and copies nothing from it into this repository. `paseo` must be on the PATH, or `PASEO_WEB_UI` must name the folder `…/@getpaseo/server/dist/server/web-ui`. The bench finds modules by what they export. It stops with a message if a Paseo version no longer has them.
- **Plugin:** `index.client.tsx` runs unchanged and registers its panels. Only `@getpaseo/plugin/client` is replaced (`sdk-client.tsx`).
- **Data:** `data.ts` and `scenes/` hold made-up swarms. Every RPC answer must fit the real contract. Otherwise the picture is reported as failed.
- **Probe:** `probe.tsx` is not a surface of the plugin. It shows controls of the SDK, and the plugin's own components from `client/kit`, inside a panel and a dialog.
- **Keyboard:** a step of a scene can press a key and name what has the focus afterwards. `kit-keyboard` and `kit-dialog-keyboard` do that in the real browser.
- **Clock:** it starts at a fixed time, so that two runs can be compared.

## What is not like the real app

- The panel fills the window. Paseo's own sidebar, tabs and headers are missing, so a panel next to the sidebar is narrower than the window.
- Debian has no system UI font. `fonts.conf` uses Piboto (a Roboto), so texts are a little wider or narrower than on macOS and Windows. Chinese and Japanese use Droid Sans Fallback. For Korean pictures, set `UI_BENCH_FONTS` to a folder with Noto Sans CJK; without a Korean font these pictures are reported as failed.
- Scrollbars are hidden, and a long page is pictured at its full height.
- The pictures show the web app. The phone apps draw the same components natively, and nobody has compared the two.

## Checks

| Kind | Meaning |
|---|---|
| `cut` | Text is cut off without dots |
| `shortened` | Text ends in dots on purpose (`numberOfLines`) |
| `outside` | Text runs out of its box or out of the window, or a control runs out of the window |
| `overlap` | Two texts or controls share a spot |
| `under-control` | A text shares a spot with an empty control, for example a click area over a whole row |
| `layer` | An open tip, menu or dialog is covered at a corner, or is partly outside the window |
| `menu-row` | A row of an open menu is lower than 36 px, or 44 px in a narrow window |
| `no-tip` | The pointer is on an icon button and no tip opens. Only pictures with `sweep` in `pictures.ts` |
| `line` | A line of the graph runs through a text that has no ground of its own |
| `uneven` | Two fields side by side do not line up |
| `colour-only` | A check box or radio button shows "on" by its colour only |
| `no-state` | A check box, radio button or switch has no state for assistive technology |
| `wrapped` | The word of a button, a badge or a tab takes more than one line |
| `small` | Text below 11 px |
| `contrast` | Contrast below 4.5:1. Disabled controls are named as disabled |
| `target` | A control below 32 px at a width of 380 px. Not the members on the map: it takes a tap within 22 px of a member at every zoom |

Look at the picture before you call a result a fault.
