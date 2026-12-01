# Public search indexing

The canonical public pages are `https://mewa.site/`, `/about.html`, `/privacy.html` and `/terms.html`.
`/welcome/` remains a marketing-page alias with the homepage canonical. Vite copies `public/robots.txt` and `public/sitemap.xml` into `dist`.
Express serves those files before the SPA fallback; missing files return 404.
Public responses carry an absolute HTTPS `Link: <…>; rel="canonical"` header.
The three static information pages also contain HTML canonical links. The shared
SPA shell deliberately has no HTML canonical: private deep links must not all
declare themselves to be the homepage. The standalone `/welcome/` marketing page
uses the homepage HTML canonical and social metadata. `/welcome` redirects with 308 to
`/welcome/`, preserving queries; query-bearing pages stay noindex. Its same-origin
product illustration `/welcome/demo.html` is frameable only on the same origin;
all application and private pages retain `X-Frame-Options: DENY`. Preview-only
demo and social composition HTML are not indexable. `/welcome/assets/` contains
public image assets and is crawlable.

Private routes, API responses, admin and query-bearing URLs carry
`X-Robots-Tag: noindex, nofollow`. robots.txt avoids crawling private route families
and root query strings, while public assets (including versioned favicon URLs)
remain crawlable. robots.txt is **not an access control**. A crawler blocked by robots
cannot read a noindex header; session, membership and administrator authorization
remain the privacy boundary. These changes do not expose private content or alter
authentication, cookies, CORS, trusted proxies or WebSocket checks. The sitemap
contains no account IDs, invitations, conversations, attachment URLs or tokens.

The only API crawl exceptions are the existing `/api/auth/session` and
`/api/auth/google/status` GET endpoints needed by the anonymous login screen.
They still carry noindex; an anonymous session response contains `user: null`.
These exact rules do not allow crawling chat/account APIs or query variants and
do not change what any endpoint authorizes or returns.

## Homepage and login entry

Anonymous visits to `/` receive the complete static landing page. Its actions enter
`/chat`, where the existing authentication screen handles login. Verified sessions
receive the application at `/`; authenticated responses are noindex. Root responses
use `Cache-Control: private, no-store` and `Vary: Cookie`. Revoked or forged cookies
cannot bypass this decision. Campaign query parameters still show the landing;
existing invitation, conversation, Google callback, payment-return and demo-user
links enter the app so their workflows remain intact. Vite uses the local backend's
session endpoint for the same choice, falling back to the landing when it is offline.

## Incident: 2026-10-16

The signed-in Search Console domain report lists one affected URL:
`http://mewa.site/`, “Blocked due to access forbidden (403)”. URL inspection showed
the last crawl as **Oct 13, 2026, 7:36:32 PM** (Search Console displayed time;
timezone was not shown), Googlebot smartphone, crawl allowed **Yes**, page fetch
**403**, user-declared canonical **N/A**. Discovery reported a temporary sitemap
processing error. The report already showed validation started on Oct 16 before
this investigation; no new validation or indexing request was submitted.

A read-only **Test live URL** on Oct 16 showed **10:22:28 AM** (displayed time),
Google Inspection Tool smartphone, crawl allowed **Yes**, page fetch **403**.
This confirms an ongoing public HTTP entry failure, not just stale reporting.

Independent HTTP requests from the Mac, through its existing proxy, with the
explicit proxy disabled, and pinned to the documented ECS IP, returned **403**,
**Server: Beaver**, a **640-byte HTML** body titled
**Non-compliance ICP Filing**, with an Aliyun `beian-block` iframe. There was no
HTTPS redirect. This is evidence of an upstream ICP blocking response, not an
application permission denial. The original Oct 13 response body and production
access logs are unavailable, so its precise historical response cannot be proven.

Google public DNS resolved `mewa.site` to the expected production address.
The Mac's ordinary resolver returned a local `198.18.*` virtual address, so the
IP-pinned probe preserved the original Host and TLS SNI to avoid relying on that
DNS result. HTTPS to the pinned IP also failed during TLS establishment. These
Mac probes do not establish behavior from every location; the Google live test
provides independent evidence for the HTTP 403.

The earlier independent Oct 15 check reported HTTPS homepage 200 via Caddy and
robots.txt/sitemap.xml returning the same 1192-byte SPA shell. At the time of this
Mac investigation HTTPS requests instead failed during TLS establishment. Treat
those observations as different times and network paths, not contradictory proof
that HTTPS is universally healthy. Missing crawl files and the catch-all SPA
fallback are confirmed in source; fixing them does **not** resolve the upstream
403 or a TLS failure.

## Infrastructure boundary and next action

The current source and remote main were `55c46165ab067105759973b4b26c3726faeb597c`.
The ECS runbook describes the resident application behind Caddy. Both tracked
Caddy templates rely on automatic HTTP → HTTPS redirection; neither has a public
GET deny rule. `services/ecs-bridge/build.mjs` forwards all paths to
`https://ecs.mewa.site` with no-store. The top-level Vercel Services config is a
legacy serverless configuration, not the main ECS frontend release path. Do not
deploy it to try to repair this incident.

The live Caddy file, ECS release and provider filing/access status were not read:
the required SSH password was not available to this task. No credentials were
requested, changed or extracted. No DNS, filing, firewall, security, access or
production configuration was changed, and no release was performed.

The owner/operator must verify the domain's filing/access association with the
hosting provider and resolve the upstream block through the provider's supported
process. Do not disable security controls or add a crawler bypass. Once cleared,
check the actual Caddy configuration and confirm port 80 returns 301/308 to the
HTTPS homepage, with a valid TLS handshake and final 200. Any provider/DNS/hosting
or production change requires separate authorization and a concrete reviewed plan.

Publish this application patch only after code review and explicit release
authorization, following `ecs-deployment.md`. Check for another active deployment
before switching releases. The original checkout is not modified by this task.

## Verification

```sh
# Node 24; isolated test data, no real email/model calls
node --import tsx --test server/indexing.test.ts server/auth.test.ts
npm test
npm run build

# Read-only checks AFTER infrastructure repair and application release.
# Nonzero exit means release acceptance has failed.
node scripts/check-indexing.mjs https://mewa.site
```

The checker verifies HTTP → HTTPS, public MIME types and canonicals, the exact
public sitemap, noindex on private shells and anonymous API rejection. It checks
ordinary and Googlebot User-Agents; a spoofed User-Agent does not reproduce a
verified Google IP. Re-run Search Console **Test live URL** on the public HTTP and
HTTPS homepages afterward. Keep the existing validation's status in view; never
request indexing for private URLs. A successful HTTP response does not guarantee
Google indexing.

References: [Google HTTP status handling](https://developers.google.com/crawling/docs/troubleshooting/http-status-codes),
[robots.txt boundaries](https://developers.google.com/search/docs/crawling-indexing/robots/intro),
[canonical HTTP headers](https://developers.google.com/search/docs/crawling-indexing/consolidate-duplicate-urls).
