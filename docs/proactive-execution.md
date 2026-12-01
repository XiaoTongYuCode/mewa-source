# Proactive execution and queued notifications

Autonomous reviews run in the companion's main chat. Side chats accept direct
requests, return results from explicitly delegated tasks, and deliver reminders
the owner scheduled. They are excluded from unsolicited wakeups and deliveries,
including work queued before this rule. A request to stop follow-ups pauses the
chat's active work and clears its next review time.


## Continuous attention and Ideas

The owner's main private chat has two discovery lanes. Quiet Ideas maintenance
gets two separate daily evaluation slots, a 12-hour revisit, a compact prompt,
and a 4,096-token initial output limit. A truncated response gets one metered retry
up to the configured model/task ceiling; partial calls are discarded and completed
tool receipts are retained. It reads conversation evidence, memory, existing
Ideas and work; it cannot create work, browse, execute code or send chat messages.
Each saved suggestion still passes the independent evidence review. Its budget
is separate from the four executing discovery runs and 24 work evaluations per
day, so a waiting job cannot consume every opportunity to keep Ideas useful.

Review includes adjacent exchanges around historical source messages, not only
the citation and latest chat. It separates unconfirmed progress from failure and
allows optional ideas from established interests without treating them as tasks.
Incorrect assumptions in a candidate must be corrected before it is displayed.

Discovery continues without a new owner message. After 14 inactive days, executing
discovery slows to a daily revisit; side chats do not spend the main chat's
discovery slots. Both lanes retain credit holds, ownership checks, cancellation,
deduplication and notification limits. Ideas are grounded options, not permission
to start the proposed work. Accepted/dismissed ideas stay closed; an expired
unaccepted suggestion can be re-evaluated under the same identity.

The Ideas page reports review/paused/credit/unavailable states and offers a
rate-limited, idempotent owner-triggered review. It never fills empty space with
invented personal suggestions. A credit hold is shown in the companion settings
too; enabled attention is not the same as a funded model run.

## Execution and delivery

Proactive work has no total execution deadline or tool-count ceiling. Healthy
model-response activity and genuinely new tool evidence can continue indefinitely.

The provider detects repeated observations: it hashes factual tool results while
ignoring receipt IDs, clocks, cache hints and revision-only changes. Different
search wording returning the same facts is still the same observation. New
evidence, new pages or changed file/code content reset stagnation; recurring old
observations without intervening progress end the current wake. The repeat
threshold confirms an evidence cycle, not a maximum length for productive work.

Before stopping, the provider saves a private checkpoint containing recent tool
arguments and observable results, never model reasoning. Bound work exposes the
checkpoint through `get_work` and `read_work_result(field=progressCheckpoint)`;
unbound checks retain it in the scoped tool-result store. Stalled work waits six
hours and resumes from that checkpoint. A checkpoint is not a completed artifact
or a user notification.

`CREDIT_INSUFFICIENT` persists an owner-wide hold in wake policy. Restarting,
changing a work fingerprint or reaching another five-minute retry deadline cannot
replay the failed run. Lightweight account lookups check whether the failed
reservation can now be funded. Legacy tool errors without a reservation amount
wait for an actual increase in available balance. Once funded, a new check may
continue from saved progress; failed actions are not replayed. A checkpoint write
failure must never mask the credit error or re-enable automatic paid attempts.

Quiet hours gate notification delivery only. Work may finish overnight and its
durable result remains `ready`. Morning delivery reuses that result without model
regeneration or available credits, including after restart. Existing ownership,
source validity, notification cooldown, daily notification limits and same-work
notification coalescing continue to apply.
