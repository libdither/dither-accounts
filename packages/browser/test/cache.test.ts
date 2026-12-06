/**
 * Chromium disk cache relocation (src/cache.ts, Sandbox): putting HTTP `Cache` and V8 `Code Cache` under
 * `$XDG_CACHE_HOME/dither-accounts/chromium/<account>` instead of `<account>/profile/Default/`, and clearing stale
 * profile cache directories on start without touching a profile held by a live Chromium.
 */
import { afterAll, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { wayland, why } from '../../../test/needs.ts';
import { BINS } from '../../sandbox/src/bins.ts';
import { resolveBin } from '../src/bins.ts';
import { CACHE_DIR_ENV, chromiumCacheDir, clearProfileCaches, prepareCacheDir, PROFILE_CACHE_DIRS } from '../src/cache.ts';
import { Sandbox } from '../src/sandbox.ts';

process.env.DITHER_DISPLAY_CLAIMS ??= mkdtempSync(join(tmpdir(), 'display-claims-cache-'));
const root = mkdtempSync(join(tmpdir(), 'dacc-cache-'));
afterAll(() => rmSync(root, { recursive: true, force: true }));

describe('chromiumCacheDir', () => {
  const fakeTemp = '/tmp/fake-temp';

  test('uses XDG_CACHE_HOME when set, otherwise HOME/.cache', () => {
    const acc = '/var/lib/dither/accounts/acct-123';
    const xdg = chromiumCacheDir(acc, { XDG_CACHE_HOME: '/srv/cache', HOME: '/var/home/alice' }, fakeTemp);
    expect(xdg).toMatch(/^\/srv\/cache\/dither-accounts\/chromium\/acct-123-[0-9a-f]{12}$/);

    const fallback = chromiumCacheDir(acc, { HOME: '/var/home/alice' }, fakeTemp);
    expect(fallback).toMatch(/^\/var\/home\/alice\/\.cache\/dither-accounts\/chromium\/acct-123-[0-9a-f]{12}$/);
  });

  test('distinguishes accounts with the same name in different data directories', () => {
    const a = chromiumCacheDir('/data/live/accounts/acct-1', { HOME: '/var/home/alice' }, fakeTemp);
    const b = chromiumCacheDir('/data/lab/accounts/acct-1', { HOME: '/var/home/alice' }, fakeTemp);
    expect(a).not.toBeNull();
    expect(b).not.toBeNull();
    expect(a).not.toBe(b);
  });

  test('respects DITHER_ACCOUNTS_CACHE_DIR override and off/none opt-out', () => {
    const acc = '/var/lib/dither/accounts/acct-123';
    const custom = chromiumCacheDir(acc, { [CACHE_DIR_ENV]: '/srv/custom-cache', HOME: '/var/home/alice' }, fakeTemp);
    expect(custom).toMatch(/^\/srv\/custom-cache\/chromium\/acct-123-[0-9a-f]{12}$/);
    expect(chromiumCacheDir(acc, { [CACHE_DIR_ENV]: 'off', HOME: '/var/home/alice' }, fakeTemp)).toBeNull();
    expect(chromiumCacheDir(acc, { [CACHE_DIR_ENV]: 'none', HOME: '/var/home/alice' }, fakeTemp)).toBeNull();
  });

  test('does not leak throwaway temp account directories into a real HOME cache', () => {
    const tempAcc = join(fakeTemp, 'test-run', 'acct-1');
    expect(chromiumCacheDir(tempAcc, { HOME: '/var/home/alice' }, fakeTemp)).toBeNull();
    expect(chromiumCacheDir(tempAcc, { XDG_CACHE_HOME: '/var/home/alice/.cache', HOME: '/var/home/alice' }, fakeTemp)).toBeNull();

    // A temp XDG_CACHE_HOME (or explicit DITHER_ACCOUNTS_CACHE_DIR) still relocates.
    const tempXdg = join(fakeTemp, 'xdg-cache');
    expect(chromiumCacheDir(tempAcc, { XDG_CACHE_HOME: tempXdg, HOME: '/var/home/alice' }, fakeTemp)).toMatch(
      new RegExp(`^${tempXdg}/dither-accounts/chromium/acct-1-[0-9a-f]{12}$`),
    );
  });
});

describe('clearProfileCaches and prepareCacheDir', () => {
  test('removes stale Default/Cache and Default/Code Cache while keeping cookies and IndexedDB', () => {
    const prof = join(root, 'prof-clean');
    const cache = join(root, 'ext-cache');
    for (const sub of PROFILE_CACHE_DIRS) {
      mkdirSync(join(prof, sub), { recursive: true });
      writeFileSync(join(prof, sub, 'entry'), 'old');
    }
    writeFileSync(join(prof, 'Default', 'Cookies'), 'keep');
    mkdirSync(join(prof, 'Default', 'IndexedDB'), { recursive: true });

    prepareCacheDir(cache);
    expect(statSync(cache).mode & 0o777).toBe(0o700);

    expect(clearProfileCaches(prof, cache)).toBe('removed');
    for (const sub of PROFILE_CACHE_DIRS) expect(existsSync(join(prof, sub))).toBe(false);
    expect(readFileSync(join(prof, 'Default', 'Cookies'), 'utf8')).toBe('keep');
    expect(existsSync(join(prof, 'Default', 'IndexedDB'))).toBe(true);
    expect(clearProfileCaches(prof, cache)).toBe('none');
  });

  test('leaves stale caches alone when a live Chromium holds SingletonLock or cacheDir is inside profile', () => {
    const prof = join(root, 'prof-busy');
    const cache = join(root, 'ext-cache-busy');
    mkdirSync(join(prof, PROFILE_CACHE_DIRS[0]), { recursive: true });
    symlinkSync(`test-host-${process.pid}`, join(prof, 'SingletonLock'));

    expect(clearProfileCaches(prof, cache)).toBe('busy');
    expect(existsSync(join(prof, PROFILE_CACHE_DIRS[0]))).toBe(true);

    rmSync(join(prof, 'SingletonLock'));
    expect(clearProfileCaches(prof, join(prof, 'nested-cache'))).toBe('none');
    expect(existsSync(join(prof, PROFILE_CACHE_DIRS[0]))).toBe(true);
  });
});

describe.skipIf(!why('sway, wayvnc and grim', wayland))('Sandbox --disk-cache-dir', () => {
  test('passes --disk-cache-dir to Chromium, creates it 0700, and clears stale profile caches', async () => {
    const acc = join(root, 'sb-acct');
    const cache = join(root, 'sb-cache');
    const src = join(root, 'sb-ext');
    const argsFile = join(root, 'chromium-args.txt');
    mkdirSync(src, { recursive: true });
    writeFileSync(join(src, 'manifest.json'), JSON.stringify({ manifest_version: 3, name: 'probe', version: '1.0.0' }));
    for (const sub of PROFILE_CACHE_DIRS) {
      mkdirSync(join(acc, 'profile', sub), { recursive: true });
      writeFileSync(join(acc, 'profile', sub, 'stale'), 'bytes');
    }
    writeFileSync(join(acc, 'profile', 'Default', 'Cookies'), 'session');

    const sleep = join(dirname(resolveBin(BINS.env, () => {})), 'sleep');
    const chromium = join(root, 'fake-chromium');
    writeFileSync(chromium, `#!${resolveBin(BINS.sh, () => {})}\nprintf '%s\\n' "$@" > '${argsFile}.tmp'\nmv '${argsFile}.tmp' '${argsFile}'\nexec ${sleep} 600\n`, { mode: 0o755 });

    const logs: string[] = [];
    const sb = new Sandbox({
      accountDir: acc,
      cacheDir: cache,
      display: { backend: 'wayland', display: null },
      width: 640,
      height: 480,
      extensionSrc: src,
      config: {},
      startUrl: 'about:blank',
      chromium,
      log: (l, m) => logs.push(`${l} ${m}`),
    });
    await sb.start();
    try {
      const deadline = Date.now() + 10_000;
      while (!existsSync(argsFile) && Date.now() < deadline) await Bun.sleep(50);
      const args = readFileSync(argsFile, 'utf8').trim().split('\n');
      expect(args).toContain(`--user-data-dir=${join(acc, 'profile')}`);
      expect(args).toContain(`--disk-cache-dir=${cache}`);
      expect(statSync(cache).mode & 0o777).toBe(0o700);
      for (const sub of PROFILE_CACHE_DIRS) expect(existsSync(join(acc, 'profile', sub))).toBe(false);
      expect(readFileSync(join(acc, 'profile', 'Default', 'Cookies'), 'utf8')).toBe('session');
      expect(logs).toContain('info removed stale Chromium disk caches from profile');
    } finally {
      await sb.stop();
    }
  }, 60_000);
});
