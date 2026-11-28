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

## Build and test

Requires Node 24.18.0 (`.nvmrc`) and pnpm 11.9.0.

```sh
pnpm install --frozen-lockfile --ignore-scripts
pnpm local:staff:build        # builds the web assets and the staff server bundle
pnpm --filter @practicehub/server exec vitest run src/staff-journey.test.ts src/http.test.ts src/staff-main.test.ts
pnpm --filter @practicehub/web exec vitest run --exclude "e2e/**" src/staff
```

On November 27, 2026 these commands were run on this exact tree: the build succeeded,
the three server test files passed 74 of 74 tests, the three staff page test files passed
34 of 34, and the workspace typecheck of the nine changed packages passed.

`pnpm local:staff` goes further. It starts PostgreSQL and MinIO on fixed loopback ports
through `compose.yaml` and `compose.staff-local.yaml`, applies the migrations and
synthetic seeds, activates the journey capabilities in that database only and starts
the staff server on `127.0.0.1:20147`. It needs Docker and never removes a container or
volume.

## Status and limits

- The staff journey was reviewed and accepted on a local working copy in November 2026,
  where 62 database checks and eight browser cases passed against a synthetic
  PostgreSQL and MinIO stack. That run used a larger working tree than this snapshot.
  The database-backed tests (`*.db.test.ts`), the browser tests in `apps/web/e2e/` and
  `pnpm local:staff` were **not** re-run on this published tree.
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
