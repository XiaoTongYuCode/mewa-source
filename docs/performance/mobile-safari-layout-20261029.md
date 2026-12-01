# Mobile Safari investigation and billing layout — 2026-10-29

## Composer focus investigation

The user reports a single upward jump and recovery when focusing the composer in
iPhone Safari; Chrome on the same phone behaves normally. The iOS version is unknown.

Safari's input-reveal scroll and the app's viewport compensation are the leading
hypothesis, not a confirmed device-level diagnosis. `App.tsx` measures on focus,
VisualViewport resize/scroll, and window resize, then applies both height and
`offsetTop` to the fixed mobile shell. A delayed viewport notification can let
Safari pan the page before this compensation catches up. The composer already
uses a 16px mobile font, so undersized-input zoom is less likely.

Primary references reviewed:

- [React Aria's Safari scroll handling](https://github.com/adobe/react-spectrum/blob/main/packages/react-aria/src/overlays/usePreventScroll.ts)
  documents input-reveal scrolling even for fixed elements with root overflow hidden.
- [WebKit #218465](https://bugs.webkit.org/show_bug.cgi?id=218465)
  reports delayed VisualViewport scroll events and resulting position jumps.
- [WebKit #300523](https://bugs.webkit.org/show_bug.cgi?id=300523)
  records a related iOS 26 viewport regression; it does not establish this phone's cause.

## Second repair after the failed opacity workaround

The first deployed release, `409b00a`, temporarily hid the textarea on focus. The
user confirmed that the jump persisted. This workaround has been removed. The
existing `preventScroll` focus helper and already-focused guard remain.

With user approval, the real App was opened in iPhone 17 Pro Simulator Safari,
iOS 26.5 (23F77), with the native software keyboard and offline fictional chat data.
The original release reproduced the screenshot's upward jump:

- Initial shell height: 714px; composer top: 602px.
- Keyboard visible height becomes 377px.
- Window scroll jumps to 337px while `visualViewport.offsetTop` remains 0.
- The fixed shell's measured top becomes -337px, placing the composer at -14px.
- About 400ms later, `offsetTop` catches up to 337px and the composer returns to 323px.
- A separate hardware-to-software keyboard transition also exposed the height-source
  switch: visual height stayed at 377px while the shell jumped back to 604px.

The new implementation follows `window.scrollY` for iOS Safari and commits root-scroll
compensation synchronously before paint. It no longer waits for the delayed visual
offset. In portrait, Safari consistently uses the visible viewport height through the
keyboard animation. The existing landscape height fallback and rotation draft-preservation
behavior remain. Other browsers retain their height/offset calculation. No editor is
hidden, remounted, or refocused to implement this compensation.

Validation:

- The original native focus trace had 24 animation-frame samples with the composer
  above y=0. Final native keyboard open/close/reopen observations had 373 frame samples,
  zero misplaced frames and shell top exactly 0. Heights were 714px and 377px.
- Chinese draft text remained present after keyboard dismissal, re-entry and rotation.
- A replay through the actual App verifies immediate scroll compensation while visual
  offset is stale, delayed-offset arrival, reverse lag during dismissal, and changing
  innerHeight with a stable visible keyboard height.
- Safari/iOS Chrome contexts in WebKit, Android Chrome in Chromium, and desktop
  WebKit passed focus, selection, draft and 13 synthetic viewport observations with
  no page errors. Node 24 production build and `git diff --check` passed.

Limits: simulator verification is not a result from the user's physical iPhone or its
unknown Safari version. Very short landscape viewports can still leave too little
space above Safari's input accessory bar; this pass preserves the existing landscape
fallback. The native recording tool failed to save video; event/frame telemetry and
browser test receipts are retained in the ignored `docs/qa/mobile-safari-20261029/second-pass/`.

## Billing layout correction

The mobile billing page explicitly occupied grid row 2, which is now reserved for
bottom navigation. Short tabs therefore left the main row empty and overlapped the
navigation. Both Chromium and WebKit reproduced this using the real App and offline
fictional billing data. At 390 × 844, a one-order page began at y=597, with its header
at y=617 and navigation also at y=597.

Billing now occupies row 1. Its content has a mobile minimum height of 100%, and
the shared tab panel flexes into the remaining space. Long panels still scroll.
The same case now starts at y=0, the header at y=20, and navigation at y=788.

Validation: `npm run build`, `git diff --check`, and 70 browser layout observations
across Chromium/WebKit, 320/390/430px portrait, 844 × 390 touch landscape and 1280px
desktop. All four tabs, zero/one/twenty orders, reachable content bottoms and no
horizontal overflow were checked. No page errors. A WebKit screenshot was inspected.
The temporary driver, measurements and screenshots remain under the ignored
`docs/qa/mobile-safari-20261029/` directory. Production release verification is recorded separately after cutover.
