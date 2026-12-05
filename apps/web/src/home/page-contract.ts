/**
 * What a feature page gets from the shell. A feature listed in
 * `apps/server/src/feature-mounts.ts` with `page: '<name>'` has `apps/web/src/<name>/page.tsx`
 * (or `page.ts`) exporting `mount`. The shell has already drawn the header with the practice and
 * the person, and calls `mount` with an empty element inside `<main>`. The page draws one `<h1>`
 * and its own content there.
 */
export interface PageShell {
  /** Who the browser is connected as; for display only, the server decides on every request. */
  readonly connection: {
    readonly role: 'front-desk' | 'clinician' | 'administrator' | 'member';
    readonly practice: string;
    readonly person: string;
  };
  /**
   * Calls this app's own API. `path` starts with the feature's prefix, for example
   * `/api/schedule/day`. A `body` is sent as a JSON POST with the connection's CSRF header;
   * without one the call is a GET.
   */
  api(path: string, body?: unknown): Promise<Response>;
}

export type MountPage = (root: HTMLElement, shell: PageShell) => void;
