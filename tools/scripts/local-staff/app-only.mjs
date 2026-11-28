import { existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { readJson } from './config.mjs';

/** What a fresh setup leaves behind for `--app-only`, in the private runtime directory.
 * Only what cannot be derived again is stored: the session and the signer choice. The synthetic
 * database and object-store values are read from the pinned sources on every start. */
const settingsFile = 'staff-instance.json';
const sessionPattern = /^nsn-staff-journey-[0-9a-f]{12}$/;
const databaseOwner = ['-U', 'practicehub', '-d', 'practicehub'];
const readOnlyPsql = [
  '--no-psqlrc',
  '--quiet',
  '--tuples-only',
  '--no-align',
  '--set=ON_ERROR_STOP=1',
  '--file',
  '-',
];

export function saveInstanceSettings(target, { sessionId, wrongSigner }) {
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
    typeof saved.wrongSigner !== 'boolean'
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
    [...compose, 'exec', '-T', 'app-postgres', 'psql', ...databaseOwner, ...readOnlyPsql],
    `SELECT count(*) FROM identity.auth_session
      WHERE tenant_id = '${tenantId}' AND session_id = '${saved.sessionId}';`,
  );
  if (found.status !== 0 || found.stdout.trim() !== '1')
    throw new Error('saved session row not found in the retained database; app-only writes none');
  return saved.sessionId;
}
