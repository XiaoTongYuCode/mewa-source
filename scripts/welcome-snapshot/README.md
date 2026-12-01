# Real Mewa UI snapshots

This developer-only preview renders the unchanged `src/App.tsx` tree, the real
`UIProvider`, and the same `styles.css`, `app-chrome.css`, and `theme.css` as the
application. No product markup or product styling is recreated here.

From the repository root:

```sh
node --import tsx scripts/welcome-snapshot/serve.ts
```

Open <http://127.0.0.1:4381/scripts/welcome-snapshot/index.html>. The real product
router changes that address to `/chat/welcome-tonight`. To recreate the marketing
capture, use a 1280 × 900 desktop viewport or a 390 × 920 phone viewport, at
device pixel ratio 2, with the browser's light appearance and reduced motion.
A separate browser/device emulation can select those standard media preferences;
the harness never overrides or hides product UI. Use a 900 × 900 viewport at
device pixel ratio 2 for the social composition as needed. The final social card
itself remains 1200 × 630.

The data in `fixture.ts` is fictional public dialogue between 你, 小夏, and Mewa.
It does not come from a user account or a database and is not an actual AI reply.
The snapshot is a real rendering of the UI with illustrative content.

`serve.ts` runs Vite on loopback only, ignores the normal Vite config and `.env`
files, disables HMR, and replaces imports resolving to `src/lib/client.ts` with
the local fixture adapter. That adapter never uses fetch, WebSocket, or backend
imports. It supplies the fixture and empty activity/approval state, permits only
local read-receipt bookkeeping, and rejects all other operations. The document's
Content Security Policy also blocks all connections. This server has no API
proxy, authentication, model calls, or live account connection.

This directory is not a production Vite entry and does not enter the shipped
application. Only the resulting product screenshots are published to
`public/welcome/assets/`. Re-run the preview and recapture when the actual
product UI changes.

The current selected example is 今晚不早睡: Mewa hosts a light turtle-soup riddle while both friends guess. The eight-message dialogue uses the classic Monopoly puzzle; its answer is not shown. Every question for Mewa keeps the actual group @ trigger. The taller captures preserve the full dialogue without altering production UI spacing.

## Rebuild the README previews

After `npm ci`, run the following commands from the repository root.

```sh
npx playwright install chromium
node --import tsx scripts/welcome-snapshot/capture.ts
```

The capture starts its own loopback fixture and writes English and Chinese JPEGs in light and dark mode under `docs/screenshots/`. The viewport is 1200 × 970 CSS pixels at 1.5× density. To use an installed Chromium binary, set `MEWA_BROWSER_EXECUTABLE_PATH` to its absolute path.
