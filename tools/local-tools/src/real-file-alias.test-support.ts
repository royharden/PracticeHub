import { mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';

// Test support only: makes a REAL link through which a pinned file can be reached.
//
// 'file-symlink': a real file symlink at `linkPath`. This is the form CI proves
//   (public CI runs on Linux, where it can always be made) and the form any host
//   with the symlink privilege proves.
// 'junction': a real junction `<linkPath>.junction` to the target's folder; the
//   returned path is `<junction>\<basename(target)>`. Its leaf is a regular file,
//   so ONLY the `realpathSync.native(path) !== path` clause of the pinned-file
//   guard refuses it. It does NOT prove leaf-symlink refusal; the per-clause
//   cases in pinned-file-guard.test.ts do that on every host.
//
// The junction form is used only on Windows, only for EPERM (the account lacks
// the file-symlink privilege; Developer Mode is off), and only when CI is unset.
// On CI, on any other platform, and for any other error the symlink failure is
// rethrown: a host that must prove the file symlink reports a failed control.
export type RealFileAliasKind = 'file-symlink' | 'junction';
export interface RealFileAlias {
  readonly kind: RealFileAliasKind;
  readonly path: string;
  readonly remove: () => void;
}
export interface RealFileAliasHost {
  readonly symlink: (target: string, path: string, type: 'file' | 'junction') => void;
  readonly platform: string;
  readonly ci: string | undefined;
}
const actualHost = (): RealFileAliasHost => ({
  symlink: (target, path, type) => symlinkSync(target, path, type),
  platform: process.platform,
  ci: process.env['CI'],
});
const errorCode = (error: unknown): unknown =>
  typeof error === 'object' && error !== null && 'code' in error ? error.code : undefined;

/** The kinds a host is allowed to report: CI and non-Windows hosts must make the file symlink. */
export function permittedRealFileAliasKinds(
  host: Pick<RealFileAliasHost, 'platform' | 'ci'> = actualHost(),
): readonly RealFileAliasKind[] {
  return host.platform === 'win32' && !host.ci ? ['file-symlink', 'junction'] : ['file-symlink'];
}

export function realFileAlias(
  target: string,
  linkPath: string,
  host: RealFileAliasHost = actualHost(),
): RealFileAlias {
  try {
    host.symlink(target, linkPath, 'file');
    return { kind: 'file-symlink', path: linkPath, remove: () => rmSync(linkPath) };
  } catch (error) {
    if (errorCode(error) !== 'EPERM' || !permittedRealFileAliasKinds(host).includes('junction'))
      throw error;
  }
  const junction = `${linkPath}.junction`;
  host.symlink(dirname(target), junction, 'junction');
  // Plain rmSync removes the junction itself; never recursive, which would
  // delete the files of the target's folder.
  return {
    kind: 'junction',
    path: join(junction, basename(target)),
    remove: () => rmSync(junction),
  };
}

/**
 * The kind this host makes, probed once with a real link in a throwaway folder.
 * Tests put it in their titles, so a verbose run names the form that was refused
 * and a green run on a host without the privilege cannot be read as "real file
 * symlink refused". On CI a host that cannot make the file symlink throws here.
 */
export function hostRealFileAliasKind(): RealFileAliasKind {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'ph-file-alias-probe-')));
  try {
    const target = join(root, 'probe.txt');
    writeFileSync(target, 'probe');
    const alias = realFileAlias(target, join(root, 'probe-link.txt'));
    alias.remove();
    return alias.kind;
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}
