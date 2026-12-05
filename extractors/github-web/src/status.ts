/**
 * GitHub (browser) account status from what the active tab shows and whether `meta[name="user-login"]` is populated.
 * Pure, so it is unit-tested directly.
 */

const GITHUB_HOSTS = new Set(['github.com']);
const AUTH_PATH = /^\/(login|session|sessions|signup|password_reset|verified-device)(\/|$)/i;

export type PageKind = 'none' | 'app' | 'signin' | 'other';

export const SIGN_IN_MESSAGE = 'Sign in to GitHub in the live view.';

/** Classify the active tab's URL (origin + path as reported by the extension). */
export function pageKind(url: string | null, testOrigin: string | null = null): PageKind {
  if (!url) return 'none';
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return 'none';
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return 'none';
  const host = u.hostname.toLowerCase();
  const path = u.pathname;
  const onGitHub = GITHUB_HOSTS.has(host) || (!!testOrigin && u.origin === testOrigin);
  if (!onGitHub) return 'other';
  return AUTH_PATH.test(path) ? 'signin' : 'app';
}

export function state(kind: PageKind, signedIn: boolean | null): { status: string; attention: { kind: string; message: string; liveView: boolean } | null } {
  if (kind === 'none') return { status: 'connecting', attention: null };
  if (kind === 'app') {
    if (signedIn === true) return { status: 'online', attention: null };
    if (signedIn === null) return { status: 'connecting', attention: null };
    return { status: 'attention', attention: { kind: 'login', message: SIGN_IN_MESSAGE, liveView: true } };
  }
  return { status: 'attention', attention: { kind: 'login', message: SIGN_IN_MESSAGE, liveView: true } };
}

export function signedInLayer(kind: PageKind, signedIn: boolean | null, handle: string | null, page: string | null): { name: string; state: 'ok' | 'waiting'; note: string } {
  const host = (() => {
    try {
      return page ? new URL(page).hostname : null;
    } catch {
      return null;
    }
  })();
  if (kind === 'app' && signedIn === true) return { name: 'signed in', state: 'ok', note: handle ? `@${handle}` : 'signed in to GitHub' };
  if (kind === 'app' && signedIn === null) return { name: 'signed in', state: 'waiting', note: 'checking GitHub sign-in' };
  if (kind === 'signin' || (kind === 'app' && signedIn === false)) return { name: 'signed in', state: 'waiting', note: 'waiting for sign-in in the live view' };
  if (kind === 'none') return { name: 'signed in', state: 'waiting', note: 'loading GitHub' };
  return { name: 'signed in', state: 'waiting', note: host ? `on ${host}; open github.com in the live view` : 'waiting for GitHub' };
}
