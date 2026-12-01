# Ideas and goals design QA

Date: 2026-10-21

Final result: passed.

Reference: user-provided Muse screenshots and the signed-in Muse Ideas and Goals pages. Scope is Mewa's new pages and inline reply choices; existing Mewa branding and navigation remain appropriate to this application.

## Visual acceptance

- Desktop: 1440 × 950. Source and final implementation screenshots were inspected together. Centered content, 34 px title, open list rows, 16 px row titles, 14 px descriptions, category spacing, goal checkboxes, green tracking status and trailing menus follow the reference hierarchy.
- Mobile: actual 390 × 844 device emulation, checked through the page viewport. Lists wrap without horizontal overflow; six navigation items remain accessible. Goal menus stay visible on touch screens.
- Ideas use five generated transparent 3D illustrations, trimmed and exported at 144 × 144 as WebP. No private Muse content is shipped. Preview records are fictional and isolated from production.
- Goal creation has the seven reference categories. Categories now open a compact introduction dialog, then a conversation beside the goals page. Tracking and completed history use the same durable work records.
- Reply options remain inside the assistant bubble as stacked, full-width, dashed rounded buttons. A click sends the selected text with its question reference; duplicate submission is suppressed and the existing composer draft is preserved.

Evidence is in the ignored local folder `docs/qa/20261021-muse-proactivity/`: `muse-goals-reference.png`, `muse-ideas-reference.png`, `goals-muse-desktop-final.png`, `ideas-muse-desktop-final.png`, `goals-muse-mobile.png`, `ideas-muse-mobile.png`, `quick-replies-mobile.png`, and `quick-reply-sent.png`.

## Interaction acceptance

Browser checks covered category-based creation, opening details, pausing a goal, entering completion evidence, completed history, reply-option sending and mobile navigation. No browser console errors were observed. Server tests separately cover ownership, stale revisions, acceptance idempotency and persistence.

## Corrections and boundaries

- Fixed an inherited image outline that boxed the 3D illustrations.
- Reduced excess goal row padding to align the creation section with the reference.
- Kept menus visible on touch devices.
- Different text lengths change row heights. Real user data determines sections; no fabricated suggestions are inserted to imitate the reference screenshot.
- Goals use equivalent outlined icons; the generated idea illustrations reproduce the soft 3D visual language rather than copying Muse assets.

No unresolved P0, P1 or P2 design issues found in the inspected surfaces. Production functionality and deployment evidence are recorded separately from this visual acceptance.

## Secondary interaction alignment — 2026-10-21

Final result: passed.

- Compared the live Muse reference and Mewa at the same 2560 × 1262 viewport: centered 600 px idea dialog, selectable components with green checks, explanation, circular overflow trigger and full-width blue start button. The compact goal introduction is 420 px wide. Different real content determines height.
- Both idea menus provide start, more like this and not interested. Escape closes the nested menu before the dialog. Preference feedback persists without starting work; selected components are retained when feedback refreshes the idea.
- Starting a selected bundle creates work containing only the selected instructions. Empty selection is disabled; repeated acceptance is idempotent; changing the selection after acceptance is rejected.
- Goal category selection starts with an explanatory dialog, then opens chat on the left and goals on the right. The existing private chat stores the messages. The new view can show messages from that goal discussion; it is not a separate persistent conversation. Initial intent is clarified before a goal is created.
- Verified divider keyboard resizing, maximize, close/reopen, mobile navigation and draft preservation. Short conversations sit near the composer, matching the reference. Fixed a floating-header pointer-events issue that initially prevented mobile return.
- At 390 × 844, the dialog and composer fit without horizontal overflow. The chat uses the full content width and returns to the goals page. Browser error log was empty.
- The local preview uses isolated fictional records and a mock model. No real user idea was accepted or dismissed and no real goal was created during UI QA.

Evidence: `docs/qa/20261021-secondary/muse-idea-modal.png`, `mewa-idea-modal-final.png`, `mewa-idea-menu-final.png`, `muse-goal-intro.png`, `mewa-goal-intro-final.png`, `mewa-goal-split-final.png`, `mewa-chat-mobile-final.png`.

Validation: TypeScript and production build passed. Full suite: 858 passed, 2 skipped, 0 failed. Focused idea/integration tests: 13 passed, covering ownership, component selection, idempotency, feedback persistence and failed-save rollback.

## Completed-file delivery — 2026-10-21

Final result: passed for the inspected local UI. Production acceptance is separate.

Reference: user-supplied Muse Chat screenshots from 2026-10-21 06:24 UTC, showing the Resend document thumbnail and side-by-side Markdown reader. No Muse private document content or branding is shipped.

- Desktop viewport 1440 × 900: compact document thumbnail and filename caption below the assistant message; chat remains on the left, readable document with a restrained toolbar on the right. Headings, tables, lists and code preserve the reference's hierarchy. The app's own navigation and companion branding remain.
- Mobile viewport 390 × 844: reader uses the full viewport, toolbar remains usable, tables fit or scroll within their container. Closing returns focus to the original card and preserves the chat.
- Verified card opening, authenticated content load, source/preview switching, download, keyboard divider resizing (50% to 52%), full screen, return and close. Full-screen/mobile background is inert and keyboard focus stays in the reader. No console warnings/errors observed.
- Corrected the compact preview's table/code typography and the chat grid column when the conversation list is hidden. Rechecked final screenshots after correction.
- Local fixture is explicitly fictional UI acceptance content. It exercises real application rendering and file API, not real research quality. Current viewer is read-only and supports Markdown/text/code; document editing and arbitrary binary previews are outside this delivery.

Evidence (ignored, local): `docs/qa/20261021-deliverables/desktop.png`, `mobile.png`, `mobile-card.png`. Source reference is the user attachment in this chat; no local source-image path was supplied for that screenshot.
