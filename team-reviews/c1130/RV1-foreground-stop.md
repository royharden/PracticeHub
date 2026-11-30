# RV1 foreground shutdown review

**PASS — static and focused checks only.** Reviewed product commit
`c80ab35d663cdc23aed6410c1e20634d700b671e` on Windows with Node 24.18.0.

The documented foreground `stop` command uses the same retained-handle stop
routine as the signal path. It reports success only when the owned handles'
close receipts are complete. It does not infer custody from a PID or port or
weaken the unowned, error, refused-stop, or deadline checks. The existing signal
path stays in place. The focused fixture requires both close receipts before
resolving, including when the stop input arrives in more than one chunk.

- `node --test tools/scripts/local-staff.test.mjs` exited 0, 68 passed and none skipped.
- `node --test --test-concurrency=1 tools/scripts/local-staff/restart-supervisor.test.mjs tools/scripts/local-staff/staff-restart-adapter.test.mjs`
  exited 0, all 23 passed with none skipped.
- Prettier 3.9.5 check of all three changed files and `git diff --check` exited 0.

The preceding candidate's Ctrl+C warning did not identify its exact cause.
The visible close of both listeners did not establish a successful launcher
exit on that path. The new README path still needs an owned live replay through
the documented terminal, with launcher exit, both close receipts, and independent
listener closure observed. Staff and signer readiness output still references
Ctrl+C even though the README and launcher now prefer `stop`.
