# Umami analytics

Mewa uses the existing Umami Cloud account, US region, with website `Mewa`
(`mewa.site`). Dashboard:
https://cloud.umami.is/analytics/us/websites/ccc6954d-2d0b-4457-859a-01183e3fa77f

The public website ID is `ccc6954d-2d0b-4457-859a-01183e3fa77f`. This is not an
account credential. No API token or server-side analytics service is required.

`public/analytics.js` loads the official `https://cloud.umami.is/script.js` on
`mewa.site` and `www.mewa.site`. It is included by the application shell, welcome
page, About, Privacy and Terms. Local development, preview hosts, the admin entry
and the embedded welcome demo do not load it.

Only pageviews are enabled. Umami tracks SPA push/replace navigation; the loader
also handles browser Back/Forward. The before-send hook constructs an allowlisted
payload, removing search parameters, fragments, user IDs, custom event data and
dynamic titles. Chat/profile IDs become `:id`; unknown paths become `/not-found`.
External referrers retain only their origin. Internal referrers use the same path
sanitization. No session replay, heatmaps, user identification or custom events
are enabled. Browser Do Not Track prevents loading the tracker. Umami's
`localStorage['umami.disabled'] = '1'` opt-out remains supported by its script.

To disable collection, remove the `/analytics.js` includes and deploy. A blocked/unavailable tracker does not block Mewa.
Change the public website ID and domain allowlist in the loader if moving accounts.

Verification: run `npm test` and `npm run build`, visit the deployed homepage and
application, and verify the visits in the Umami dashboard. Verify that URLs use
route patterns rather than private IDs. The regression tests cover privacy
filtering, host/DNT/frame guards, duplicate loading and Back/Forward handling.

References: [tracker configuration](https://docs.umami.is/docs/tracker-configuration)
and [tracker functions](https://docs.umami.is/docs/tracker-functions).
