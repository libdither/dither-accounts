/**
 * Cloudflare's account status from what the active tab shows. Pure, so it is unit-tested directly.
 */

const DASH_HOSTS = new Set(['dash.cloudflare.com', 'one.dash.cloudflare.com']);
const AUTH_PATH = /^\/(login|sign-up|signup|forgot-password|reset-password|two-factor|2fa|verify|sso|oauth|logout)(\/|$)/i;
const GITHUB_AUTH_PATH = /^\/(login|sessions?)(\/|$)/i;
const CHALLENGE_PATH = /^\/cdn-cgi\/challenge-platform(\/|$)|(^|\/)challenge(\/|$)/i;

export type PageKind = 'none' | 'app' | 'signin' | 'challenge' | 'other';

export const SIGN_IN_MESSAGE = 'Sign in to Cloudflare in the live view (including via GitHub).';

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

  if (host === 'challenges.cloudflare.com' || CHALLENGE_PATH.test(path)) return 'challenge';
  if (host === 'github.com') return GITHUB_AUTH_PATH.test(path) ? 'signin' : 'other';

  const onDash = DASH_HOSTS.has(host) || (!!testOrigin && u.origin === testOrigin);
  if (onDash) return AUTH_PATH.test(path) ? 'signin' : 'app';

  if (host === 'cloudflare.com' || host.endsWith('.cloudflare.com')) {
    return AUTH_PATH.test(path) ? 'signin' : 'other';
  }
  return 'other';
}

export function state(kind: PageKind): { status: string; attention: { kind: string; message: string; liveView: boolean } | null } {
  if (kind === 'app') return { status: 'online', attention: null };
  if (kind === 'none') return { status: 'connecting', attention: null };
  return { status: 'attention', attention: { kind: 'login', message: SIGN_IN_MESSAGE, liveView: true } };
}

export function signedInLayer(kind: PageKind, page: string | null): { name: string; state: 'ok' | 'waiting'; note: string } {
  const host = (() => {
    try {
      return page ? new URL(page).hostname : null;
    } catch {
      return null;
    }
  })();
  if (kind === 'app') return { name: 'signed in', state: 'ok', note: host ? `on ${host}` : 'dashboard open' };
  if (kind === 'challenge') return { name: 'signed in', state: 'waiting', note: 'waiting on a Cloudflare challenge in the live view' };
  if (kind === 'signin') return { name: 'signed in', state: 'waiting', note: 'waiting for sign-in in the live view' };
  if (kind === 'none') return { name: 'signed in', state: 'waiting', note: 'loading Cloudflare Dashboard' };
  return { name: 'signed in', state: 'waiting', note: host ? `on ${host}; open Cloudflare Dashboard in the live view` : 'waiting for Cloudflare Dashboard' };
}
