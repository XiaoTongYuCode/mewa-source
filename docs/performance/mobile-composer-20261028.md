# Mobile composer alignment — 2026-10-28

The reported mobile input placed both controls 6 CSS pixels below the input text. The textarea had a 6-pixel block margin while the bottom-aligned controls had no matching inset. The very short keyboard layout also applied old relative offsets of −4/−6 pixels.

The controls now share the text inset; constrained keyboard layouts center the row without relative offsets. The shortest layout lets the composer shell fill the available width. Single-line height remains 48 px on mobile; multiline buttons align with the final visible line.

Manual geometry and screenshot verification used the real App with fictional, offline data and no production requests. Chromium and WebKit each covered 320/390/430 px widths in single-line, multiline, 400 px keyboard, 200 px tight and 100 px ultra viewport states: **30 mobile observations, 0 px final control/text offset, no horizontal overflow or page errors**. Four 1280 px desktop observations were identical before/after. Keyboard heights were simulated through VisualViewport; this is not a physical iPhone keyboard test.

Before/after measurements and WebKit screenshots are retained in the ignored local artifact directory `docs/qa/mobile-composer-20261028/`. The one-off verification driver remains outside the repository at `/tmp/mewa-performance-20261028/qa-composer-check.ts`. The existing offline snapshot client also exports the current cancellation helper so these preview tools can still load App.

No production release is claimed by this local verification.
