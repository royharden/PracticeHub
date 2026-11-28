# PracticeHub

PracticeHub is a multi-tenant platform for running a medical practice: clinical care,
revenue cycle and office operations behind one set of typed contracts, tenant isolation
and an audit trail. It is built as a modular monolith. Each module owns its schema and
row-level tenancy, vendor SDKs stay behind adapters, and every capability is activated
per tenant through a recorded capability state rather than switched on globally.

Everything here runs on synthetic data. No real patient data, vendor account or
production deployment is involved.

## What is in the repository

| Path | Contents |
| --- | --- |
| `modules/` | 62 domain modules, among them scheduling, encounters, documents, consent, identity, portal intake, labs, e-prescribing, RCM, payments ledger, comms, voice, migration and a set of simulated rehearsal suites |
| `apps/server`, `apps/web` | The staff HTTP server and the React staff page |
| `packages/` | Shared contracts, the platform runtime (including the tenant transaction runner) and the test kit |
| `adapters/` | Vendor adapters: Athena, Twilio, Medplum, MinIO, Stripe |
| `sims/` | Local simulators for e-signature, fax, identity proofing, Stripe, Twilio voice and Synthea |
| `tools/` | Build orchestration, local database tooling and validators |
| `infra/` | Docker Compose topology, migrations and synthetic seeds |

## The staff journey

The newest slice is an end-to-end workflow for a practice staff member on the synthetic
tenant `northwind-synthetic`:

1. Submit a patient intake from the staff page.
2. File the resulting document. Filing refuses a document that carries none of the
   attributes it can observe, and the refusal is recorded in the audit trail.
3. Record consent and sign the document through the simulated e-signature provider.
4. Read the work queue and the audit trail for the same request.

The server runs each request in a pooled transaction bound to the authorized tenant,
reloads the staff session on every lookup and stores document bytes in MinIO while the
version history lives in PostgreSQL. The browser never chooses the tenant or the
session; the server selects the synthetic scenario. A second synthetic tenant
(`riverbend-synthetic`) is left without the activated capabilities, so its refusals are
real refusals.

Main pieces: `apps/server/src/staff-journey.ts`, `apps/server/src/http.ts`,
`apps/web/src/staff/`, `packages/platform/src/tenant-transaction.ts`,
`modules/identity/src/auth-session-store.ts`, `modules/documents/src/document-history-store.ts`,
`modules/documents/src/durable-blob-session.ts` and `adapters/minio/src/blob-store.ts`.

Around that journey the staff server also serves a synthetic activation console for an
administrator, kept apart from the ordinary staff session
(`apps/server/src/activation-console-synthetic*.ts`, `apps/server/src/activation-admin-host.ts`),
and a member portal intake with its own member session
(`apps/server/src/portal-intake-synthetic-http.ts`, `apps/web/src/portal-intake/`). The tree
also carries stricter intake-recovery handling on the staff page and a local launcher with
restart supervision (`tools/scripts/local-staff.mjs` and `tools/scripts/local-staff/`).

## Build and test

Requires Node 24.18.0 (`.nvmrc`) and pnpm 11.9.0.

```sh
pnpm install --frozen-lockfile --ignore-scripts
pnpm local:staff:build        # builds the web assets and the staff server bundle
pnpm typecheck
pnpm --filter @practicehub/server exec vitest run
pnpm --filter @practicehub/web exec vitest run --exclude "e2e/**"
```

On November 28, 2026 this tree was checked on Windows with those tools. At commit
`3635a08` the whole-workspace build, typecheck and lint passed, and so did the unit tests
of every package but two (database tests excluded; `@practicehub/local-tools` needs
`pnpm --filter @practicehub/local-tools run build` first). One of the two,
`@practicehub/load-replay`, was fixed afterwards and passes at `2a7d48e` (89 tests). The
other is a known failure that remains: two `@practicehub/local-tools` tests create a real
file symlink and fail on a Windows account that is not allowed to (the other 428 pass).
Later commits were checked package by package, among them 127 server tests at `2756ec3`
and all 75 launcher tests under `tools/scripts/` (`node --test`) at `2a7d48e`.

On Windows the root scripts `pnpm build`, `pnpm typecheck`, `pnpm lint` and `pnpm unit`
start Turbo from inside the pnpm store. If the store sits under a long path and Windows
long paths are off, they stop at once with `spawn ...turbo.exe ENOENT`. Keep the store on
a short path; package-scoped `pnpm --filter` runs are not affected.

`pnpm local:staff --config <target.json>` starts PostgreSQL and MinIO through
`compose.yaml` and `compose.staff-local.yaml`, applies the migrations and synthetic seeds,
activates the journey capabilities in that database only and starts the staff server on
loopback. It is built for the author's own machines: it refuses to run without a local
port-ledger claim, a pinned target file and pinned tool paths, it needs Docker, and it
never removes a container or volume.

## Status and limits

- The staff journey was run on this tree at commit `cbca5fb` on November 28, 2026,
  through `pnpm local:staff` against a synthetic PostgreSQL and MinIO stack whose volumes
  were retained from an earlier run: all 51 migrations were already present and the 27
  seeds were applied again. The eight browser cases in
  `apps/web/e2e/staff-journey.test.ts` passed, the committed rows and the stored object
  were read back with the restricted application role, the second tenant could read none
  of them, and the app was restarted without reseeding and then shut down. A launch on
  an empty database has not been run on this tree; separately, all 54 migrations of a
  later commit were applied to an empty database with `pnpm local:migrate`. The
  activation console and the member portal intake were reviewed package by package with
  unit tests; neither has had a full run of that kind.
- Most database-backed tests (`*.db.test.ts`, 38 files in 21 packages) were **not** run
  on this tree. The comms and voice ones were run and passed; the scheduling database
  tests currently fail. Of the browser tests in `apps/web/e2e/`, only the staff journey
  was run against a served stack.
- A fresh clone cannot list or run the whole browser suite: six test files load a
  generated synthetic corpus (`synthetic-corpus/`) that is kept out of the repository,
  together with the inputs needed to generate it. Run the browser test files by name.
- The local stack's MinIO image in `compose.staff-local.yaml` is a third-party rebuild
  pinned by digest. That build is affected by CVE-2025-62506. This is accepted for the
  loopback-only synthetic stack and must be revisited before any other use.
- Nothing has been deployed. Production hosting, real vendor integrations, real patient
  data, backup and restore, and the full practice test suite are unverified.
- Simulated signing has no legal effect and gives no real-person identity assurance.
- Requirements, planning documents and private tooling are kept out of this repository,
  so the private verification gates in `pnpm verify` do not run from a fresh clone. The
  root scripts `verify:publication`, `verify:temporal` and `export:public` point at such
  private files and fail in a clone with a missing-file error. The subset a clone can
  run is `node tools/scripts/verify.mjs --public`; it has not been run on the current
  tree.
- Many modules are implemented against simulators and doubles only. Treat the presence of
  a module as implementation breadth, not as a passing end-to-end feature.

## License

No license has been chosen yet; all rights reserved. Please do not reuse without
permission.
