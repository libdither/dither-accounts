/**
 * The github-web extractor (docs/github-web.md): GitHub in a sandboxed browser (statements-common/tabs.ts: Xvfb/Wayland
 * screen, an ordinary Chromium with the account's profile and an extension, live view; no CDP, no automation). You sign
 * in once in the live view so other accounts (like Cloudflare or any website) can sign in with GitHub through the
 * sign-in relay (packages/browser SignInAnswerer, docs/signin-relay.md), and apps or agents you approve can interact
 * with GitHub through the `browser` interface (statements-common/browser-ops.ts).
 *
 * Config: { testOrigin?, noSandbox? } (testOrigin: tests only, a local stand-in origin).
 * Logs hosts, handles and actions; never page contents, cookies, tokens, OAuth links or codes.
 */
import { join } from 'node:path';
import { displayName, SignInAnswerer } from '@dither-accounts/browser';
import { type Command, linkManager, StatusError } from '@dither-accounts/link';
import { BrowserOps } from '@dither-accounts/statements-common/browser-ops';
import { BrowserHost, sleep } from '@dither-accounts/statements-common/tabs';
import { type PageKind, pageKind, signedInLayer, state as statusOf } from './status.ts';

const STARTED = Date.now();
const link = linkManager({
  onConnect: () => {
    link.emit({ t: 'hello', kind: 'github-web', version: '1', interfaces: ['browser'], startedAt: STARTED, capabilities: ['liveView'] });
    status(true);
  },
  onCommand,
  onShutdown: () => {
    clearInterval(recheckTimer);
    browserOps.stop();
    void host.stop();
  },
});
const log = (level: 'debug' | 'info' | 'warn' | 'error', msg: string, data?: unknown) => link.log(level, msg, data);
const cfg = link.config;

const testOrigin: string | null = typeof cfg.testOrigin === 'string' && cfg.testOrigin ? cfg.testOrigin.replace(/\/$/, '') : null;
const startUrl = testOrigin ? `${testOrigin}/` : 'https://github.com/';

let page: string | null = null;
let kind: PageKind = 'none';
let userLogin: string | null = null;
let signedIn: boolean | null = null;
let lastTabId: number | null = null;
let lastLoading: boolean | undefined;
let probing = false;

const host = new BrowserHost({
  link,
  name: 'GitHub',
  extensionSrc: join(import.meta.dir, 'extension'),
  startUrl,
  testOrigin,
  // Answering side only: include signin-worker without blocking outgoing provider URLs.
  signIn: { consume: [] },
  onTabs: () => {
    const tab = host.activeTab;
    const next = tab?.url || null;
    const nextKind = pageKind(next, testOrigin);
    const urlChanged = next !== page;
    const tabChanged = (tab?.id ?? null) !== lastTabId;
    const finishedLoading = lastLoading === true && !tab?.loading;
    if (urlChanged) {
      page = next;
      kind = nextKind;
      log('info', `tab on ${page ?? 'nothing'} (${kind})`);
      if (kind !== 'app') {
        userLogin = null;
        signedIn = kind === 'none' ? null : false;
      } else if (signedIn === false) {
        // Navigating from /login or a signed-out page to a GitHub page: re-check before reporting attention.
        signedIn = null;
      }
    }
    lastTabId = tab?.id ?? null;
    lastLoading = tab?.loading;
    if (tab && kind === 'app' && !tab.loading && (urlChanged || tabChanged || finishedLoading || signedIn === null)) {
      void probeUser(tab.id);
    }
    status();
  },
  onChange: () => status(),
});

/** Other accounts' "Continue with GitHub", answered in this browser (packages/browser/src/signin.ts). */
const signIns = new SignInAnswerer({
  bridge: host.bridge,
  provider: 'github',
  testOrigin,
  screen: () => host.sandbox?.screen ?? null,
  who: () => userLogin,
  log,
  onChange: () => status(),
});

/** The `browser` interface (docs/browser.md): its own tabs on GitHub, one call at a time. */
const browserOps = new BrowserOps({ host, log, busy: () => (signIns.busy ? 'answering a sign-in' : null) });

async function probeUser(tabId: number) {
  if (probing || !host.attached) return;
  probing = true;
  try {
    const login = await host.exec<string | null>(tabId, 'userLogin', [], 'ISOLATED', 10_000);
    if (host.activeTab?.id !== tabId || kind !== 'app') return;
    const clean = typeof login === 'string' && login.trim() ? login.trim().slice(0, 100) : null;
    const was = signedIn;
    const prevLogin = userLogin;
    userLogin = clean;
    signedIn = !!clean;
    if (signedIn !== was || userLogin !== prevLogin) {
      log('info', signedIn ? `signed in to GitHub as @${userLogin}` : 'GitHub page is not signed in');
    }
    status();
  } catch (e) {
    log('debug', 'could not read GitHub user-login meta tag', String((e as Error)?.message ?? e).slice(0, 120));
  } finally {
    probing = false;
  }
}

// Gentle re-check while sitting on github.com signed out (e.g. a fast redirect or in-place sign-in).
const recheckTimer = setInterval(() => {
  const tab = host.activeTab;
  if (host.attached && tab && kind === 'app' && signedIn !== true && !tab.loading) void probeUser(tab.id);
}, 3_000);
recheckTimer.unref?.();

let lastSent = '';
function status(force = false) {
  const base = host.baseState();
  const relay = signIns.attention();
  const s = base ?? (relay ? { status: 'attention', attention: relay } : statusOf(kind, signedIn));
  const layers = [
    ...host.layers(),
    signedInLayer(kind, signedIn, userLogin, page),
    ...(signIns.current ? [{ name: 'sign-in', state: 'waiting' as const, note: `answering a sign-in to ${signIns.current.site}` }] : []),
  ];
  const details = {
    display: host.liveView ? displayName(host.display) : null,
    page,
    pageKind: kind,
    login: userLogin,
    signedIn,
    extensionAttached: host.attached,
    answeringSignIn: signIns.current?.site ?? null,
    appTabs: browserOps.inUse(),
  };
  const ev = {
    t: 'status',
    status: s.status,
    attention: s.attention,
    liveView: host.liveView,
    ...(userLogin ? { self: { handle: userLogin } } : {}),
    details,
    layers,
  };
  const j = JSON.stringify(ev);
  if (host.attached) link.sleep({ busy: signIns.busy ? 'a sign-in' : browserOps.inUse(), wakeAt: null });
  if (j === lastSent && !force) return;
  lastSent = j;
  link.emit(ev);
}

async function onCommand(cmd: Command): Promise<unknown> {
  if (cmd.t === 'signin.authorize') {
    const end = Date.now() + 30_000;
    while (!host.attached && Date.now() < end) await sleep(200);
    if (!host.attached) throw new Error('the sandbox browser is not attached yet');
    return signIns.authorize(cmd as { url?: unknown; redirect?: unknown; ms?: unknown; auto?: unknown; who?: unknown });
  }
  const b = browserOps.handle(cmd);
  if (b) return b;
  throw new StatusError(`github-web has no operation "${cmd.t}"`, 400);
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
