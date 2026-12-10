import { existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { readJson } from './config.mjs';

/** What a fresh setup leaves behind for `--app-only`, in the private runtime directory.
 * Only what cannot be derived again is stored: the session and the signer choice. The synthetic
 * database and object-store values are read from the pinned sources on every start. */
const settingsFile = 'staff-instance.json';
const sessionPattern = /^nsn-staff-journey-[0-9a-f]{12}$/;
const memberSessionPattern = /^nsn-member-journey-[0-9a-f]{12}$/;
const adminSessionPattern = /^nsn-admin-journey-[0-9a-f]{12}$/;
const memberCookieFile = 'member-cookie.json';
const adminCookieFile = 'admin-cookie.json';
// The seeded identities behind the two staff sessions. The session rows and the stdin blocks
// are both built from these, so what the server is told is what the database row says.
const ordinaryStaff = { personId: 'np-morgan-lee', accountId: 'nsa-morgan-lee' };
const activationAdmin = { personId: 'np-riley-chen', accountId: 'nsa-riley-chen' };
// The extra home-page doors: seeded staff other than Morgan, each on a session of its own.
// Their people, accounts and devices come from the shell personas seed.
const shellConnections = [
  {
    key: 'clinician',
    tenantId: 'northwind-synthetic',
    personId: 'np-dana-okafor',
    accountId: 'nsa-dana-okafor',
    deviceId: 'nde-dana-clinic-workstation',
  },
  {
    key: 'second-practice',
    tenantId: 'riverbend-synthetic',
    personId: 'rb-sam-ortiz',
    accountId: 'rsa-sam-ortiz',
    deviceId: 'rde-sam-front-desk',
  },
];
const validConnection = (entry) =>
  shellConnections.some((c) => c.key === entry?.key && c.tenantId === entry.tenantId) &&
  typeof entry.sessionId === 'string' &&
  new RegExp(`^nsn-${entry.key}-journey-[0-9a-f]{12}$`).test(entry.sessionId);
const databaseOwner = ['-U', 'practicehub', '-d', 'practicehub'];
const plainPsql = [
  '--no-psqlrc',
  '--quiet',
  '--tuples-only',
  '--no-align',
  '--set=ON_ERROR_STOP=1',
  '--file',
  '-',
];

export function saveInstanceSettings(
  target,
  { sessionId, wrongSigner, memberSessionId, adminSessionId, connections },
) {
  writeFileSync(
    join(target.runtimeDir, settingsFile),
    JSON.stringify(
      {
        schema: 1,
        instance: target.instance,
        project: target.project,
        ports: { web: target.ports.web, signer: target.ports.signer },
        sessionId,
        wrongSigner,
        // Present only when a member portal session was enrolled (--member).
        ...(memberSessionId === undefined ? {} : { memberSessionId }),
        // Present only for an --activation-admin setup, which skipped the journey activation.
        ...(adminSessionId === undefined ? {} : { adminSessionId }),
        // Present only when the shell personas were seeded at the fresh setup.
        ...(connections === undefined ? {} : { connections }),
      },
      null,
      1,
    ),
  );
}

export function readInstanceSettings(target, wrongSigner) {
  const path = join(target.runtimeDir, settingsFile);
  if (!existsSync(path))
    throw new Error('no saved instance settings; --app-only needs an earlier fresh setup');
  const saved = readJson(path);
  if (
    saved?.schema !== 1 ||
    saved.instance !== target.instance ||
    saved.project !== target.project ||
    saved.ports?.web !== target.ports.web ||
    saved.ports?.signer !== target.ports.signer ||
    typeof saved.sessionId !== 'string' ||
    !sessionPattern.test(saved.sessionId) ||
    typeof saved.wrongSigner !== 'boolean' ||
    (saved.memberSessionId !== undefined &&
      (typeof saved.memberSessionId !== 'string' ||
        !memberSessionPattern.test(saved.memberSessionId))) ||
    (saved.adminSessionId !== undefined &&
      (typeof saved.adminSessionId !== 'string' ||
        !adminSessionPattern.test(saved.adminSessionId))) ||
    (saved.connections !== undefined &&
      (!Array.isArray(saved.connections) || !saved.connections.every(validConnection)))
  )
    throw new Error('saved instance settings do not belong to this target');
  if (saved.wrongSigner !== wrongSigner)
    throw new Error(
      `saved instance was set up ${saved.wrongSigner ? 'with' : 'without'} --wrong-signer; use the same choice`,
    );
  return saved;
}

/** The app-only path between target validation and the app spawn. Every command goes through
 * `run`; all of them read. Nothing here starts Compose, migrates, seeds or writes a session.
 * Returns the saved session id, or throws with the reason the restart is refused. */
export async function resumeInstance({ target, tenantId, wrongSigner, compose, run }) {
  const saved = readInstanceSettings(target, wrongSigner);
  for (const name of [`${target.project}-db`, `${target.project}-sim`]) {
    const result = await run(target.tools.docker, ['container', 'inspect', name]);
    let state;
    try {
      state = result.status === 0 ? JSON.parse(result.stdout)[0]?.State : undefined;
    } catch {
      state = undefined;
    }
    if (state?.Running !== true || (state.Health && state.Health.Status !== 'healthy'))
      throw new Error(
        `retained container ${name} is not running and healthy; app-only starts none`,
      );
  }
  // tenantId is a launcher constant and the session id matched sessionPattern above.
  const found = await run(
    target.tools.compose,
    [...compose, 'exec', '-T', 'app-postgres', 'psql', ...databaseOwner, ...plainPsql],
    `SELECT count(*) FROM identity.auth_session
      WHERE tenant_id = '${tenantId}' AND session_id = '${saved.sessionId}';`,
  );
  if (found.status !== 0 || found.stdout.trim() !== '1')
    throw new Error('saved session row not found in the retained database; app-only writes none');
  return saved.sessionId;
}

/** The one synthetic staff session statement, shared by the fresh setup and `--new-session`.
 * `startedAt` comes from the host clock: the server compares against it, and a database clock
 * running ahead would make a fresh session look like it comes from the future. */
export function sessionInsertSql(tenantId, sessionId, now = Date.now()) {
  if (!sessionPattern.test(sessionId)) throw new Error('invalid synthetic session id');
  const startedAt = new Date(Math.floor(now / 1000) * 1000).toISOString();
  return `INSERT INTO identity.auth_session
       (tenant_id, session_id, person_id, principal, staff_account_id, device_id,
        assurance, status, created_at, last_activity_at, step_up_at, revoked_reason, synthetic)
     VALUES ('${tenantId}', '${sessionId}', '${ordinaryStaff.personId}', 'staff', '${ordinaryStaff.accountId}',
             'nde-morgan-workstation', 'aal2', 'active', '${startedAt}', '${startedAt}',
             NULL, NULL, true);`;
}

/** `--app-only --new-session`: after `resumeInstance` accepted the retained instance, write one
 * new session row and save its id. The saved session idle-expires after 300 s, so without this
 * a later restart serves a workspace nobody can sign in to. Still no Compose start, migration
 * or seed; the earlier session row is left as it is. */
export async function openNewSession({
  target,
  tenantId,
  wrongSigner,
  compose,
  run,
  sessionId,
  memberSessionId,
  adminSessionId,
  connections,
}) {
  const written = await run(
    target.tools.compose,
    [...compose, 'exec', '-T', 'app-postgres', 'psql', ...databaseOwner, ...plainPsql],
    sessionRowsSql(tenantId, { sessionId, memberSessionId, adminSessionId, connections }),
  );
  if (written.status !== 0) throw new Error('new session insert failed; nothing was saved');
  // A member or administrator session that was not renewed stays saved: its row is still in
  // the database, and the administrator id also records that this is an activation-admin setup.
  const saved = readInstanceSettings(target, wrongSigner);
  saveInstanceSettings(target, {
    sessionId,
    wrongSigner,
    memberSessionId: memberSessionId ?? saved.memberSessionId,
    adminSessionId: adminSessionId ?? saved.adminSessionId,
    connections: connections ?? saved.connections,
  });
  return sessionId;
}

/** Every session row of one launch as one psql input. One row is the plain statement; more
 * than one go in a single transaction, so afterwards all of them exist or none does. */
export function sessionRowsSql(
  tenantId,
  { sessionId, memberSessionId, adminSessionId, connections = [] },
  now,
) {
  const rows = [
    sessionInsertSql(tenantId, sessionId, now),
    ...(memberSessionId === undefined
      ? []
      : [memberSessionInsertSql(tenantId, memberSessionId, now)]),
    ...(adminSessionId === undefined ? [] : [adminSessionInsertSql(tenantId, adminSessionId, now)]),
    ...connections.map((connection) => connectionSessionInsertSql(connection, now)),
  ];
  return rows.length === 1 ? rows[0] : `BEGIN;\n${rows.join('\n')}\nCOMMIT;`;
}

/** New `connections` entries for one launch, as the server configuration takes them:
 * `{ key, tenantId, sessionId }`. `newId(kind)` is the launcher's session id maker. */
export function newShellConnections(newId) {
  return shellConnections.map(({ key, tenantId }) => ({ key, tenantId, sessionId: newId(key) }));
}

/** One extra staff session row: the same shape as the ordinary staff row, for the seeded person
 * behind that connection, in that connection's own tenant. */
export function connectionSessionInsertSql(connection, now = Date.now()) {
  if (!validConnection(connection)) throw new Error('invalid synthetic connection session');
  const who = shellConnections.find((c) => c.key === connection.key);
  const startedAt = new Date(Math.floor(now / 1000) * 1000).toISOString();
  return `INSERT INTO identity.auth_session
       (tenant_id, session_id, person_id, principal, staff_account_id, device_id,
        assurance, status, created_at, last_activity_at, step_up_at, revoked_reason, synthetic)
     VALUES ('${who.tenantId}', '${connection.sessionId}', '${who.personId}', 'staff', '${who.accountId}',
             '${who.deviceId}', 'aal2', 'active', '${startedAt}', '${startedAt}',
             NULL, NULL, true);`;
}

/** The synthetic member portal session (`--member`): the seeded member np-alex-rivera on the
 * seeded phone, principal `portal`. Same host-clock rule as the staff session. */
export function memberSessionInsertSql(tenantId, memberSessionId, now = Date.now()) {
  if (!memberSessionPattern.test(memberSessionId))
    throw new Error('invalid synthetic member session id');
  const startedAt = new Date(Math.floor(now / 1000) * 1000).toISOString();
  return `INSERT INTO identity.auth_session
       (tenant_id, session_id, person_id, principal, staff_account_id, device_id,
        assurance, status, created_at, last_activity_at, step_up_at, revoked_reason, synthetic)
     VALUES ('${tenantId}', '${memberSessionId}', 'np-alex-rivera', 'portal', NULL,
             'nde-alex-phone', 'aal1', 'active', '${startedAt}', '${startedAt}',
             '${startedAt}', NULL, true);`;
}

/** `--app-only --member` without `--new-session`: the saved member session, after a read-only
 * check that its row is still there. Writes nothing. */
export async function resumeMemberSession({ target, tenantId, wrongSigner, compose, run }) {
  const { memberSessionId } = readInstanceSettings(target, wrongSigner);
  if (memberSessionId === undefined)
    throw new Error(
      'the saved instance has no member session; add --new-session to enroll one with --member',
    );
  const found = await run(
    target.tools.compose,
    [...compose, 'exec', '-T', 'app-postgres', 'psql', ...databaseOwner, ...plainPsql],
    `SELECT count(*) FROM identity.auth_session
      WHERE tenant_id = '${tenantId}' AND session_id = '${memberSessionId}'
        AND principal = 'portal';`,
  );
  if (found.status !== 0 || found.stdout.trim() !== '1')
    throw new Error('saved member session row not found in the retained database');
  return memberSessionId;
}

/** The synthetic activation administrator session (`--activation-admin`): the seeded second
 * staff identity np-riley-chen on its own workstation. A different person, account and session
 * from the ordinary staff session of the same launch. */
export function adminSessionInsertSql(tenantId, adminSessionId, now = Date.now()) {
  if (!adminSessionPattern.test(adminSessionId))
    throw new Error('invalid synthetic administrator session id');
  const startedAt = new Date(Math.floor(now / 1000) * 1000).toISOString();
  return `INSERT INTO identity.auth_session
       (tenant_id, session_id, person_id, principal, staff_account_id, device_id,
        assurance, status, created_at, last_activity_at, step_up_at, revoked_reason, synthetic)
     VALUES ('${tenantId}', '${adminSessionId}', '${activationAdmin.personId}', 'staff', '${activationAdmin.accountId}',
             'nde-riley-admin-workstation', 'aal2', 'active', '${startedAt}', '${startedAt}',
             NULL, NULL, true);`;
}

/** Whether the saved instance is an `--activation-admin` setup. Such a setup skipped the journey
 * capability activation, so the two kinds of launch must not be mixed on one database: the
 * staff journey would refuse at filing, and on a journey database the console's transition
 * would be refused. `--app-only` therefore follows what the fresh setup was. */
export function requireSetupKind(target, wrongSigner, withAdmin) {
  const { adminSessionId } = readInstanceSettings(target, wrongSigner);
  if (withAdmin && adminSessionId === undefined)
    throw new Error(
      'the retained database was set up for the staff journey (activation applied); --activation-admin needs a fresh setup with --activation-admin',
    );
  if (!withAdmin && adminSessionId !== undefined)
    throw new Error(
      'the retained database was set up with --activation-admin (journey activation skipped); restart it with --activation-admin or run a fresh setup',
    );
}

/** `--app-only --activation-admin` without `--new-session`: the saved administrator session,
 * after a read-only check that its row is still there. Writes nothing. */
export async function resumeAdminSession({ target, tenantId, wrongSigner, compose, run }) {
  const { adminSessionId } = readInstanceSettings(target, wrongSigner);
  if (adminSessionId === undefined)
    throw new Error('the saved instance has no administrator session');
  const found = await run(
    target.tools.compose,
    [...compose, 'exec', '-T', 'app-postgres', 'psql', ...databaseOwner, ...plainPsql],
    `SELECT count(*) FROM identity.auth_session
      WHERE tenant_id = '${tenantId}' AND session_id = '${adminSessionId}'
        AND staff_account_id = '${activationAdmin.accountId}';`,
  );
  if (found.status !== 0 || found.stdout.trim() !== '1')
    throw new Error('saved administrator session row not found in the retained database');
  return adminSessionId;
}

/** The stdin `activationAdmin` block for the web app. The cookie and CSRF values are made for
 * this launch only and handed to the caller in a file in the private runtime directory, like
 * the member cookie; they are never printed. The proof catalog is the fixed synthetic one. */
export function enrollActivationAdmin(
  target,
  adminSessionId,
  { cookie, csrf },
  proofs,
  identities = { ordinaryStaff, activationAdmin },
) {
  if (!adminSessionPattern.test(adminSessionId))
    throw new Error('invalid synthetic administrator session id');
  // The server trusts these two identities as given; the console's separation rests on them.
  const { ordinaryStaff: staff, activationAdmin: admin } = identities;
  if (admin.personId === staff.personId || admin.accountId === staff.accountId)
    throw new Error('the activation administrator must differ from ordinary staff');
  const secret = /^[0-9a-f]{64}$/;
  if (!secret.test(cookie) || !secret.test(csrf) || cookie === csrf)
    throw new Error('invalid administrator cookie or CSRF value');
  checkActivationProofs(proofs);
  const path = join(target.runtimeDir, adminCookieFile);
  writeFileSync(
    path,
    JSON.stringify(
      {
        schema: 1,
        cookie,
        csrf,
        url: `http://127.0.0.1:${target.ports.web}/api/activation-admin/snapshot`,
      },
      null,
      1,
    ),
  );
  return {
    path,
    activationAdmin: {
      admin: { sessionId: adminSessionId, ...admin },
      ordinaryStaff: { ...staff },
      cookie,
      csrf,
      catalog: proofs.catalog,
      suggested: proofs.suggested,
      rollbackRef: proofs.rollbackRef,
    },
  };
}

/** The stdin `member` block for the web app, with a cookie value made for this launch only.
 * The server sets no cookie, so the value is handed to the caller in a file in the private
 * runtime directory (outside the web root, replaced on every launch). It is never printed. */
export function enrollMember(target, memberSessionId, binding) {
  if (!memberSessionPattern.test(memberSessionId))
    throw new Error('invalid synthetic member session id');
  if (!/^[A-Za-z0-9_-]{32,256}$/.test(binding)) throw new Error('invalid member cookie value');
  const path = join(target.runtimeDir, memberCookieFile);
  writeFileSync(
    path,
    JSON.stringify(
      {
        schema: 1,
        cookie: 'ph_member',
        value: binding,
        url: `http://127.0.0.1:${target.ports.web}/member/intake`,
      },
      null,
      1,
    ),
  );
  return { path, member: { sessionId: memberSessionId, binding, patientState: 'NV' } };
}

/** Shape of the fixed proof catalog file. The launcher calls this before any effect. */
export function checkActivationProofs(proofs) {
  if (
    !Array.isArray(proofs?.catalog) ||
    typeof proofs.suggested !== 'object' ||
    proofs.suggested === null ||
    typeof proofs.rollbackRef !== 'string'
  )
    throw new Error('invalid activation proof catalog');
  return proofs;
}

/** A first setup that was cut off (a killed `compose up`, a closed terminal) leaves its volumes
 * and no saved instance settings. The next first setup may go on with those volumes only when
 * it is an `--activation-admin` setup, because that one then proves the database empty with
 * `requireEmptyDatabase` before it migrates or seeds. Every other launch keeps the refusal.
 * Only PostgreSQL is checked; the object store is not, because objects are first written by
 * the running app, which a setup that never completed never started. */
export function continuesFirstSetup(withAdmin, hasSavedSettings) {
  return withAdmin === true && hasSavedSettings === false;
}

/** A fresh `--activation-admin` setup runs only on an empty database. Reseeding a used one puts
 * the capability grants back without writing capability events, so the event log would no
 * longer replay to the grants. Empty means: no migration journal, or a journal with no rows.
 * `psql` runs one read-only statement as the database owner. Throws with the reason. */
export async function requireEmptyDatabase(psql) {
  const journal = await psql(
    `SELECT count(*) FROM pg_catalog.pg_class c
       JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'local_migrations' AND c.relname = 'applied';`,
  );
  if (journal.status !== 0 || !/^[01]$/.test(journal.stdout.trim()))
    throw new Error('could not inspect the database before the --activation-admin setup');
  if (journal.stdout.trim() === '0') return;
  const applied = await psql('SELECT count(*) FROM local_migrations.applied;');
  if (applied.status !== 0 || !/^\d+$/.test(applied.stdout.trim()))
    throw new Error('could not inspect the database before the --activation-admin setup');
  if (applied.stdout.trim() !== '0')
    throw new Error(
      `--activation-admin needs an empty database, and this one has ${applied.stdout.trim()} applied migrations: reseeding it would reset the capability grants without capability events. Use a target with a new volume.`,
    );
}

/** The capability event ids the capability seed and the journey activation write: the first
 * value of each row that starts with a `synthetic-cap-evt-NNNN` id. Grant rows start with the
 * tenant, so their `since_event_id` is not picked up. */
export function seededCapabilityEventIds(...sqlFiles) {
  const ids = sqlFiles.flatMap((sql) =>
    [...sql.matchAll(/\('(synthetic-cap-evt-[0-9]{4})', '/g)].map((match) => match[1]),
  );
  if (ids.length === 0) throw new Error('no seeded capability event ids found');
  return [...new Set(ids)];
}

/** Any fresh setup reseeds, and the capability seed upserts every grant back to its seeded
 * state without writing an event. That is only sound while the event log holds nothing but the
 * events the seed and the journey activation write (`seededIds`, read from those two pinned
 * files). Any other event is a transition made at run time (the activation console, a test);
 * after it, a reseed would leave a grant the log no longer replays to. Run after the
 * migrations and before the seeds. `psql` runs one read-only statement as the database owner.
 * Throws with the reason. */
export async function requireSeedOnlyCapabilityEvents(psql, seededIds) {
  if (
    !Array.isArray(seededIds) ||
    seededIds.length === 0 ||
    !seededIds.every((id) => /^synthetic-cap-evt-[0-9]{4}$/.test(id))
  )
    throw new Error('seeded capability event ids required');
  const result = await psql(
    `SELECT count(*) FROM platform_core.capability_event
      WHERE event_id NOT IN (${seededIds.map((id) => `'${id}'`).join(', ')});`,
  );
  if (result.status !== 0 || !/^\d+$/.test(result.stdout.trim()))
    throw new Error('could not inspect the capability event log before reseeding');
  if (result.stdout.trim() !== '0')
    throw new Error(
      `this database holds ${result.stdout.trim()} capability transitions that the seeds did not write (the activation console, a test): reseeding it would reset their grants without capability events. Use a target with a new volume.`,
    );
}
