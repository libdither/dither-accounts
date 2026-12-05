/**
 * The cloudflare extractor (docs/cloudflare.md): Cloudflare Dashboard and Zero Trust in a sandboxed browser
 * (statements-common/tabs.ts: Xvfb/Wayland screen, an ordinary Chromium with the account's profile and an extension,
 * live view; no CDP, no automation). You sign in in the live view, or with a GitHub account already here when
 * Cloudflare's "Continue with GitHub" sends a tab to GitHub (packages/browser SignInAsker, docs/signin-relay.md), and
 * apps or agents you approve drive Cloudflare through the `browser` interface (statements-common/browser-ops.ts).
 *
 * Config: { testOrigin?, testSignInOrigins?, noSandbox? } (testOrigin: tests only, a local stand-in origin).
 * Logs hosts and actions; never page contents, cookies, tokens, OAuth links, codes or typed text.
 */
import { join } from 'node:path';
import { displayName, SignInAsker, signInConfig } from '@dither-accounts/browser';
import { type Command, linkManager, StatusError } from '@dither-accounts/link';
import { BrowserOps } from '@dither-accounts/statements-common/browser-ops';
import { BrowserHost } from '@dither-accounts/statements-common/tabs';
import { type PageKind, pageKind, signedInLayer, state as statusOf } from './status.ts';

const STARTED = Date.now();
const link = linkManager({
  onConnect: () => {
    link.emit({ t: 'hello', kind: 'cloudflare', version: '1', interfaces: ['browser'], startedAt: STARTED, capabilities: ['liveView'] });
    status(true);
  },
  onCommand,
  onShutdown: () => {
    browserOps.stop();
    void host.stop();
  },
});
const log = (level: 'debug' | 'info' | 'warn' | 'error', msg: string, data?: unknown) => link.log(level, msg, data);
const cfg = link.config;

const originOf = (v: unknown): string | null => {
  try {
    return new URL(String(v ?? '')).origin;
  } catch {
    return null;
  }
};
const testOrigin: string | null = originOf(cfg.testOrigin);
const testSignInOrigins: Record<string, string> =
  testOrigin && cfg.testSignInOrigins && typeof cfg.testSignInOrigins === 'object'
    ? Object.fromEntries(Object.entries(cfg.testSignInOrigins as Record<string, unknown>).flatMap(([k, v]) => (originOf(v) ? [[k, originOf(v)!]] : [])))
    : {};
const startUrl = testOrigin ? `${testOrigin}/` : 'https://dash.cloudflare.com/';

let page: string | null = null;
let kind: PageKind = 'none';

const host = new BrowserHost({
  link,
  name: 'Cloudflare',
  extensionSrc: join(import.meta.dir, 'extension'),
  startUrl,
  testOrigin,
  signIn: signInConfig(testSignInOrigins),
  onTabs: () => {
    const next = host.activeTab?.url || null;
    if (next !== page) {
      page = next;
      kind = pageKind(page, testOrigin);
      log('info', `tab on ${page ?? 'nothing'} (${kind})`);
    }
    status();
  },
  onChange: () => status(),
  onMessage: (m) => {
    if (signIns.onMessage(m)) status();
  },
});

/** "Continue with GitHub" (or Google) on Cloudflare: the chooser, and the manager's relay to the account you pick. */
const signIns = new SignInAsker({
  bridge: host.bridge,
  ask: (what, input, ms) => link.ask(what, input, ms),
  screen: () => host.sandbox?.screen ?? null,
  log,
  onChange: () => status(),
});

/** The `browser` interface (docs/browser.md): its own tabs on Cloudflare, one call at a time. */
const browserOps = new BrowserOps({ host, log, busy: () => (signIns.busy ? 'a sign-in is under way' : null) });

let lastSent = '';
function status(force = false) {
  const base = host.baseState();
  const s = base ?? statusOf(kind);
  const pending = signIns.pending;
  const layers = [
    ...host.layers(),
    signedInLayer(kind, page),
    ...(pending ? [{ name: 'sign-in', state: 'waiting' as const, note: 'a sign-in with another account here is under way (its chooser is in the live view)' }] : []),
  ];
  const details = {
    display: host.liveView ? displayName(host.display) : null,
    page,
    pageKind: kind,
    extensionAttached: host.attached,
    signInSince: pending ? new Date(pending).toISOString() : null,
    appTabs: browserOps.inUse(),
  };
  const ev = { t: 'status', status: s.status, attention: s.attention, liveView: host.liveView, details, layers };
  const j = JSON.stringify(ev);
  if (host.attached) link.sleep({ busy: signIns.busy ? 'a sign-in' : browserOps.inUse(), wakeAt: null });
  if (j === lastSent && !force) return;
  lastSent = j;
  link.emit(ev);
}

async function onCommand(cmd: Command): Promise<unknown> {
  // The manager's, never an app's: start a sign-in with an account here (docs/signin-relay.md "Starting one").
  if (cmd.t === 'signin.start') {
    if (!host.attached) throw new Error('the sandbox browser is not attached yet');
    return signIns.start(String((cmd as { provider?: unknown }).provider ?? ''));
  }
  const b = browserOps.handle(cmd);
  if (b) return b;
  throw new StatusError(`cloudflare has no operation "${cmd.t}"`, 400);
}

host.start().then(
  (ok) => {
    if (!ok) status(true);
  },
  (e) => {
    log('error', 'boot failed', String((e as Error)?.message ?? e));
    void host.stop().then(() => process.exit(1));
  },
);
