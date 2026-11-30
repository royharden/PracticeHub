import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';

import pg from 'pg';

// Run once per fixture, passing its Playwright JSON report and the ports of its owned target.
// node apps/server/test-support/staff-journey/readback.mjs signed|denied <report> <app-port> <db-port> <minio-port>
const [mode, reportPath, appArg, dbArg, storageArg] = process.argv.slice(2);
assert(['signed', 'denied'].includes(mode), 'Choose signed or denied');
const port = (arg) => {
  const value = Number(arg);
  assert(Number.isInteger(value) && value > 0 && value <= 65535, 'Explicit loopback port required');
  return value;
};
const appPort = port(appArg);
const dbPort = port(dbArg);
const storagePort = port(storageArg);
const host = '127.0.0.1';
const tenant = 'northwind-synthetic';
const other = 'riverbend-synthetic';
const actor = 'np-morgan-lee';
const signed = mode === 'signed';
const attachmentName = signed ? 'normal-signed-intake' : 'capability-filing-refusal';

function fixtures(suites) {
  return suites.flatMap(({ specs, suites: children }) => [
    ...(specs ?? []).flatMap(({ tests }) =>
      tests
        .filter((test) => test.status === 'expected')
        .flatMap(({ results }) =>
          results
            .filter((result) => result.status === 'passed')
            .flatMap(({ attachments }) =>
              attachments
                .filter(({ name }) => name === attachmentName)
                .map(({ body }) => JSON.parse(Buffer.from(body, 'base64').toString('utf8'))),
            ),
        ),
    ),
    ...fixtures(children ?? []),
  ]);
}

const report = JSON.parse(readFileSync(reportPath, 'utf8'));
const matches = fixtures(report.suites);
assert.equal(matches.length, 1, 'Expected one attachment from the passed fixture');
const [
  { origin, tenantId, actorRef, intakeRef, documentId, workItemRef, denialAuditId, signedAuditId },
] = matches;
assert.equal(origin, 'http://' + host + ':' + appPort);
assert.equal(tenantId, tenant);
assert.equal(actorRef, actor);
assert.match(intakeRef, /^intake-[0-9a-f]{24}$/);
assert.equal(documentId, intakeRef.replace('intake-', 'document-'));
assert.equal(typeof workItemRef, 'string');
if (signed) assert.equal(signedAuditId, documentId + '-signed');
else assert.match(denialAuditId, /^deny-[0-9a-f-]{36}$/);
const auditIds = signed
  ? [intakeRef, documentId + '-filed-decision', documentId + '-filed', signedAuditId]
  : [intakeRef, denialAuditId];
const client = new pg.Client({
  host,
  port: dbPort,
  database: 'practicehub',
  user: 'practicehub_app',
  password: 'practicehub_app_synthetic_local',
});

async function read(bound) {
  await client.query("SELECT set_config('practicehub.tenant_id', $1, true)", [bound]);
  const rows = async (query, id) => (await client.query(query, [id])).rows;
  return {
    submissions: await rows(
      'SELECT tenant_id, intake_ref, work_item_ref, status FROM portal_intake.intake_submission WHERE intake_ref=$1',
      intakeRef,
    ),
    consent: await rows(
      "SELECT tenant_id, event_id, event_type FROM portal_intake.intake_event WHERE intake_ref=$1 AND event_type LIKE 'collection-consent-%' ORDER BY event_id",
      intakeRef,
    ),
    work: await rows(
      'SELECT tenant_id, work_item_id, subject_ref, owner_ref FROM events.work_item WHERE work_item_id=$1',
      workItemRef,
    ),
    attachments: await rows(
      'SELECT tenant_id, intake_ref, document_ref, blob_ref, content_hash FROM portal_intake.intake_attachment WHERE intake_ref=$1',
      intakeRef,
    ),
    documents: await rows(
      'SELECT tenant_id, document_id, status, blob_ref, content_hash, content_bytes FROM documents.document_state WHERE document_id=$1',
      documentId,
    ),
    events: await rows(
      'SELECT tenant_id, document_event_id, event_type FROM documents.document_event WHERE document_id=$1 ORDER BY document_event_id',
      documentId,
    ),
    versions: await rows(
      'SELECT tenant_id, version_no, kind, supersedes_version_no, esign_signer_refs, esign_method, content_hash, content_bytes, blob_ref FROM documents.document_version WHERE document_id=$1 ORDER BY version_no',
      documentId,
    ),
    audits: await rows(
      'SELECT tenant_id, audit_id, action, stream, actor_ref, decision, subject_ref, correlation_ref, detail, entry_hash FROM audit_evidence.audit_event WHERE audit_id=ANY($1::text[]) ORDER BY audit_id',
      auditIds,
    ),
  };
}

await client.connect();
try {
  await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
  const role = await client.query(
    "SELECT current_user, session_user, rolsuper, rolbypassrls, current_setting('row_security') AS rls FROM pg_roles WHERE rolname=current_user",
  );
  assert.deepEqual(role.rows, [
    {
      current_user: 'practicehub_app',
      session_user: 'practicehub_app',
      rolsuper: false,
      rolbypassrls: false,
      rls: 'on',
    },
  ]);
  const a = await read(tenant);
  const b = await read(other);
  assert(
    Object.values(b).every((rows) => rows.length === 0),
    'Tenant B saw a fixture row',
  );
  assert(
    Object.values(a)
      .flat()
      .every((row) => row.tenant_id === tenant),
  );
  assert.deepEqual(a.submissions, [
    { tenant_id: tenant, intake_ref: intakeRef, work_item_ref: workItemRef, status: 'submitted' },
  ]);
  assert.deepEqual(
    a.consent.map((r) => r.event_type),
    ['collection-consent-granted'],
  );
  assert.deepEqual(a.work, [
    { tenant_id: tenant, work_item_id: workItemRef, subject_ref: intakeRef, owner_ref: actor },
  ]);
  assert.equal(a.documents.length, 1);
  const [doc] = a.documents;
  assert.equal(doc.document_id, documentId);
  assert.equal(doc.status, signed ? 'filed' : 'quarantined');
  assert.match(doc.content_hash, /^[0-9a-f]{64}$/);
  assert.equal(doc.blob_ref, 'blob://documents/' + doc.content_hash);
  assert.deepEqual(a.attachments, [
    {
      tenant_id: tenant,
      intake_ref: intakeRef,
      document_ref: documentId,
      blob_ref: doc.blob_ref,
      content_hash: doc.content_hash,
    },
  ]);
  assert.deepEqual(
    a.events.map((r) => r.event_type).sort(),
    signed ? ['filed', 'quarantined', 'received'] : ['quarantined', 'received'],
  );
  assert.deepEqual(
    a.versions.map((r) => [r.version_no, r.kind, r.supersedes_version_no]),
    signed
      ? [
          [1, 'original', null],
          [2, 'esign-execution', 1],
        ]
      : [],
  );
  for (const version of a.versions) {
    assert.equal(version.content_hash, doc.content_hash);
    assert.equal(version.content_bytes, doc.content_bytes);
    assert.equal(version.blob_ref, doc.blob_ref);
  }
  if (signed) {
    assert.deepEqual(a.versions[1].esign_signer_refs, ['np-alex-rivera']);
    assert.equal(a.versions[1].esign_method, 'click-to-sign');
  }
  assert.deepEqual(a.audits.map((r) => r.audit_id).sort(), [...auditIds].sort());
  for (const row of a.audits) {
    assert.equal(row.actor_ref, actor);
    assert.equal(row.decision, row.audit_id === denialAuditId ? 'deny' : 'allow');
    if (row.audit_id === documentId + '-filed') {
      assert.equal(row.action, 'document-filed');
      assert.equal(row.detail['content-hash'], doc.content_hash);
      assert.equal(row.detail['document-id'], documentId);
      assert.equal(row.subject_ref, 'np-alex-rivera');
    } else {
      assert.equal(row.stream, 'authority-decision');
      assert.equal(row.action, 'capability-check');
      assert.equal(row.detail.checkpoint, 'drain');
      if (row.audit_id === documentId + '-filed-decision')
        assert.equal(row.correlation_ref, documentId + '-filed');
      if (row.audit_id === signedAuditId)
        assert.equal(row.correlation_ref, documentId + '-sign-v2');
      assert.equal(
        row.detail.capability_id,
        row.audit_id === intakeRef
          ? 'portal.intake'
          : row.audit_id === signedAuditId
            ? 'documents.records'
            : 'documents.intake',
      );
      assert.equal(
        row.detail.grant_state,
        row.audit_id === denialAuditId ? 'scaffolded' : 'simulated',
      );
    }
  }
  const requireMinio = createRequire(
    new URL('../../../../adapters/minio/package.json', import.meta.url),
  );
  const { Client } = requireMinio('minio');
  const compose = readFileSync(new URL('../../../../compose.yaml', import.meta.url), 'utf8');
  const storage = new Client({
    endPoint: host,
    port: storagePort,
    useSSL: false,
    region: 'us-east-1',
    accessKey: /MINIO_ROOT_USER: (\S+)/.exec(compose)[1],
    secretKey: /MINIO_ROOT_PASSWORD: (\S+)/.exec(compose)[1],
  });
  const object = await storage.getObject('documents', 'tenants/' + tenant + '/' + doc.content_hash);
  const digest = createHash('sha256');
  let bytes = 0;
  for await (const chunk of object) {
    bytes += chunk.length;
    digest.update(chunk);
  }
  const objectSha = digest.digest('hex');
  assert.equal(objectSha, doc.content_hash);
  assert.equal(bytes, doc.content_bytes);
  const historySha = createHash('sha256').update(JSON.stringify(a)).digest('hex');
  console.log(
    JSON.stringify({
      mode,
      origin,
      dbPort,
      storagePort,
      intakeRef,
      documentId,
      workItemRef,
      auditIds,
      historySha,
      objectSha,
      bytes,
      counts: Object.fromEntries(Object.entries(a).map(([k, v]) => [k, v.length])),
      tenantBRows: 0,
    }),
  );
} finally {
  await client.end();
}
