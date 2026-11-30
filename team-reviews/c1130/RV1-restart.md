# RV1 restart regression review

**PASS — restart test change only.** Reviewed product commit
`983fdf6141c53e702d05f8faab371d79cebb243f` on Windows with Node 24.18.0.

The change freezes the test's readiness deadline clock while retaining real
`setImmediate` ordering. Both shutdown paths still assert `shutdown-requested`,
no physical replacement, and closure and listener release for the original child.
The mock is reset after the test. There is no retry, timeout increase, assertion
relaxation, or production code change.

- `node --test tools/scripts/local-staff.test.mjs` exited 0, 66 passed and none skipped.
- `node --test --test-concurrency=1 tools/scripts/local-staff/restart-supervisor.test.mjs tools/scripts/local-staff/staff-restart-adapter.test.mjs`
  exited 0 in 20 consecutive runs. Each run passed all 23 tests with none skipped.
  The series ran under concurrent machine activity, with sampled CPU load at 77–82%.
- Prettier 3.9.5 check of the changed test and `git diff --check` exited 0.

This review does not verify the owned target, README walkthrough, served restart,
session recovery, or integrated public gate. No blocking finding for this test change.
