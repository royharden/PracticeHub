import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import type * as NodeFs from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { readPinnedFile } from './compose-config.js';

// what_bug_this_catches: the pinned-file guard in compose-config.ts is
//   !stat.isFile() || stat.isSymbolicLink() || realpathSync.native(path) !== path
// A real file symlink trips all three clauses at once, so a real-symlink test
// alone cannot see one clause being deleted, and a host without the file-symlink
// privilege cannot make one at all. Each case below leaves exactly one clause
// able to refuse, on every host.
//
// The REAL readPinnedFile runs. node:fs is passed through unchanged except that
// lstatSync and realpathSync.native answer from `seam` for a path a test names.
// Nothing else is replaced: bytes, hashing and every unnamed path are real.
const seam = vi.hoisted(() => ({
  lstat: new Map<string, { isFile: boolean; isSymbolicLink: boolean }>(),
  native: new Map<string, string>(),
  answered: [] as string[],
}));
vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof NodeFs>();
  const lstatSync = ((...args: Parameters<typeof actual.lstatSync>) => {
    const stat = actual.lstatSync(...args);
    const answer = seam.lstat.get(String(args[0]));
    if (!answer || !stat) return stat;
    seam.answered.push(`lstat:${String(args[0])}`);
    return Object.assign(Object.create(stat) as typeof stat, {
      isFile: () => answer.isFile,
      isSymbolicLink: () => answer.isSymbolicLink,
    });
  }) as typeof actual.lstatSync;
  // compose-config.ts calls realpathSync.native, so the override must sit on
  // the `native` property of the function the product imports.
  const realpathSync = Object.assign(
    ((...args: Parameters<typeof actual.realpathSync>) =>
      actual.realpathSync(...args)) as typeof actual.realpathSync,
    {
      native: ((...args: Parameters<typeof actual.realpathSync.native>) => {
        const answer = seam.native.get(String(args[0]));
        if (answer === undefined) return actual.realpathSync.native(...args);
        seam.answered.push(`native:${String(args[0])}`);
        return answer;
      }) as typeof actual.realpathSync.native,
    },
  );
  const seamed = { ...actual, lstatSync, realpathSync };
  return { ...seamed, default: seamed };
});

const digest = (text: string): string => createHash('sha256').update(text).digest('hex');
const roots: string[] = [];
function fixture(): { root: string; target: string; pin: { path: string; sha256: string } } {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'ph-pinned-guard-')));
  roots.push(root);
  const target = join(root, 'pinned.json');
  writeFileSync(target, '{}');
  writeFileSync(join(root, 'foreign-sentinel.txt'), 'foreign-owned');
  return { root, target, pin: { path: target, sha256: digest('{}') } };
}
function expectUntouched(f: { root: string; target: string }): void {
  expect(readFileSync(f.target, 'utf8')).toBe('{}');
  expect(readFileSync(join(f.root, 'foreign-sentinel.txt'), 'utf8')).toBe('foreign-owned');
}
afterEach(() => {
  seam.lstat.clear();
  seam.native.clear();
  seam.answered.length = 0;
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

it('control: reads a regular pinned file when the seam answers nothing', () => {
  const f = fixture();
  expect(readPinnedFile(f.pin).toString()).toBe('{}');
  expect(seam.answered).toEqual([]);
});

it('isFile clause alone: refuses a real directory, which is neither a link nor redirected', () => {
  const f = fixture();
  const directory = join(f.root, 'folder');
  mkdirSync(directory);
  // Real filesystem, no seam answer: only !stat.isFile() can refuse this path.
  expect(() => readPinnedFile({ path: directory, sha256: digest('{}') })).toThrow(/non-link/);
  expect(seam.answered).toEqual([]);
  expectUntouched(f);
});

it('isSymbolicLink clause alone: refuses a path lstat calls both a file and a link', () => {
  const f = fixture();
  // No real filesystem reports isFile and isSymbolicLink together. It is the
  // only shape that leaves stat.isSymbolicLink() as the single refusing clause.
  seam.lstat.set(f.target, { isFile: true, isSymbolicLink: true });
  expect(() => readPinnedFile(f.pin)).toThrow(/non-link/);
  expect(seam.answered).toEqual([`lstat:${f.target}`]);
  expectUntouched(f);
});

it('realpath clause alone: refuses a regular file whose OS-resolved path differs', () => {
  const f = fixture();
  const elsewhere = join(f.root, 'elsewhere.json');
  writeFileSync(elsewhere, '{}');
  seam.native.set(f.target, elsewhere);
  expect(() => readPinnedFile(f.pin)).toThrow(/non-link/);
  expect(seam.answered).toEqual([`native:${f.target}`]);
  expectUntouched(f);
  expect(readFileSync(elsewhere, 'utf8')).toBe('{}');
});

it('refuses the shape Node reports for a real file symlink even when target bytes match the pin', () => {
  const f = fixture();
  const link = join(f.root, 'linked.json');
  // Stand-in bytes at the link path; lstat and realpath answer as Node does for
  // a file symlink to `target`: not a file, a link, resolving to the target.
  writeFileSync(link, '{}');
  seam.lstat.set(link, { isFile: false, isSymbolicLink: true });
  seam.native.set(link, f.target);
  expect(() => readPinnedFile({ path: link, sha256: digest('{}') })).toThrow(/non-link/);
  expect(seam.answered).toEqual([`lstat:${link}`]);
  expect(readPinnedFile(f.pin).toString()).toBe('{}');
  expectUntouched(f);
});
