# Product snapshots

The marketing product stage now uses snapshots of the actual application, not a separately recreated chat interface.

Source: `src/App.tsx`, mounted with the production `UIProvider` and the same `src/styles.css`, `src/components/app-chrome.css`, and `src/theme.css`. This renders the real navigation, conversation list, header, avatars, MessageContent, ReactionBadge, ReadReceipt, and composer. Do not reproduce those components with marketing-only markup or override their layout to match the old mockup.

A developer-only harness under `scripts/welcome-snapshot/` supplies fictional fixture data through an isolated client adapter. It does not authenticate, connect to the production API, open a real WebSocket, or call an AI provider. Production application files are unchanged. The harness is outside the production build entry points.

Exports:
- `product-preview.png`: desktop layout, 1280×900 CSS viewport, 2× image resolution.
- `product-mobile.png`: actual mobile chat layout, 390×920 CSS viewport, 2× image resolution.
- `product-social.png`: 900×900 CSS viewport, 2× image resolution, for the social card source.
- `mewa-social.png`: existing 1200×630 social composition, re-exported with the new product snapshot.

The main product stage uses a native `<picture>` with mobile art direction and meaningful alt text. It has no iframe or simulated controls. Closing CTA reuses the desktop snapshot. Fictional-data provenance is retained in developer documentation, with no test disclaimers on the formal marketing page. The legacy `/welcome/demo.html` is a noindex snapshot viewer; its old handwritten CSS and scene-switching script have been removed.

Capture in Chrome with light color scheme, reduced motion, and loaded fonts/images. Inspect the actual application before capturing. Hide browser-extension overlays only during capture and restore them afterwards. Export actual PNG bytes. Recreate snapshots after application UI changes; these files do not update automatically.
