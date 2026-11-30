# RV3 review of the staff filing refusal

**PASS for the scoped independent replay** at product commit
`9e89fdaf03f4e46d8453fb613751f03fcf162be8`.

The lane owner handed off exclusive client access to a disposable synthetic
loopback fixture with scaffolded document filing and an app-only renewed staff
session. The independent reviewer used a separate Chromium profile and a new
report on 2026-11-30 with Node 24.18.0 and pnpm 11.9.0. Only the filing-refusal
case ran. Playwright reported one pass, one result, no retries, no skips and no
failures. Assertions and timeouts were unchanged.

The portable denied readback exited 0 for that same report and fixture. It
matched the browser's origin, intake, document, work item and denial audit ID.
The restricted application role found the document quarantined, zero persisted
versions and two matching audit rows, including the committed filing denial.
The 120-byte stored object matched its recorded SHA-256 and the other tenant saw
zero matching rows.

An earlier independent attempt on the same product SHA observed the expected
filing refusal but timed out at post-refusal refresh, before a denied readback
could run. The later pass is a separate observation, not proof of the earlier
timeout's cause or a rerun of the other seven browser cases.
