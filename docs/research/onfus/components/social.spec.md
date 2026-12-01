# Social preview composition

Targets: public/welcome/social.html and assets/mewa-social.png.
Static fixed1200×630 canvas, matching observed Onfus OG dimensions. Reference docs/design-references/onfus/social-reference.jpg. No user interaction; source has noindex/nofollow.

Original reference: white logo upper-left, large left-aligned headline and supporting paragraph, blue halftone backing, product window right with lower fade. User wants Mewa-specific content, so use original wave mark and current chat presentation.

Mewa composition: background#315da8 with original SVG wave dots. White logo146px wide at62/76; Chinese h1 42px/1.4 at62/195; description19px/1.8. Domain lower-left. Product screenshot has a 900×900 logical viewport, captured at 2× (1800×1800 PNG), placed at550/92 and scaled0.72. The extra height preserves the real app header and conversation. Subtle bottom fade, no decorative or test-content label. Output actual1200×630 PNG at device pixel ratio 1, not HTML as a crawler image.

Product scene is the unchanged production App rendered with the same offline 今晚不早睡 fixture as the page snapshots. All avatars, messages, receipts and composer come from the existing application, not a handwritten mockup. Source: scripts/welcome-snapshot/README.md. Capture after assets finish loading, no extensions in pixels. Metadata root and welcome reference absolute HTTPS image URL with MIME/dimensions/alt. Local output verification does not establish live platform cache behavior.
