import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { localSeedPaths } from './cli.js';
import { discoverMigrations } from './migrations.js';
import { assertCurrent50, type MigrationPin } from './current50-discovery.js';

const root = fileURLToPath(new URL('../../../', import.meta.url));
const fixture = JSON.parse(
  readFileSync(new URL('fixtures/current50.json', import.meta.url), 'utf8'),
) as { readonly synthetic: unknown; readonly pins: MigrationPin[] };
const snapshot = fixture.pins;
const frozenSource = readFileSync(
  `${root}/tools/local-tools/src/inventory-migration-journal.db.test.ts`,
  'utf8',
);
const frozenBlock = (frozenSource.split('const forwardPins:')[1] as string).split(
  '\n];',
)[0] as string;
const historical: MigrationPin[] = [
  ...frozenBlock.matchAll(/path: '([^']+)',\s+sha256: '([^']+)',\s+bytes: (\d+)/g),
].map(([, path, sha256, count]) => ({
  path: path as string,
  sha256: sha256 as string,
  bytes: Number(count),
}));
const clone = (): MigrationPin[] => snapshot.map((pin) => ({ ...pin }));

describe('additive current50 discovery proposal - offline only', () => {
  it('keeps the snapshot marked synthetic for the fixture PHI gate', () => {
    // what_bug_this_catches: unwrapping the fixture, or dropping the marker, which turns verify:phi red.
    expect(fixture.synthetic).toBe(true);
    expect(Array.isArray(fixture.pins)).toBe(true);
  });

  it('matches canonical unfiltered discovery against the separately frozen current50 snapshot', () => {
    // what_bug_this_catches: filtered discovery can conceal the voice migration or later SQL drift.
    const actual = discoverMigrations(root).map((m) => ({
      path: m.path,
      sha256: m.sha256,
      bytes: m.size,
    }));
    expect(() => assertCurrent50(actual, snapshot)).not.toThrow();
  });

  it('preserves exact historical fixture bytes, without importing its physical test', () => {
    // what_bug_this_catches: making a new case by silently rewriting the original49 assertions.
    const bytes = readFileSync(
      `${root}/tools/local-tools/src/inventory-migration-journal.db.test.ts`,
    );
    expect(createHash('sha256').update(bytes).digest('hex')).toBe(
      '11d8983beb7ce106f4cb881f96286239dd95939fe3f22391999cc68aff2c6bcb',
    );
    const block = (bytes.toString('utf8').split('const forwardPins:')[1] as string).split(
      '\n];',
    )[0] as string;
    const pins = [...block.matchAll(/path: '([^']+)',\s+sha256: '([^']+)',\s+bytes: (\d+)/g)].map(
      ([, path, sha256, count]) => ({
        path,
        sha256,
        bytes: Number(count),
      }),
    );
    expect(pins).toEqual(historical);
    expect(pins).toHaveLength(49);
  });

  it('accounts for voice and 0075 while preserving all restored historical49 byte tuples', () => {
    // what_bug_this_catches: silently retaining the four superseded dirty SQL tuples after authorized restoration.
    expect(
      snapshot.slice(0, 51).filter((pin) => !historical.some((old) => old.path === pin.path)),
    ).toEqual([
      {
        path: 'modules/voice/migrations/0035-voice.sql',
        sha256: 'fad0acf665a8367ee86a2725b6e05365704ae7a77bb83b7b4394ea6c054e8c37',
        bytes: 4096,
      },
      {
        path: 'modules/documents/migrations/0075-documents-esign-request-id.sql',
        sha256: '33f743da9ad99bf3cd833d1fce35b5d8ffe6c1f637d75a7c21ad4bf394f0bbdf',
        bytes: 882,
      },
    ]);
    expect(historical.filter((old) => !snapshot.some((pin) => pin.path === old.path))).toEqual([]);
    expect(
      historical
        .filter((old) => {
          const pin = snapshot.find((p) => p.path === old.path) as MigrationPin;
          return pin.sha256 !== old.sha256 || pin.bytes !== old.bytes;
        })
        .map((pin) => pin.path),
    ).toEqual([]);
    expect(snapshot[29]?.path).toBe('modules/voice/migrations/0035-voice.sql');
    expect(snapshot[41]?.path).toBe('modules/inventory/migrations/0066-wp075-inventory.sql');
    expect(snapshot[49]?.path).toBe(
      'modules/inventory/migrations/0074-inventory-recall-events.sql',
    );
    expect(snapshot[50]?.path).toBe(
      'modules/documents/migrations/0075-documents-esign-request-id.sql',
    );
    expect(snapshot[53]?.path).toBe('modules/comms/migrations/0078-thread-v2.sql');
    expect(snapshot[54]?.path).toBe('modules/telehealth/migrations/0079-telehealth.sql');
    expect(snapshot[55]?.path).toBe('modules/encounters/migrations/0080-visit-note.sql');
    expect(snapshot[56]?.path).toBe(
      'modules/scheduling/migrations/0081-scheduling-app-writes.sql',
    );
    expect(snapshot).toHaveLength(57);
  });

  it('appends both scheduling forward files byte-for-byte and seeds after tenancy', () => {
    const legacy = ['0032-scheduling', '0034-scheduling-inc2'];
    const tail = snapshot.slice(51, 53);
    expect(tail.map((pin) => pin.path)).toEqual([
      'modules/scheduling/migrations/0076-scheduling-base.sql',
      'modules/scheduling/migrations/0077-scheduling-inc2.sql',
    ]);
    for (const [index, pin] of tail.entries()) {
      expect(readFileSync(`${root}/${pin.path}`)).toEqual(
        readFileSync(`${root}/infra/postgres/migrations/${legacy[index]}.sql`),
      );
    }
    const scheduling = 'infra/postgres/seed/031-scheduling-seed.sql';
    const tenancy = localSeedPaths.indexOf('infra/postgres/seed/003-tenancy-seed.sql');
    expect(tenancy).toBeGreaterThanOrEqual(0);
    expect(localSeedPaths.filter((path) => path === scheduling)).toHaveLength(1);
    expect(localSeedPaths.indexOf(scheduling)).toBeGreaterThan(tenancy);
  });

  it('refuses the historical49 discovery shape', () => {
    // what_bug_this_catches: treating historical discovery as evidence for current50.
    expect(() => assertCurrent50(historical, snapshot)).toThrow('count mismatch');
  });

  it('refuses the former 50-entry shape on either side', () => {
    // what_bug_this_catches: a stale 50 literal, or comparing the two lengths only with each other, accepting a tree or snapshot without 0075.
    const former = clone().slice(0, 50);
    expect(() => assertCurrent50(former, snapshot)).toThrow('count mismatch');
    expect(() => assertCurrent50(clone(), former)).toThrow('count mismatch');
    expect(() => assertCurrent50(former, former)).toThrow('count mismatch');
  });

  it('refuses a changed 0075 tuple at position 51', () => {
    // what_bug_this_catches: a comparison loop still bounded at 50 leaving the new entry unchecked.
    const changed = clone();
    changed[50] = { ...(changed[50] as MigrationPin), sha256: 'changed' };
    expect(() => assertCurrent50(changed, snapshot)).toThrow('position 51');
  });

  it('refuses an unexpected additional migration', () => {
    // what_bug_this_catches: ignoring extra discovered SQL to obtain a matching expected set.
    expect(() =>
      assertCurrent50(
        [
          ...clone(),
          {
            ...(snapshot[0] as MigrationPin),
            path: 'modules/voice/migrations/0099-extra.sql',
          },
        ],
        snapshot,
      ),
    ).toThrow('count mismatch');
  });

  it('refuses reordered files even when the set is unchanged', () => {
    // what_bug_this_catches: accepting path-set equality while journal positions diverge.
    const changed = clone();
    [changed[29], changed[30]] = [changed[30] as MigrationPin, changed[29] as MigrationPin];
    expect(() => assertCurrent50(changed, snapshot)).toThrow('position 30');
  });

  it.each(['sha256', 'bytes', 'path'] as const)(
    'refuses a changed %s at the same position',
    (field) => {
      // what_bug_this_catches: path-only or hash-only matching that misses part of the pinned tuple.
      const changed = clone();
      changed[29] = {
        ...(changed[29] as MigrationPin),
        [field]: field === 'bytes' ? 4097 : 'changed',
      };
      expect(() => assertCurrent50(changed, snapshot)).toThrow('position 30');
    },
  );

  it('refuses duplicate migration paths', () => {
    // what_bug_this_catches: duplicated input concealing an omitted migration.
    const changed = clone();
    changed[30] = { ...(changed[29] as MigrationPin) };
    expect(() => assertCurrent50(changed, snapshot)).toThrow('duplicate path');
  });
});
