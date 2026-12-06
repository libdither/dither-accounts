/**
 * Where a browser sandbox's Chromium keeps its HTTP and V8 code caches (`--disk-cache-dir`).
 *
 * Left alone with `--user-data-dir=<account>/profile`, Chromium puts `Default/Cache` and `Default/Code Cache` inside
 * the profile beside cookies and IndexedDB, so every snapshot or backup of the accounts data directory carries gigabytes
 * of rebuildable cache churn. Pointing `--disk-cache-dir` at `$XDG_CACHE_HOME/dither-accounts/chromium/<account>` (or
 * `~/.cache/dither-accounts/chromium/<account>`) moves both out of the profile without changing anything a site can see.
 *
 * Throwaway sandboxes whose account directory is under the system temp directory keep their cache inside the profile
 * unless `DITHER_ACCOUNTS_CACHE_DIR` or a temp `XDG_CACHE_HOME` says otherwise, so tests never leave directories in the
 * caller's `~/.cache`.
 */
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, isAbsolute, join, relative, resolve } from 'node:path';
import { profileHolder } from './worker.ts';

/** Environment override for the base cache directory (`off` / `none` keeps caches in the profile). */
export const CACHE_DIR_ENV = 'DITHER_ACCOUNTS_CACHE_DIR';

/** Subdirectories under `<profile>` that Chromium stops using once `--disk-cache-dir` is set. */
export const PROFILE_CACHE_DIRS = [join('Default', 'Cache'), join('Default', 'Code Cache')] as const;

const isInside = (child: string, parent: string): boolean => {
  const rel = relative(parent, child);
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
};

function cacheKey(absAccountDir: string): string {
  const base = basename(absAccountDir)
    .replace(/[^A-Za-z0-9._-]/g, '_')
    .slice(0, 48);
  const hash = createHash('sha256').update(absAccountDir).digest('hex').slice(0, 12);
  return base && base !== '.' && base !== '..' ? `${base}-${hash}` : hash;
}

/**
 * The `--disk-cache-dir` path for an account directory, or `null` when caches should stay inside the profile.
 * Keyed by `<basename>-<hash(realpath)>` so accounts in different data directories never share a cache.
 */
export function chromiumCacheDir(accountDir: string, env: Record<string, string | undefined> = process.env, tempRoot = tmpdir()): string | null {
  const abs = resolve(accountDir);
  const key = cacheKey(abs);
  const override = env[CACHE_DIR_ENV]?.trim();
  if (override) {
    if (override === 'off' || override === 'none') return null;
    return isAbsolute(override) ? join(override, 'chromium', key) : null;
  }
  const absTemp = resolve(tempRoot);
  const xdg = env.XDG_CACHE_HOME?.trim();
  const xdgAbs = xdg && isAbsolute(xdg) ? resolve(xdg) : null;
  if (isInside(abs, absTemp) && (!xdgAbs || !isInside(xdgAbs, absTemp))) return null;
  const home = env.HOME?.trim();
  const base = xdgAbs ?? (home && isAbsolute(home) ? join(home, '.cache') : null);
  return base ? join(base, 'dither-accounts', 'chromium', key) : null;
}

/** Create the cache directory with owner-only permissions (0700). */
export function prepareCacheDir(cacheDir: string): void {
  mkdirSync(cacheDir, { recursive: true, mode: 0o700 });
  chmodSync(cacheDir, 0o700);
}

export type CacheCleanup = 'removed' | 'none' | 'busy';

/**
 * Before a launch with `--disk-cache-dir`: remove any stale `Default/Cache` and `Default/Code Cache` left inside the
 * profile from before relocation. Leaves them alone if a browser still holds `SingletonLock`, or if `cacheDir` is
 * unset or inside `profileDir`.
 */
export function clearProfileCaches(profileDir: string, cacheDir: string | null): CacheCleanup {
  if (!cacheDir) return 'none';
  if (isInside(resolve(cacheDir), resolve(profileDir))) return 'none';
  if (profileHolder(profileDir) !== null) return 'busy';
  let removed = false;
  for (const sub of PROFILE_CACHE_DIRS) {
    const target = join(profileDir, sub);
    if (!existsSync(target)) continue;
    rmSync(target, { recursive: true, force: true });
    removed = true;
  }
  return removed ? 'removed' : 'none';
}
