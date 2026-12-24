/**
 * The general site kind (docs/site.md): one website, by its address, in a sandboxed browser (statements-common/tabs.ts:
 * Xvfb, an ordinary Chromium with the account's profile and an extension, x11vnc for the live view; no CDP, no
 * automation). It knows nothing of the site: you sign in in the live view, or with an account you already have here
 * when the site's "Continue with Google" sends a tab to Google (packages/browser SignInAsker, docs/signin-relay.md),
 * and an app you approve reads and clicks in it through the `browser` interface (statements-common/browser-ops.ts).
 *
 * The extension may reach the site's host and its subdomains (`https://*.<host>/*`), and nothing else: a page that
 * leaves the site can't be read, and the browser interface opens nothing outside it.
 *
 * Config: { url (https), testOrigin?, testSignInOrigins?, noSandbox? } (testOrigin: tests only, an http loopback site).
 * Logs the site's host and what happened: never a page's address past its path, its text, or what was typed.
 */
import { join } from 'node:path';
import { displayName, SignInAsker, signInConfig } from '@dither-accounts/browser';
import { type Command, linkManager, StatusError } from '@dither-accounts/link';
import { BrowserOps } from '@dither-accounts/statements-common/browser-ops';
import { BrowserHost } from '@dither-accounts/statements-common/tabs';

const STARTED = Date.now();
const link = linkManager({
  onConnect: () => {
    link.emit({ t: 'hello', kind: 'site', version: '1', interfaces: ['browser'], startedAt: STARTED, capabilities: ['liveView'] });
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
const testOrigin = originOf(cfg.testOrigin);
/** The page it opens: an https address, or (tests) one on the test origin. */
const start: string | null = (() => {
  try {
    const u = new URL(String(cfg.url ?? ''));
    return u.protocol === 'https:' || (!!testOrigin && u.origin === testOrigin) ? u.toString() : null;
  } catch {
    return null;
  }
})();
const site = start ? new URL(start) : null;

/** What the extension may reach: the site's host (without www) and its subdomains; the test origin as it is. */
export function sitePatterns(u: URL): string[] {
  if (u.protocol !== 'https:') return [`${u.origin}/*`];
  const host = u.hostname.replace(/^www\./, '');
  return [`https://${host}/*`, `https://*.${host}/*`];
}

const testSignInOrigins: Record<string, string> =
  testOrigin && cfg.testSignInOrigins && typeof cfg.testSignInOrigins === 'object'
    ? Object.fromEntries(Object.entries(cfg.testSignInOrigins as Record<string, unknown>).flatMap(([k, v]) => (originOf(v) ? [[k, originOf(v)!]] : [])))
    : {};

// While pending, release automatically at expiry. After attempting a fill, only closing the tab releases it.
let login: { id: string; origin: string; tabId: number; expires: number; attempted: boolean } | null = null;
const privateTab = () => login && (login.attempted || login.expires > Date.now()) ? login.tabId : null;

const host = new BrowserHost({
  link,
  name: site?.hostname ?? 'site',
  extensionSrc: join(import.meta.dir, 'extension'),
  startUrl: start ?? 'about:blank',
  origins: site ? sitePatterns(site) : [],
  testOrigin,
  signIn: signInConfig(testSignInOrigins),
  onTabs: () => status(),
  onChange: () => status(),
  onMessage: (m) => {
    if (m.t === 'tab-closed' && login && m.tabId === login.tabId) {
      login = null;
      status();
    }
    if (signIns.onMessage(m)) status();
  },
});

/** "Continue with Google" on the site: the chooser, and the manager's relay to the account you pick. */
const signIns = new SignInAsker({ bridge: host.bridge, ask: (what, input, ms) => link.ask(what, input, ms), screen: () => host.sandbox?.screen ?? null, log, onChange: () => status() });

/** The `browser` interface (docs/browser.md): its own tabs on the site, one call at a time. */
const browserOps = new BrowserOps({ host, log, privateTab, busy: () => (signIns.busy ? 'a sign-in is under way' : null) });

// ------------------------------------------------------------------- status
let lastSent = '';
function status(force = false) {
  const base = host.baseState();
  const s = !site
    ? { status: 'error', attention: { kind: 'unknown', message: 'This account has no https address to open: set its Address', liveView: false } }
    : (base ?? { status: 'online', attention: null });
  const pending = signIns.pending;
  const page = host.activeTab?.url ?? null;
  const layers = [
    ...host.layers(),
    { name: 'site', state: site ? 'ok' : 'failed', note: site ? site.hostname : 'no address' },
    ...(pending ? [{ name: 'sign-in', state: 'waiting', note: 'a sign-in with another account here is under way (its chooser is in the live view)' }] : []),
  ];
  const details = {
    display: host.liveView ? displayName(host.display) : null,
    site: site?.origin ?? null,
    page,
    extensionAttached: host.attached,
    signInSince: pending ? new Date(pending).toISOString() : null,
    appTabs: browserOps.inUse(),
  };
  const ev = { t: 'status', status: s.status, attention: s.attention, liveView: host.liveView, details, layers };
  const j = JSON.stringify(ev);
  if (host.attached) link.sleep({ busy: signIns.busy || privateTab() != null ? 'a sign-in' : browserOps.inUse(), wakeAt: null });
  if (j === lastSent && !force) return;
  lastSent = j;
  link.emit(ev);
}

// Manager-only, outside the browser interface. Never type through the shared display or use the clipboard.
async function loginCommand(cmd: Command) {
  if (!host.attached || signIns.busy) return false;
  const preparing = cmd.t === 'login.prepare';
  if (preparing && privateTab() != null) return false;
  const tab = host.activeTab;
  if (!tab?.active) return false;
  // An app request can only target the active tab of this interface. Owner-initiated fills may use the live view.
  if (preparing && cmd.tabId !== undefined && (cmd.tabId !== tab.id || !browserOps.owns(tab.id))) return false;
  const { id, origin, expires } = preparing ? cmd : login ?? {};
  if (typeof id !== 'string' || typeof origin !== 'string' || typeof expires !== 'number' || Date.now() >= expires) return false;
  const info = await host.get(tab.id);
  if (!info.active || info.status !== 'complete' || originOf(info.url) !== origin) return false;
  if (await host.bridge.request({ kind: 'page.call', tabId: tab.id, fn: 'challenge' }, 5000) !== null) return false;
  if (preparing) {
    const publicKey = await host.exec(tab.id, 'login', [{ id, origin, expires }]);
    if (!publicKey || typeof publicKey !== 'string') return false;
    login = { tabId: tab.id, id, origin, expires, attempted: false };
    status();
    setTimeout(() => {
      if (login?.id === id && !login.attempted) {
        login = null;
        status();
      }
    }, Math.max(0, expires - Date.now())).unref();
    return { tabId: tab.id, publicKey };
  }
  if (!login || login.id !== cmd.id || login.tabId !== tab.id || login.attempted || Date.now() >= expires) return false;
  login.attempted = true;
  const { wrapped, iv, ciphertext } = cmd;
  return host.exec(tab.id, 'login', [{ id, wrapped, iv, ciphertext }]);
}

async function onCommand(cmd: Command): Promise<unknown> {
  if (cmd.t === 'login.prepare' || cmd.t === 'login.fill') return browserOps.exclusive(() => loginCommand(cmd));
  // The manager's, never an app's: start a sign-in with an account here (docs/signin-relay.md "Starting one").
  if (cmd.t === 'signin.start') {
    if (!host.attached) throw new Error('the sandbox browser is not attached yet');
    return browserOps.exclusive(async () => {
      if (privateTab() != null) throw new Error('a private login is under way');
      return signIns.start(String(cmd.provider ?? ''));
    });
  }
  const b = browserOps.handle(cmd);
  if (b) return b;
  throw new StatusError(`site has no operation "${cmd.t}"`, 400);
}

if (!site) {
  log('error', 'no https address in the config (url): nothing to open');
  status(true);
} else {
  log('info', `opening ${site.hostname}`);
  host.start().then(
    (ok) => {
      if (!ok) status(true);
    },
    (e) => {
      log('error', 'boot failed', String((e as Error)?.message ?? e));
      void host.stop().then(() => process.exit(1));
    },
  );
}
