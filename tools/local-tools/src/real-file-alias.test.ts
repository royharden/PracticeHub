import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import {
  permittedRealFileAliasKinds,
  realFileAlias,
  type RealFileAliasHost,
} from './real-file-alias.test-support.js';

// what_bug_this_catches: a helper that quietly swaps the real file symlink for a
// junction on CI (or for an unrelated error) would let CI go green without ever
// proving that the product refuses a real file symlink.
const roots: string[] = [];
function fixture(): { root: string; target: string; link: string } {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'ph-file-alias-')));
  roots.push(root);
  const target = join(root, 'actual.json');
  writeFileSync(target, '{}');
  return { root, target, link: join(root, 'linked.json') };
}
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
const refused = (code: string): Error => Object.assign(new Error(`synthetic ${code}`), { code });
function host(
  platform: string,
  ci: string | undefined,
  code: string,
): RealFileAliasHost & { readonly calls: string[] } {
  const calls: string[] = [];
  return {
    calls,
    platform,
    ci,
    symlink: (_target, _path, type) => {
      calls.push(type);
      throw refused(code);
    },
  };
}

it('rethrows EPERM on CI and never makes the junction form there', () => {
  const f = fixture();
  const ci = host('win32', 'true', 'EPERM');
  expect(() => realFileAlias(f.target, f.link, ci)).toThrow(/synthetic EPERM/);
  expect(ci.calls).toEqual(['file']);
  expect(permittedRealFileAliasKinds(ci)).toEqual(['file-symlink']);
});

it('rethrows EPERM on a non-Windows host', () => {
  const f = fixture();
  const linux = host('linux', undefined, 'EPERM');
  expect(() => realFileAlias(f.target, f.link, linux)).toThrow(/synthetic EPERM/);
  expect(linux.calls).toEqual(['file']);
  expect(permittedRealFileAliasKinds(linux)).toEqual(['file-symlink']);
});

it('rethrows any error other than EPERM on Windows off CI', () => {
  const f = fixture();
  const other = host('win32', undefined, 'EACCES');
  expect(() => realFileAlias(f.target, f.link, other)).toThrow(/synthetic EACCES/);
  expect(other.calls).toEqual(['file']);
});

it('makes a real link on this host, reports its kind, and removes only the link', () => {
  const f = fixture();
  const alias = realFileAlias(f.target, f.link);
  try {
    expect(permittedRealFileAliasKinds()).toContain(alias.kind);
    expect(alias.path).not.toBe(f.target);
    expect(readFileSync(alias.path, 'utf8')).toBe('{}');
    expect(realpathSync.native(alias.path)).toBe(f.target);
  } finally {
    alias.remove();
  }
  expect(() => readFileSync(alias.path)).toThrow();
  expect(readFileSync(f.target, 'utf8')).toBe('{}');
});
