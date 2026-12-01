# PracticeHub

PracticeHub is a multi-tenant platform for running a medical practice: clinical care,
revenue cycle and office operations behind one set of typed contracts, tenant isolation
and an audit trail. It is built as a modular monolith. Each module owns its schema and
row-level tenancy, vendor SDKs stay behind adapters, and every capability is activated
per tenant through a recorded capability state rather than switched on globally.

Everything here runs on synthetic data. No real patient data, vendor account or
production deployment is involved.

## What is in the repository

| Path                      | Contents                                                                                                                                                                                                                  |
| ------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `modules/`                | 63 domain modules, among them scheduling, encounters, documents, consent, identity, portal intake, labs, e-prescribing, RCM, payments ledger, comms, voice, telehealth, migration and a set of simulated rehearsal suites |
| `apps/server`, `apps/web` | The staff HTTP server and the React staff page                                                                                                                                                                            |
| `packages/`               | Shared contracts, the platform runtime (including the tenant transaction runner) and the test kit                                                                                                                         |
| `adapters/`               | Vendor adapters: Athena, Twilio and a second CPaaS rail (`cpaas-b`, against its simulator), Medplum, MinIO, Stripe                                                                                                        |
| `sims/`                   | Local simulators for e-signature, fax, identity proofing, Stripe, Twilio voice and Synthea                                                                                                                                |
| `tools/`                  | Build orchestration, local database tooling and validators                                                                                                                                                                |
| `infra/`                  | Docker Compose topology, migrations and synthetic seeds                                                                                                                                                                   |

## The staff journey

The newest slice is an end-to-end workflow for a practice staff member on the synthetic
tenant `northwind-synthetic`:

1. Record collection consent and submit a patient intake from the staff page.
2. File the resulting document. Filing refuses a document that carries none of the
   attributes it can observe, and the refusal is recorded in the audit trail.
3. Request a simulated signature for the filed document.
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
administrator, kept apart from the ordinary staff session, with a capability matrix page
and an audit row for each transition and each refusal
(`apps/server/src/activation-console-synthetic*.ts`, `apps/server/src/activation-admin-host.ts`),
and a member portal intake with its own member session that records a denial audit row
when it refuses a signed-in member (`apps/server/src/portal-intake-synthetic-http.ts`,
`apps/web/src/portal-intake/`). The tree also carries stricter intake-recovery handling on
the staff page and a local launcher with restart supervision and switches for a new staff
session, the member page and the administrator console (`tools/scripts/local-staff.mjs` and
`tools/scripts/local-staff/`). The launcher refuses to reseed a database that already
records capability changes.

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
`pnpm --filter @practicehub/local-tools run build` first). Both were fixed afterwards:
`@practicehub/load-replay` passes at `2a7d48e` (89 tests), and `@practicehub/local-tools`
passes at `772f385` (439 passed, 7 skipped) without needing a file-symlink privilege on
Windows. The whole-workspace unit run has not been repeated since. Later commits were
checked package by package, among them 134 server tests at `fc8b140` and all 93 launcher
tests under `tools/scripts/` (`node --test`) at `fc8b140`.

On Windows the root scripts `pnpm build`, `pnpm typecheck`, `pnpm lint` and `pnpm unit`
start Turbo from inside the pnpm store. If the store sits under a long path and Windows
long paths are off, they stop at once with `spawn ...turbo.exe ENOENT`. Keep the store on
a short path; package-scoped `pnpm --filter` runs are not affected.

## Run the synthetic staff demo on Windows

Use a clean checkout in PowerShell with Git, Node 24.18.0, pnpm 11.9.0, Python 3.8+
and Docker Desktop running Linux containers. The terminal must resolve `node`, `pnpm`,
`python.exe`, `docker.exe` and the standalone `docker-compose.exe`. The build also
invokes `pnpm` from a nested Windows command prompt. The supported host has the
agent-ports utility and a registered `ph` project in `C:\agent-ports` with a free
slot in 20000–20099. The host operator
supplies the installed `ports.py` path and an available private Docker subnet of the
form `10.x.y.0/28`. These are host prerequisites. The checkout supplies the target generator.

Check the tool versions from the checkout root before claiming ports.

```powershell
if ((node --version) -ne 'v24.18.0' -or $LASTEXITCODE -ne 0) { throw 'PowerShell requires Node 24.18.0.' }
if ((pnpm --version) -ne '11.9.0' -or $LASTEXITCODE -ne 0) { throw 'PowerShell requires pnpm 11.9.0.' }
$nestedPnpm = cmd.exe /d /c pnpm --version
if ($LASTEXITCODE -ne 0 -or "$nestedPnpm" -ne '11.9.0') {
  throw 'Put the directory containing pnpm.cmd for pnpm 11.9.0 first on PATH, then rerun this check.'
}
```

After the version checks pass, use the owner name assigned to you on this host.
Each initial demo uses a new claim, two empty volumes and an empty private
directory outside the checkout. Keep the directory for subsequent restarts.

```powershell
$ports = (Resolve-Path (Read-Host 'Path to installed agent-ports scripts\ports.py')).Path
$pnpmCli = (Resolve-Path (Read-Host 'Path to pnpm 11.9.0 bin\pnpm.cjs')).Path
$owner = Read-Host 'Your agent-ports owner name'
$subnet = Read-Host 'Available Docker subnet (10.x.y.0/28)'
$instance = 'staff-' + [guid]::NewGuid().ToString('N').Substring(0,12)
$runtime = Join-Path $env:LOCALAPPDATA "PracticeHub\$instance"
$python = (Get-Command python.exe).Source
$docker = (Get-Command docker.exe).Source
$compose = (Get-Command docker-compose.exe).Source

& $python $ports claim --project ph --instance $instance --owner $owner --kind demo --services db,sim,web,console,signer
if ($LASTEXITCODE) { throw 'Port claim failed' }
& $python $ports check "ph/$instance"
if ($LASTEXITCODE) { throw 'Port check failed' }
New-Item -ItemType Directory -Path $runtime -ErrorAction Stop | Out-Null
node tools/scripts/local-staff/prepare-target.mjs --runtime "$runtime" --instance $instance --owner "$owner" --subnet $subnet --docker "$docker" --compose "$compose" --python "$python" --portsScript "$ports" --pnpm "$pnpmCli"
if ($LASTEXITCODE) { throw 'Target preparation failed' }
$target = Join-Path $runtime 'target.json'
```

Install the locked dependencies with a short Windows store path. If your profile path
is long, substitute a shorter writable absolute path for `$env:LOCALAPPDATA\ph-store`. Provision the two
images on the Docker Desktop Linux engine before launch. If they are absent, their
exact references are `postgres@sha256:57c72fd2a128e416c7fcc499958864df5301e940bca0a56f58fddf30ffc07777`
and `docker.io/jcometki/minio@sha256:14cea493d9a34af32f524e538b8346cf79f3321eff8e708c1e2960462bd8936e`.
Run `docker pull <reference>` for each missing image.

```powershell
pnpm install --frozen-lockfile --ignore-scripts --store-dir "$env:LOCALAPPDATA\ph-store"
if ($LASTEXITCODE) { throw 'Dependency install failed' }
pnpm local:staff:build
if ($LASTEXITCODE) { throw 'Build failed' }
pnpm local:staff --config "$target" --wrong-signer
```

Check the printed SHA-256 of seed 024 against its committed LF bytes,
`0742ce14a7ebd2ecfb2229bafc5d5fa77c639447658a561a929ee63df7141039`. A fresh
launch reports migrations applied and zero already applied. Open the printed
**Staff workspace** URL on the claim's `web` port. The `signer` port serves the
wrong-signer fixture. Choose **Connect synthetic staff session**, check **Collection
consent recorded**, then choose **Submit intake**, **File document** and **Request
simulated signature** in that order. The signature has no legal effect.

Use the launcher's foreground shutdown command even if the child banner mentions Ctrl+C.
Type `stop` and press Enter in the launcher terminal. Wait for
`All owned staff server handles closed.` and a successful command exit.
PostgreSQL and MinIO retain the records. To restart from the same checkout, run
`pnpm local:staff --config "$target" --wrong-signer --app-only`. The staff session
idle-expires after five minutes. Stop the app and add `--new-session` to that restart
command to resume with a fresh staff session. App-only startup skips migrations and seeds.
Each launch has a 30-minute upper bound. After the final `stop`, stop your two
containers and record their stopped state. Keep both volumes for readback.

```powershell
docker stop "ph-$instance-db" "ph-$instance-sim"
if ($LASTEXITCODE) { throw 'Container stop failed' }
& $python $ports observe "ph/$instance"
```

## Status and limits

- On November 30, 2026, an independent operator followed the then-current Windows quickstart from
  clean candidate `f3dcc0133aca45002c985610d6aeb4571c39e679`. The primary fixture `ph/staff-c64dccb0974e` had
  no containers, volumes or network before launch. The default launcher verified seed
  024, applied 55 migrations with zero skipped and applied 30 synthetic seeds. The
  staff page and wrong-signer fixture both served HTTP 200 on their loopback ports.
  All seven selected browser cases passed on this target: six regular cases and the
  five-minute idle-expiry case. The restricted-role readback linked one intake, consent, work item, attachment and
  document to three document events, two versions and four audit rows. The stored
  120-byte object matched its recorded SHA-256. The second tenant saw zero matching
  rows. After app-only restart, the readback was byte-identical and both storage
  containers retained their original start times. The expired session remained locked.
  A fresh staff session restored access to the original work item and signed audit entry. The final Ctrl+C
  closed both listeners, but the launcher reported uncertain custody and the command exited 1.
- At candidate `9e89fdaf03f4e46d8453fb613751f03fcf162be8`, the operator resumed the
  two owned storage containers and used the foreground `stop` command on two successive
  app-only launches. Both runs confirmed closure of the staff and signer handles,
  exited zero and left both listeners closed. The restricted readback still matched
  the original bytes. Separately, the integrator ran `node tools/scripts/verify.mjs --public`
  on this candidate with Node 24.18.0 and pnpm 11.9.0. It exited zero.
- **Eighth browser case.** On the filing-disabled fixture `ph/staff-c1130-dl3` at
  `9e89fdaf03f4e46d8453fb613751f03fcf162be8`, an independent reviewer ran the
  filing-refusal case with a separate Chromium profile. It passed with zero retries or skips
  in that replay. The restricted readback matched the browser report's denial audit ID.
  The document remained quarantined with zero versions, its 120-byte object matched
  the recorded SHA-256, and the second tenant saw zero matching rows. An earlier
  independent attempt received the expected HTTP 403 and timed out during refresh
  before readback. The cause of that timeout remains unknown.
- **Selected administrator database tests.** At `763eef8041699d840eb129c600fb35267a5c11e2`
  on `ph/staff-c1130-dl4`, an independent reviewer passed all five seeded cases and
  both activated cases. The restricted role could read the exact denial audit key and
  linked grant, event and success audit keys for Northwind. Riverbend saw zero matches
  for those keys. The template retained the same 46 ordered grants and 31 ordered
  events. The database inventory matched before, between and after the suites, with
  no disposable clone left over.
- **Staff database tests (author run).** On `ph/staff-c1130-dl2` at `9e89fdaf`,
  the seeded staff suite passed 8/8 twice. The first activated run passed one test
  and failed six. A later run timed out during setup and skipped all seven.
  On diagnostic commit `b0948c4dd8fac8417419944fa5f5370180a28027`, the author
  enabled phase tracing and ran the activated staff file alone. All seven tests
  passed with exit 0. Before and after that run, the template digests matched for
  46 grants and 31 events, and the inventory showed zero disposable copies.
- **Independent staff and administrator database checks.** On clean commit
  `bdd73b010d52e7b655b8f4a3b1531e23a5c8eafb`, a reviewer ran the two commands below
  on an isolated synthetic PostgreSQL fixture with Node 24.18.0 and pnpm 11.9.0.
  This commit excluded the author's diagnostic change. The seeded run passed 13/13
  tests across two files (8 staff, 5 administrator). The activated run passed 9/9
  across two files (7 staff, 2 administrator). Both commands exited zero.

  ```powershell
  pnpm --filter @practicehub/server exec vitest run --config vitest.db.config.ts src/staff-journey.db.test.ts src/activation-admin-host.db.test.ts
  pnpm --filter @practicehub/server run test:db:throwaway
  ```

  Before, between and after the runs, the template retained the same 46 ordered grants
  and 31 ordered capability events, and intake remained scaffolded. Database catalog
  samples showed two distinct disposable copies, then one, then zero.

- **Release checks.** At `89e9b1f`, an independent evaluator followed the Windows
  quickstart from a clean checkout and passed one signed staff journey. The restricted
  readback matched after an app-only restart and again after session renewal. The
  eight-case result above comes from seven cases at `f3dcc013` and the filing refusal
  at `9e89fdaf`. The public verifier (`node tools/scripts/verify.mjs --public`) exited
  zero at `89e9b1f` and again at the published commit `a243070`, which added only a
  disposition note.
- The staff journey was run on this tree at commit `cbca5fb` on November 28, 2026,
  through `pnpm local:staff` against a synthetic PostgreSQL and MinIO stack whose volumes
  were retained from an earlier run: all 51 migrations were already present and the 27
  seeds were applied again. All eight browser cases passed. The restricted PostgreSQL role read
  the committed rows for the first tenant and zero matching rows for the second. A separate
  MinIO read verified the stored object hash. The app restarted without reseeding.
- The activation console and member portal intake each had a separate check on the
  working tree of November 28. The member page answered its own member and refused a missing or wrong cookie
  and another patient's record; the administrator console refused a transition with a
  revoked proof and committed one with valid proofs, which the restricted role read back
  and the second tenant could not see.
- The November 28 inventory counted 43 database-backed test files in 23 packages.
  Most were unrun at that checkpoint. On earlier commits that day, those of voice, of the staff server
  (the administrator console and the member intake, 13 tests) and the comms thread tests
  were run on local synthetic databases and passed, and the scheduling ones (13 tests,
  including the no-double-booking cases) passed with the test files committed in
  `78aa1f0`. The comms failover-drill database tests were added afterwards and have not
  been run. The local
  acceptance run (`pnpm local:test`) covers a fixed list of 16 module database suites; the
  staff server's database tests are not among them and are run by hand on an owned local
  database. Of the browser tests in `apps/web/e2e/`, only the staff journey was run against
  a served stack.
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
  run is `node tools/scripts/verify.mjs --public`.
- Many modules are implemented against simulators and doubles only. Treat the presence of
  a module as implementation breadth, not as a passing end-to-end feature.

## License

No license has been chosen yet; all rights reserved. Please do not reuse without
permission.
