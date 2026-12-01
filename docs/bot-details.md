# Partner details

## Reference and scope

The user-provided Muse screenshots guide the four-tab sidebar: activity, approvals,
upcoming tasks, and identity. We checked the installed Codex app-server protocol
and these first-party references on 2026-10-10:

- [Codex App Server](https://learn.chatgpt.com/docs/app-server): separate runs/items,
  stable IDs, explicit final status; approving an action is distinct from completion.
- [Codex memories](https://learn.chatgpt.com/docs/customization/memories): reusable
  context and preferences require inspection and correction.
- [Grok approvals](https://docs.x.ai/grok-bot/approvals-security-and-privacy): show
  the concrete action and scope before approval; resolved requests cannot replay.
- [Grok routines](https://docs.x.ai/grok-bot/skills-routines-and-automations): show
  schedule, timezone, next execution, recent result, pause/edit/test controls.
- [Grok bots](https://docs.x.ai/grok-bot/bots): separate identity from memory.

SOUL is the requested Mewa/Muse product concept, not a universal Codex/Grok standard.
Mewa currently executes scheduled **text replies**; it does not provide browsing,
mail, purchases, or external automation tools. The server must remain running.

## Data and permissions

`server/agent-workspace.ts` persists workspace data in the existing atomic JSON
store. `/api/agents/:id/workspace` is owner-only. Main prompt, SOUL, and memory are
injected only into a two-member direct conversation initiated by that owner.
Friends and groups receive the public biography; they cannot inspect the private
workspace. Fixed privacy and tool rules remain above editable identity content.

Identity edits use a shared revision for compare-and-set. Conflicting edits keep
the user's draft visible. Memory can be edited or cleared, and each update is
audited without copying private memory into the activity summary.

## Agent tools

| Tool | Behavior | Avatar behavior |
|---|---|---|
| `display_expression` | One expression per reply, then restore the current automatic state | Explicit expression has highest priority |
| `update_memory` | Owner's private chat only; save explicitly shared stable preferences with revision check | Tool execution uses `orbit`, then returns to thinking |
| `create_schedule` | Owner's private chat only; immediately creates an active reminder or text task without approval | Tool execution uses `orbit`, then returns to thinking |

Scheduled runs read identity but cannot use either private write tool. Tool side
effects use stable run/tool-name idempotency, including after model retries that
produce new tool-call IDs. Credentials are rejected from memory and task prompts.

## Approvals and schedules

Approval records show the task content, time, timezone, private-chat scope, and
expiry. Approval creates the schedule; it does not mark the task executed.
Repeated decisions are idempotent; rejected and expired requests cannot execute.
Creating a task directly in the editor is the owner's explicit action.

Schedules support once, daily in an IANA timezone, and intervals of 1 minute to
7 days. Users can edit, pause, resume, delete, or test a task. Test runs preserve
the original arrangement. Running tasks cannot be edited concurrently.

Execution writes a durable claim before invoking the model, caps concurrency,
and commits delivery and claim completion together. Transient result-save errors
retry the already generated result without repeating the model. Interrupted runs
are paused after restart for inspection. Missed recurring occurrences do not
produce an outage backlog. Daily scheduling handles daylight-saving gaps and
avoids repeating a local date during a clock rollback.

## UI and verification

The own-partner settings button is an accessible icon-only 40 px control.
The detail profile avatar is 136 px. Its identity-row pencil opens the main-prompt
editor; SOUL and memory appear as two shader cards directly below, at one-third
playback speed. Opening partner details hides the direct-chat header's avatar and
name; closing details restores them and the original header spacing.
Direct-chat agent SVGs are 84 px; their Bloub viewBox still preserves animation
space around the body. Conversation rows have zero left padding, and filter
buttons are 32 px tall with expanded hit areas.

The details sidebar is 360 px on desktop, overlays below 1051 px, and fills the
screen below 601 px. It supports keyboard tab navigation, Escape, focus return,
reduced motion, loading/error/empty states, and bounded list rendering.

Run `npm run build` and `npm test`. For disposable browser integration testing,
run `node --import tsx scripts/qa-agent-details.ts` after building. The local stub
exercises the actual provider tool loop, workspace API, persistence, scheduler,
and browser UI without using live credentials or sending email. In the fixture,
send messages containing `记住`, `提醒`, or `眨眼` to test each tool.
