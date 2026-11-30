# RV1 owned-target preparation review

**PASS — static and focused checks only.** Reviewed product commit
`d0a5e1846b117187e42783a292ca7ad868b4520d` on Windows with Node 24.18.0 and pnpm 11.9.0.

The generator replaces the former private path with a claim-validated target
outside the checkout. It compares the exact checkout bytes to committed blobs
before calculating pins. The launcher still checks the claimed source root,
owner, loopback, installed tools and images, source pins, and finite lifetime.
The new fresh-storage preflight refuses named retained volumes before startup.
App-only retains its existing resource checks and does not take that refusal path.
Seed 024 uses the committed LF bytes, SHA-256
`0742ce14a7ebd2ecfb2229bafc5d5fa77c639447658a561a929ee63df7141039`.

- `node --test tools/scripts/local-staff.test.mjs` exited 0, 67 passed with no skips.
- `node tools/scripts/local-staff/prepare-target.mjs` with the documented arguments
  and a unique unclaimed instance exited 1 as expected, with no target file written.
- Prettier 3.9.5 check of all five changed files and `git diff --check` exited 0.

No blocking static finding. A direct test of the retained-volume refusal would
strengthen regression coverage. The fresh launch, exact applied and skipped
migration counts, staff page, independent walkthrough, served restart and recovery,
and public gate are not established by these checks.
