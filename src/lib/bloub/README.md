# Bloub animation engine

Vendored from [jeremy-prt/bloub](https://github.com/jeremy-prt/bloub) at commit
`b4bb3c1b5f93c7b87a2e8d620f667c4093d97749` (MIT, Jérémy Perret, 2026).
The complete license is retained in [LICENSE](./LICENSE).

These framework-independent sources retain the upstream 14 animation states,
8 body shapes and 12 colors. The internal `swirl` transition is not an agent tool
choice. Mewa uses a React SVG renderer and an event-driven behavior controller
instead of the Vue demo and its automatic timeline. Rest-expression presets are
engine dependencies only, not user-customizable settings in Mewa.

Local adaptation: `BotEngine.setState` accepts an optional `replay` argument to
restart the same one-shot expression smoothly from the currently rendered pose.
