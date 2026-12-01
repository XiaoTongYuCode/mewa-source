# Landing composition

Targets: public/welcome/index.html, tokens.css, style.css.
Reference screenshots: docs/design-references/onfus/desktop.png and mobile.png.
Interaction model: native anchor navigation, sticky header, existing /chat CTAs. No autoplay, scroll hijacking, collapsed FAQ or fake application actions.

Measured Onfus: 1152px centered rail and1px light borders; header65px; Inter600 h1 60/75px desktop40/50px mobile; Hero96px vertical padding; button44px pill; stage40px desktop16px mobile;padding bottom0; inner radius14px; blue#3a60aa; h2 30/41.25px, h3 18/24.75px; three-column feature/FAQ grid; compact CTA and footer.

Intentional Mewa adaptation: native Chinese system typography; header65px; h1 60px desktop53px mobile; readable13–14px lower body copy; actual Mewa logo/blue; original halftone#315da8. Hero heading uses two lines: 一起聊想更多 / 您的AI与朋友社区. Description 把朋友和 AI 伙伴，带进同一场对话。从今天的小事，到下一个好主意。 Three features: personal companion, group conversation, and ideas made concrete; no numbered labels. Six factual static FAQ entries; no fabricated price or usage numbers. Closing CTA 一起聊聊？ and existing about/privacy/terms links.

DOM: header > shared rail; main rail contains hero, responsive picture product-stage, features intro/grid/divider, FAQ intro/grid, blue closing CTA; footer same rail. Product frame displays actual App snapshots, with a separate mobile crop. Alt text describes the group conversation; public copy contains no test or sample disclaimers and no ornamental caption strip. Closing reuses product-preview.png in a decorative overflow crop with empty alt and aria-hidden.

Responsive: <=900 tighter grid/gutters; <=700 navigation links hidden, header keeps login/CTA, product has16px gutters, steps stack, FAQ1column; <=380 login hidden. No horizontal document overflow at320/390/768/1440. Focus rings, skip link, reduced-motion override. Links native and buttons have150ms interaction only.

Assets: authentic /brand/logo.svg, original assets/halftone-wave.svg and assets/footer-halftone.svg, engine-exported companions, rendered product-preview.png. No runtime reference-site resources.

Refinement, 2026-10-19: No decorative eyebrow, uppercase microheading, 01/02 index, hero margin slogan, or redundant product caption. Shared 24px text gutters. Closing CTA 380px desktop / 320px mobile, with upright product crop at left:50% / top:48px, hidden on mobile. Footer uses brand, two-line description, a verified help@mewa.site contact link, compact inline legal links, and original blue halftone terrain fading into white. Footer landscape overlaps the content by96px desktop /48px mobile; text stays on the light part. No fabricated origin badge.
