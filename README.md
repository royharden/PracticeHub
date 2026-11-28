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
| `modules/` | 61 domain modules, among them scheduling, encounters, documents, consent, identity, portal intake, labs, e-prescribing, RCM, payments ledger, comms, voice, migration and a set of simulated rehearsal suites |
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

Around that journey the tree also carries a synthetic activation console for an
administrator (`apps/server/src/activation-console-synthetic*.ts`), a member portal intake
with its own member session (`apps/server/src/portal-intake-synthetic-http.ts`,
`apps/web/src/portal-intake/`), stricter intake-recovery handling on the staff page, and a
local launcher with restart supervision (`tools/scripts/local-staff.mjs` and
`tools/scripts/local-staff/`).

## Build and test

Requires Node 24.18.0 (`.nvmrc`) and pnpm 11.9.0.

```sh
pnpm install --frozen-lockfile --ignore-scripts
pnpm local:staff:build        # builds the web assets and the staff server bundle
pnpm typecheck
pnpm --filter @practicehub/server exec vitest run
pnpm --filter @practicehub/web exec vitest run --exclude "e2e/**"
```

On November 28, 2026 this tree was checked on Windows with those tools. The install and
the build succeeded and the workspace typecheck passed (102 of 102 tasks). The unit tests
of the 14 packages changed by the latest work were run with the database tests excluded:
3,544 passed and 7 were skipped, among them 111 server, 258 web, 461 documents, 538
platform-core and 841 identity tests (`@practicehub/local-tools` needs `pnpm --filter
@practicehub/local-tools run build` first). Two known failures remain.
`modules/load-replay/src/replay-payload-corpus.test.ts` cannot load in a clone because it
reads a verification oracle kept in the private documents, and one of the 75 launcher
tests under `tools/scripts/` (`node --test`), the two-generation restart case in
`local-staff/staff-restart-adapter.test.mjs`, fails.

`pnpm local:staff --config <target.json>` starts PostgreSQL and MinIO through
`compose.yaml` and `compose.staff-local.yaml`, applies the migrations and synthetic seeds,
activates the journey capabilities in that database only and starts the staff server on
loopback. It is built for the author's own machines: it refuses to run without a local
port-ledger claim, a pinned target file and pinned tool paths, it needs Docker, and it
never removes a container or volume.

## Status and limits

- The staff journey was reviewed and accepted on a local working copy in November 2026,
  where 62 database checks and eight browser cases passed against a synthetic
  PostgreSQL and MinIO stack. The work merged after that review (the activation console,
  the member portal intake and the launcher changes) was committed as a working-tree
  checkpoint and has not been reviewed the same way.
- The database-backed tests (`*.db.test.ts`), the browser tests in `apps/web/e2e/` and
  `pnpm local:staff` were **not** run on this published tree.
- Nothing has been deployed. Production hosting, real vendor integrations, real patient
  data, backup and restore, and the full practice test suite are unverified.
- Simulated signing has no legal effect and gives no real-person identity assurance.
- Requirements, planning documents and private tooling are kept out of this repository,
  so the private verification gates in `pnpm verify` do not run from a fresh clone.
- Many modules are implemented against simulators and doubles only. Treat the presence of
  a module as implementation breadth, not as a passing end-to-end feature.

## License

No license has been chosen yet; all rights reserved. Please do not reuse without
permission.
