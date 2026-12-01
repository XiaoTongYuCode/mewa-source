# Admin usage reset acceptance — 2026-10-22

- Protected `/admin.html` → 重置 lists all accounts, actual current credit periods,
  plans and used/allowance progress bars. Zero-use accounts remain visible.
- Hold duration is **5,000 ms**. Pointer hold for 4,000 ms then release left
  balances unchanged. Holding for 5,050 ms entered loading, then a green check.
- Keyboard Space short press did not submit; holding Space/Enter for five seconds
  submitted. The same flow passed with reduced motion enabled.
- The button contracts from pill to spinner and cross-fades to a measured SVG
  check stroke. Release interrupts the fill; every new gesture starts at zero.
- Mobile 390 × 844 dark layout had document scrollWidth 390. Navigation labels
  stayed on one line with horizontal scrolling, all targets at least 44 px.
- API failure returned to the hold state; repeating the gesture after recovery
  succeeded. Feedback uses reserved space, and row order stays stable on reset.
- Financial tests cover current-period scope, unchanged historical events and
  future annual months, preserved reservations and later settlement, immutable
  consumption for refund eligibility, batch rollback, stale previews, concurrent
  admins and idempotent retry that cannot erase charges after the first request.
- HTTP checks cover admin authentication, same-origin mutation and strict payloads.

Validation: 40 commerce/HTTP tests passed on a disposable PostgreSQL database;
full suite 917 passed / 2 skipped; production build and type checking passed.
The actual write flow was tested only against disposable local accounts. Production
acceptance verifies authenticated preview and deployed assets without resetting
real users' balances.
