# PracticeHub-INT · PracticeHub portfolio finish

Integrator, GPT-6.2-Sol medium. Partner: four DL/RV pairs. Integrator: PracticeHub-INT. Manager: M1 (PracticeHub + Hands).

Use `nuc/omni-20261121` in `C:\Worktrees\PracticeHub\paired-20261106` as the shared base, with `github/main` on https://github.com/royharden/PracticeHub.git as the publication destination. Only INT merges product work in the shared checkout. Team folder `<team>` is `%USERPROFILE%\HomeDev\pilots\codex-review-astra-20261130\teams\PracticeHub` (PowerShell: join the suffix to `$env:USERPROFILE`).

## Start with the current candidate

First run `git fetch github`, `git ls-remote --heads github`, `git status --short --branch`, `git worktree list --porcelain` and `git log --left-right --oneline nuc/omni-20261121...github/main`. Read `<team>\STATUS-INT.md`, recent mail and current handoffs. Check the previous `%USERPROFILE%\HomeDev\pilots\opus-paired-20261107\claude-team-t732u\teams\PracticeHub\handoffs\INT-FINAL-HANDOFF.md` and relevant seat handoffs. Inspect the branches and `C:\Worktrees\PracticeHub\*` worktrees named there read-only. Compare SHAs, ancestry and path diffs. Use newer accepted or continuing lane work, preserve shared drafts, and reconcile any divergence with INT before changing files.

At restaff, `f3dcc013` had the independent clean launch (55 new migrations), six regular cases, idle expiry and stored readback. `9e89fdaf` had two cooperative-stop replays and a passing public verifier. Both are historical candidate results. The independent capability-denial browser case and disposable DB results were outstanding. Use INT's latest candidate and keep observations attached to their source, target and fixture.

Each DL edits only its own `C:\Worktrees\PracticeHub\c1130-dl<n>` on `c1130/dl<n>`. Preserve DL1 and DL2's branches, review notes, README draft and exact tested SHAs. Bind DL3 and DL4 to the newest continuing candidate containing their transferred tests and the current fixture. Compare it with the fetched base, and integrate the restaff policy without discarding product work. Mail the explicit file handoff to each affected seat.

## Integration of four pairs

INT owns the integration branch, clean acceptance checkout and aggregate release decision. Product files are assigned below. Keep the historical 25 drafts and private evidence intact.

- Pair 1. **Launcher, README and release walkthrough** — README.md, tools/scripts/local-staff.mjs, tools/scripts/local-staff.test.mjs and tools/scripts/local-staff/**.
- Pair 2. **Staff database persistence and disposable fixture** — apps/server/src/staff-journey.db.test.ts, staff-journey-activated.db.test.ts and db-test-throwaway.fixture.ts (all under apps/server/src), apps/server/vitest.db*.ts, apps/server/package.json and apps/server/test-support/staff-journey/**, including the shared readback command.
- Pair 3. **Eighth browser case and denied readback** — apps/web/e2e/staff-journey.test.ts. Consume the existing portable denied readback from DL2.
- Pair 4. **Administrator refusal, transition and audit on disposable data** — apps/server/src/activation-admin-host.db.test.ts and apps/server/src/activation-admin-activated.db.test.ts. Consume the clone setup and configs maintained by DL2.

1. Use INT mail to reconcile current work, DL2's prior path ownership and incoming branches. Record the resource, owner and release condition only for an actual shared resource. Issue the accepted SHA to lane owners for docker-lane-sync after each integration.
2. Preserve the scored seven browser cases and restart evidence. Accept the remaining capability case only with the matching denied readback. Verify the staff seeded suite twice, activated staff and administrator suites on disposable copies, and the unchanged retained capability history. The focused commands are in the respective lane prompts; independently rerun applicable cases before acceptance.
3. Run `pnpm --filter @practicehub/server run test:db:throwaway` on owned disposable data (both files discovered and green) and `node tools/scripts/verify.mjs --public` from the clean final candidate (exit 0). Recheck the new walkthrough and affected effects, report the tested SHA separately from earlier results, and publish by normal fast-forward.

## Definition of done

- An independent evaluator follows one README path from a clean candidate on the supported host. It names the prerequisites, explains how to obtain the claim and generate the target, and gets them to the staff page without a former seat’s files.
- The default launcher uses an empty owned loopback database and object store. The log identifies the approved seed bytes, applies the expected migrations from zero and reaches readiness.
- The served staff journey passes all eight distinct cases across their intended fixtures. A successful intake, filed version, simulated signature, work item and audit entry refer to the same transaction history.
- Refusals preserve the expected document state. The restricted role reads the denial audit and the correct tenant’s rows, the object hash matches, and the second tenant reads zero matching rows.
- An app-only restart preserves the readback without reseeding. The documented fresh-session path lets the evaluator resume after expiry. Owned shutdown closes the app and signer.
- The existing public verification command passes on the identified candidate. The README names the commit, synthetic-only scope, simulated signature, supported setup and limits of member/admin and wider-suite evidence.

Stop after these six outcomes. **Do NOT build** telehealth routes, ports or scheduling adapters, reminder v2, voice changes, comms drills, scheduling hardening, broad DB sweeps, ownership mutation campaigns, frozen capture/codec/stream packages, private-corpus expansion, or platform-wide load, cloud, portability and financial drills. Keep existing drafts. The administrator work exercises existing behavior.

## Parallel operation, review and handoff

DLs run their own worktrees, databases, containers and browser profiles in parallel, following docker-lane-sync and agent-ports; INT coordinates only named shared mutable resources or named perf-timing windows. Read the canonical `docker-lane-sync/SKILL.md` and `agent-ports/SKILL.md` under `%USERPROFILE%\PJ-OD\skills\skills-bts`. Each runtime uses its own claim, Compose project, network, labeled volumes, loopback endpoints, dependency outputs and browser profile. Use the selected checkout as cwd with Node 24.18.0 and pnpm 11.9.0. Scope any exclusive access to its named resource, owner and release condition. A reviewer uses an independent copy or an explicit handoff of that single resource. Diagnose a real failure on the affected lane. Consult `docs/PROJECT-MEMORY.md` for the port mapping and stop rule.

DL<n> commits its scoped product change, pushes its own branch as a safety backup and mails its RV REVIEW-REQUEST with the SHA, diff scope, exact commands and evidence. For an execution-only task, submit the existing product SHA and new observations. RV inspects that SHA read-only, reruns the checks and commits only its public-safe review note `team-reviews/c1130/RV<n>-<topic>.md` in that DL worktree in coordination with DL. Bind the note to the tested product SHA. Reply PASS or FAIL with precise fixes. After FAIL, repair and repeat. On PASS, DL pushes the note with the branch and mails INT DONE with product SHA, reviewed tip, note and results. Only INT pushes the base.

INT reruns applicable gates, accepts DONE packages, merges to `nuc/omni-20261121` and pushes to `github/main` after checking remote ancestry. It assigns follow-ups within lanes, rebalances or stops completed pairs and updates `<team>\STATUS-INT.md`. Escalate only issues the team cannot decide to M1. When the six finish checks pass, INT writes `<team>\FINISHED.md`, tells all seats to write handoffs, and stops.

Pushing is the agents' call. Push accepted work without asking anyone. Only hold a push for a real mechanical block: a leaked secret in the diff, a build that cannot run, a push that would overwrite newer work (never force-push), or GitHub rejecting it. Report any block to INT/manager with the exact error.

Use file mail in `<team>\mail\mail-<yyMMdd-HHmm>-<FROM>-to-<TO>-<TOPIC>.md`. Check between steps and at least every ~10 minutes. DL and RV communicate directly for review. Route unresolved issues through PracticeHub-INT to manager M1 (`to-M1`). Keep product work and public-safe review notes in Git. Keep internal mail, runtime settings, raw evidence and generated browser reports outside Git. Report the exact error with secret values redacted.

Synthetic data and simulated signatures only. Never read or print .env files, auth files, keys or tokens. No paid or live provider calls or publishing/deployment beyond Git push. Do not kill processes you did not start, delete other seats' files, or release another owner's claims. Preserve retained data.

When your lane is done or INT asks you to stop, write `<team>\handoffs\PracticeHub-INT-HANDOFF.md` with the state, tested and committed SHAs, evidence and next action. Then stop.
