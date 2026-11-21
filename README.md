# PracticeHub

A multi-tenant practice-operations platform, built as a modular monolith with
per-module capability-state activation. This repository is a filtered public
snapshot of the platform code.

## Layout

- `apps/` — deployable API and web front-ends
- `modules/` — domain modules (schema-per-module, row-level tenancy)
- `packages/` — shared libraries and test kit
- `adapters/` — vendor-facing adapters (vendor SDKs live only here)
- `sims/` — local vendor simulators for offline development
- `tools/` — build orchestration and verification validators
- `infra/` — local Docker topology and database bootstrap

## Development

Local-first and synthetic-data only; the stack runs under Docker Compose.
Requirements, planning, and internal tooling are kept out of this snapshot, so a
fresh clone is a code reference rather than a one-command build.

### Synthetic staff app construction

The staff React page and loopback HTTP host live in `apps/web` and `apps/server`.
Use Node 24.18.0 and pnpm 11.9.0. After installing the exact lockfile dependencies
with lifecycle scripts disabled (`pnpm install --frozen-lockfile --ignore-scripts`),
build both app artifacts with:

```sh
pnpm local:staff:build
```

This builds the web assets in `apps/web/dist` and the server library in
`apps/server/dist`. Build configuration disables `.env` discovery. The command
does not start a service, create a database, or claim workflow acceptance.

Running the joined workflow still requires reviewed native persistence bindings,
trusted synthetic scenario configuration and local runtime admission. The server
exposes `startBoundLocalStaffApplication(bindings, options)` for this composition.
Bindings supply a native pool, trusted session-to-tenant and scenario resolvers,
a whole-second clock, and explicit synthetic local object-store options. The
server composes the native service and adapter factories; SDK construction stays
inside the adapter. Startup also requires an explicit assigned loopback port,
server-selected synthetic session and built asset directory. There is no
in-memory persistence fallback. Do not run the server library directly and
interpret a successful exit as a running app.

### Explicit local staff target

Run `pnpm local:staff --config <absolute-target.json> --wrong-signer` with the
pinned installed tools. First claim a fresh `ph` slot through agent-ports with
`db,sim,web,console,signer` services and the actual owner's callsign. The launcher
checks the machine ledger, exact current session, ownership, loopback ports,
retained resource labels and subnet overlap. Legacy targets refuse.
The operator must install the current admission projection at
`C:/SoftwareFactory/admissions/practicehub/current.json`. It binds this checkout
and admitted builder sessions to their actual callsigns; target JSON cannot
choose that authority or borrow a different seat's owner. Missing admission refuses.

Keep the target JSON and receipts in a task-owned private directory outside this
public repository. The JSON requires `schema: 1`, `synthetic: true`, `sessionId`
(exact current `CODEX_THREAD_ID`), `instance` (claimed slot), `owner` (callsign),
`sourceRoot` (this checkout), `runtimeDir` (existing private directory),
`maxRunSeconds` (30–1800), and `subnet` (an inspected nonoverlapping private /28).
The `tools` object requires absolute installed paths for `docker`, `compose`
(the standalone Compose executable), `python`, `portsScript` (canonical
agent-ports script), and `pnpm` (pnpm 11.9.0's `bin/pnpm.cjs`).
The `sourcePins` object maps repository-relative paths to approved SHA256 hashes:
`package.json`, `pnpm-lock.yaml`, both Compose files, all module migration SQL,
and SQL under `infra/postgres/`, including the complete seed batch and capability
activation. Missing or changed inputs refuse before install, Compose or SQL effects.

The normal command installs no dependencies and pulls no images. Explicit
`--install` performs an offline frozen-lockfile install with lifecycle scripts
disabled into a task-owned store. Adding `--fetch-dependencies` explicitly allows
that install to fetch locked packages. Install the exact two image digests from
`compose.yaml` through controlled dependency setup first. The launcher uses
`--pull never --no-build --no-recreate` and a finite startup wait.

It builds web/server/local tools, applies journaled migrations and synthetic seeds,
then starts the app on its assigned loopback port. The configured deadline or an
interrupt stops the launcher's own app handles. PostgreSQL and object storage
retain data and keep running. Stop only the exact owned Compose project; preserve
failed data and never use `down --volumes` to clear a failure. A bridge network
does not provide no-egress containment. Running this command does not establish
production, real-identity, provider, legal-signature or backup/restore qualification.

The page uses same-origin HTTP operations for intake, document filing and simulated
signing, then reads the work queue and audit. It labels synthetic/simulated state;
the signing simulator establishes no legal signature or vendor approval. Tenant,
session, consent, identity and version decisions belong to the real service.
The served browser journey in `apps/web/e2e/staff-journey.test.ts` requires an
explicit admitted `PH_STAFF_JOURNEY_URL` and has no automatic server or API doubles.
Persistence, restart/read-back, tenant isolation and the joined browser workflow
remain unverified until the real bindings and local runtime are admitted.

## Status

Early and actively developed. No release and no support guarantees yet.

## License

No license has been chosen yet — all rights reserved. Please do not reuse
without permission.
