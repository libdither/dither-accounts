/**
 * GitHub (browser) kind and GitHub OAuth sign-in relay tests:
 * 1. Pure unit tests for manifest, extension permissions, and status classification (login, 2FA, verified-device,
 *    signed-out github.com, signed-in github.com with user-login handle, off-site pages).
 * 2. End-to-end in real Chromiums (via a real manager) against local FakeGitHub and FakeCloudflare stand-in servers:
 *    - github-web starts signed out (attention) -> signs in -> online with self.handle
 *    - cloudflare triggers POST /api/accounts/:id/sign-in (provider inferred as 'github' from github-web)
 *    - cloudflare clicks "Continue with GitHub" with real input -> blocked before contacting FakeGitHub
 *    - github-web opens /login/oauth/authorize (no response_type param), waits for disabled Authorize button to enable,
 *      clicks Authorize with real input -> redirect code returned to cloudflare -> cloudflare online
 *    - secrets (code, state, client_id, session cookie) never appear in logs or status events
 *    Skipped without browser sandbox tools (test/needs.ts).
 */
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AccountsClient, register } from '@dither-accounts/client';
import { createManager, type Manager } from '@dither-accounts/manager';
import { browserBins } from '../../../test/needs.ts';
import manifest from '../manifest.ts';
import { pageKind, SIGN_IN_MESSAGE, signedInLayer, state } from '../src/status.ts';

// ------------------------------------------------------------------ unit tests

test('manifest and extension permissions cover github.com and GitHub sign-in relay', () => {
  expect(manifest.kind).toBe('github-web');
  expect(manifest.name).toBe('GitHub (browser)');
  expect(manifest.interfaces).toEqual(['browser']);
  expect(manifest.signsIn).toEqual(['github']);
  expect(manifest.screen).toBe(true);
  expect(manifest.sleep).toEqual({ idleMinutes: 30, keepAliveHours: 12 });
  expect(manifest.add?.blurb).toContain('GitHub');
  expect(manifest.add?.next).toContain('GitHub');

  const ext = JSON.parse(readFileSync(join(import.meta.dir, '../src/extension/manifest.json'), 'utf8'));
  expect(ext.manifest_version).toBe(3);
  expect(ext.permissions).toEqual(['tabs', 'scripting', 'webNavigation', 'alarms', 'declarativeNetRequest']);
  expect(ext.host_permissions).toEqual(['https://github.com/*']);
});

test('pageKind, state, and signedInLayer: auth pages, signed-out homepage, signed-in dashboard, other hosts', () => {
  for (const url of [
    'https://github.com/login',
    'https://github.com/login?return_to=%2Fsettings',
    'https://github.com/session',
    'https://github.com/sessions/two-factor',
    'https://github.com/sessions/two-factor/app',
    'https://github.com/sessions/verified-device',
    'https://github.com/signup',
  ]) {
    expect(pageKind(url)).toBe('signin');
    expect(state('signin', false)).toEqual({
      status: 'attention',
      attention: { kind: 'login', message: SIGN_IN_MESSAGE, liveView: true },
    });
  }

  for (const url of ['https://github.com/', 'https://github.com/settings/profile', 'https://github.com/octocat']) {
    expect(pageKind(url)).toBe('app');
  }
  expect(state('app', null)).toEqual({ status: 'connecting', attention: null });
  expect(state('app', false)).toEqual({
    status: 'attention',
    attention: { kind: 'login', message: SIGN_IN_MESSAGE, liveView: true },
  });
  expect(state('app', true)).toEqual({ status: 'online', attention: null });

  expect(pageKind(null)).toBe('none');
  expect(pageKind('')).toBe('none');
  expect(pageKind('about:blank')).toBe('none');
  expect(state('none', null)).toEqual({ status: 'connecting', attention: null });
  expect(pageKind('https://example.com/')).toBe('other');
  expect(state('other', false)).toEqual({
    status: 'attention',
    attention: { kind: 'login', message: SIGN_IN_MESSAGE, liveView: true },
  });

  expect(signedInLayer('app', true, 'octocat', 'https://github.com/')).toEqual({
    name: 'signed in',
    state: 'ok',
    note: '@octocat',
  });
  expect(signedInLayer('app', false, null, 'https://github.com/')).toEqual({
    name: 'signed in',
    state: 'waiting',
    note: 'waiting for sign-in in the live view',
  });
  expect(signedInLayer('signin', false, null, 'https://github.com/login')).toEqual({
    name: 'signed in',
    state: 'waiting',
    note: 'waiting for sign-in in the live view',
  });
});

// ------------------------------------------------------------------ browser e2e

const bins = browserBins('github-web signin relay');
const it = test.skipIf(!bins);

const SESSION_COOKIE = 'secret-gh-session-cookie';
const CF_CLIENT_ID = 'cf-oauth-client';
const CF_STATE = 'cf-state-999';

interface FakeGitHub {
  origin: string;
  authorizeHits: { clientId: string; redirectUri: string; signedIn: boolean }[];
  presses: { trusted: boolean }[];
  navigate(path: string): void;
  stop(): void;
}

function startFakeGitHub(): FakeGitHub {
  const authorizeHits: FakeGitHub['authorizeHits'] = [];
  const presses: FakeGitHub['presses'] = [];
  const waiters: Array<(path: string) => void> = [];
  let pendingNav: string | null = null;
  let codeSeq = 0;

  const navScript = `<script>
    (async function watch() {
      for (;;) {
        try {
          const r = await fetch('/_nav');
          const next = await r.text();
          if (next) {
            location.href = next;
            return;
          }
        } catch {}
        await new Promise((r) => setTimeout(r, 100));
      }
    })();
  </script>`;

  const hasSession = (req: Request) => (req.headers.get('cookie') ?? '').includes(`gh_sess=${SESSION_COOKIE}`);

  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    idleTimeout: 120,
    async fetch(req) {
      const u = new URL(req.url);
      if (u.pathname === '/_nav') {
        if (pendingNav) {
          const next = pendingNav;
          pendingNav = null;
          return new Response(next);
        }
        const next = await new Promise<string>((resolve) => waiters.push(resolve));
        return new Response(next);
      }
      if (u.pathname === '/_signin') {
        const user = u.searchParams.get('user') || 'octocat';
        return new Response(null, {
          status: 302,
          headers: {
            location: `/?u=${encodeURIComponent(user)}`,
            'set-cookie': `gh_sess=${SESSION_COOKIE}; Path=/; HttpOnly`,
          },
        });
      }
      if (u.pathname === '/') {
        const signedIn = hasSession(req);
        const login = signedIn ? (u.searchParams.get('u') || 'octocat') : '';
        return new Response(
          `<!doctype html><html><head><title>GitHub</title><meta name="user-login" content="${login}"></head><body><h1>${signedIn ? `Welcome ${login}` : 'Sign in to GitHub'}</h1>${navScript}</body></html>`,
          { headers: { 'content-type': 'text/html; charset=utf-8' } },
        );
      }
      if (u.pathname === '/login/oauth/authorize') {
        const clientId = u.searchParams.get('client_id') ?? '';
        const redirectUri = u.searchParams.get('redirect_uri') ?? '';
        const stateParam = u.searchParams.get('state') ?? '';
        const signedIn = hasSession(req);
        authorizeHits.push({ clientId, redirectUri, signedIn });
        if (!signedIn) {
          return new Response(null, { status: 302, headers: { location: '/login' } });
        }
        const code = `gho_fake_code_${++codeSeq}`;
        const target = `${redirectUri}?code=${encodeURIComponent(code)}&state=${encodeURIComponent(stateParam)}`;
        return new Response(
          `<!doctype html><html><head><title>Authorize application — GitHub</title><meta name="user-login" content="octocat"></head><body>
            <h1>Authorize Cloudflare</h1>
            <button id="js-oauth-authorize-btn" name="authorize" value="1" disabled style="margin:40px;padding:12px 24px;font-size:16px">Authorize Cloudflare</button>
            <script>
              const btn = document.getElementById('js-oauth-authorize-btn');
              setTimeout(() => { btn.disabled = false; }, 200);
              btn.addEventListener('click', async (ev) => {
                await fetch('/_press', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ trusted: ev.isTrusted }) });
                if (ev.isTrusted) location.href = ${JSON.stringify(target)};
              });
            </script>
          </body></html>`,
          { headers: { 'content-type': 'text/html; charset=utf-8' } },
        );
      }
      if (u.pathname === '/_press' && req.method === 'POST') {
        presses.push((await req.json()) as { trusted: boolean });
        return Response.json({ ok: true });
      }
      if (u.pathname === '/login') {
        return new Response(
          `<!doctype html><html><head><title>Sign in to GitHub</title><meta name="user-login" content=""></head><body><h1>Sign in to GitHub</h1><input type="password" />${navScript}</body></html>`,
          { headers: { 'content-type': 'text/html; charset=utf-8' } },
        );
      }
      return new Response('not found', { status: 404 });
    },
  });

  return {
    origin: `http://127.0.0.1:${server.port}`,
    authorizeHits,
    presses,
    navigate(path: string) {
      if (waiters.length) for (const w of waiters.splice(0)) w(path);
      else pendingNav = path;
    },
    stop() {
      for (const w of waiters.splice(0)) w('');
      server.stop(true);
    },
  };
}

interface FakeCloudflare {
  origin: string;
  pressed: { what: string; trusted: boolean }[];
  githubCodes: string[];
  stop(): void;
}

function startFakeCloudflare(githubOrigin: string): FakeCloudflare {
  const pressed: FakeCloudflare['pressed'] = [];
  const githubCodes: string[] = [];
  let signedIn = false;

  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    idleTimeout: 120,
    async fetch(req) {
      const u = new URL(req.url);
      const origin = u.origin;
      if (u.pathname === '/') {
        return new Response(null, { status: 302, headers: { location: signedIn ? '/acct123/home/domains' : '/login' } });
      }
      if (u.pathname === '/login') {
        // Real GitHub OAuth links omit response_type.
        const authUrl = `${githubOrigin}/login/oauth/authorize?${new URLSearchParams({
          client_id: CF_CLIENT_ID,
          redirect_uri: `${origin}/oauth/github/callback`,
          scope: 'read:user user:email',
          state: CF_STATE,
        })}`;
        return new Response(
          `<!doctype html><html><head><title>Log in — Cloudflare</title></head><body>
            <h1>Log in to Cloudflare</h1>
            <button id="gh" style="margin:40px;padding:12px 24px;font-size:16px">Continue with GitHub</button>
            <script>
              document.getElementById('gh').addEventListener('click', async (ev) => {
                await fetch('/_press', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ what: 'github', trusted: ev.isTrusted }) });
                if (ev.isTrusted) location.href = ${JSON.stringify(authUrl)};
              });
            </script>
          </body></html>`,
          { headers: { 'content-type': 'text/html; charset=utf-8' } },
        );
      }
      if (u.pathname === '/_press' && req.method === 'POST') {
        pressed.push((await req.json()) as { what: string; trusted: boolean });
        return Response.json({ ok: true });
      }
      if (u.pathname === '/oauth/github/callback') {
        const code = u.searchParams.get('code');
        const stateParam = u.searchParams.get('state');
        if (code && stateParam === CF_STATE) {
          githubCodes.push(code);
          signedIn = true;
          return new Response(null, { status: 302, headers: { location: '/acct123/home/domains' } });
        }
        return new Response('bad callback', { status: 400 });
      }
      if (u.pathname === '/acct123/home/domains') {
        return new Response(
          `<!doctype html><html><head><title>Account Home — Cloudflare</title></head><body><h1>Websites</h1><p>example.com — Active</p></body></html>`,
          { headers: { 'content-type': 'text/html; charset=utf-8' } },
        );
      }
      return new Response('not found', { status: 404 });
    },
  });

  return {
    origin: `http://127.0.0.1:${server.port}`,
    pressed,
    githubCodes,
    stop() {
      server.stop(true);
    },
  };
}

let m: Manager | null = null;
let dir: string;
let app: AccountsClient;
const made: string[] = [];
const events: Record<string, any[]> = {};

const until = async <T>(f: () => T | Promise<T>, ms: number, what: string): Promise<NonNullable<T>> => {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const v = await f();
    if (v) return v as NonNullable<T>;
    await Bun.sleep(100);
  }
  throw new Error(`timed out waiting for ${what}`);
};
const statusOf = (a: string) => events[a]?.filter((e) => e.t === 'status').at(-1);
const create = async (kind: string, label: string, config: Record<string, unknown>) =>
  ((await app.admin({ do: 'create', kind, label, config })) as { id: string }).id;
const logOf = (id: string) => readFileSync(join(m!.store.account(id)!.dir, 'adapter.log'), 'utf8');

function processesOf(ids: string[]): number[] {
  const needles = ids.map((id) => `DITHER_ACCOUNT_ID=${id}`);
  const out: number[] = [];
  for (const d of readdirSync('/proc')) {
    if (!/^\d+$/.test(d) || Number(d) === process.pid) continue;
    try {
      const env = readFileSync(`/proc/${d}/environ`, 'utf8').split('\0');
      if (needles.some((n) => env.includes(n))) out.push(Number(d));
    } catch {}
  }
  return out;
}

beforeAll(async () => {
  if (!bins) return;
  dir = mkdtempSync(join(tmpdir(), 'dacc-gh-signin-'));
  m = await createManager({ openPage: true, dataDir: dir, port: 0 });
  const reg = await register(m.url, {
    name: 'gh-signin-app',
    requests: [
      { interface: 'accounts', level: 'manage', kinds: ['github-web', 'cloudflare'] },
      { interface: 'browser', level: 'write', accounts: '*' },
    ],
  });
  for (const r of reg.requests) {
    expect(
      (await fetch(`${m.url}/api/requests/${r.id}/approve`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })).status,
    ).toBe(200);
  }
  app = new AccountsClient({ url: m.url, app: reg.app, token: reg.token, onEvents: (a, list) => (events[a] ??= []).push(...list) });
  await until(() => app.connected, 5000, 'the app connected');
}, 60_000);

afterAll(async () => {
  if (!bins) return;
  app?.close();
  await m?.stop();
  const left = processesOf(made);
  for (const pid of left) {
    try {
      process.kill(pid, 'SIGKILL');
    } catch {}
  }
  rmSync(dir, { recursive: true, force: true });
  expect(left).toEqual([]);
}, 30_000);

it(
  'github-web signs in (attention -> online), then answers Cloudflare Continue with GitHub via real input without Cloudflare contacting GitHub',
  async () => {
    const fakeGh = startFakeGitHub();
    const fakeCf = startFakeCloudflare(fakeGh.origin);
    let ghId = '';
    let cfId = '';
    try {
      // 1. github-web starts signed out -> attention, then signs in -> online with self.handle
      ghId = await create('github-web', 'GitHub (test)', { testOrigin: fakeGh.origin });
      made.push(ghId);
      await until(() => statusOf(ghId)?.status === 'attention' && statusOf(ghId)?.attention?.kind === 'login', 60_000, 'github-web login attention');

      fakeGh.navigate('/_signin?user=octocat');
      await until(() => statusOf(ghId)?.status === 'online' && statusOf(ghId)?.self?.handle === 'octocat', 60_000, 'github-web online as @octocat');

      // 2. cloudflare starts on /login -> attention
      cfId = await create('cloudflare', 'Cloudflare (test)', {
        testOrigin: fakeCf.origin,
        testSignInOrigins: { github: fakeGh.origin },
      });
      made.push(cfId);
      await until(() => statusOf(cfId)?.status === 'attention' && statusOf(cfId)?.details?.pageKind === 'signin', 60_000, 'cloudflare login attention');

      // 3. Start sign-in via POST /api/accounts/:id/sign-in with provider omitted (inferred as 'github' from github-web)
      const r = await fetch(`${m!.url}/api/accounts/${cfId}/sign-in`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ account: ghId }),
      });
      expect(r.status).toBe(200);
      const started = (await r.json()) as { signIn: { provider: string; account: string; running: boolean } };
      expect(started.signIn).toMatchObject({ provider: 'github', account: ghId, running: true });

      // 4. Cloudflare clicks "Continue with GitHub" with real input, github-web clicks Authorize with real input, Cloudflare receives code and goes online
      await until(() => fakeCf.githubCodes.length > 0, 90_000, "GitHub's code at Cloudflare's callback");
      await until(() => statusOf(cfId)?.status === 'online' && statusOf(cfId)?.details?.pageKind === 'app', 60_000, 'cloudflare online after GitHub sign-in');

      const done = await until(async () => {
        const s = ((await (await fetch(`${m!.url}/api/accounts/${cfId}/sign-in`)).json()) as { signIn: { running: boolean; ok: boolean; provider: string } }).signIn;
        return s && !s.running ? s : null;
      }, 30_000, 'started sign-in to finish');
      expect(done).toMatchObject({ ok: true, provider: 'github' });

      expect(fakeCf.pressed).toEqual([{ what: 'github', trusted: true }]);
      expect(fakeGh.presses).toEqual([{ trusted: true }]);
      // Only github-web's signed-in browser ever contacted FakeGitHub; cloudflare's browser never did.
      expect(fakeGh.authorizeHits).toEqual([
        { clientId: CF_CLIENT_ID, redirectUri: `${fakeCf.origin}/oauth/github/callback`, signedIn: true },
      ]);
      expect(fakeCf.githubCodes).toEqual([expect.stringMatching(/^gho_fake_code_\d+$/)]);
      expect(JSON.parse(m!.store.account(cfId)!.config).signInWith).toEqual({ github: ghId });

      expect(logOf(ghId)).toContain('pressed Authorize');
      expect(logOf(cfId)).toContain("pressed the site's GitHub button");

      // Neither log nor status events leak the code, state, client_id, or GitHub session cookie.
      for (const id of [ghId, cfId]) {
        const log = logOf(id);
        for (const secret of [fakeCf.githubCodes[0]!, CF_STATE, CF_CLIENT_ID, SESSION_COOKIE]) {
          expect(log).not.toContain(secret);
          expect(JSON.stringify(events[id])).not.toContain(secret);
        }
      }

      // github-web is back to online with no pending attention.
      await until(() => statusOf(ghId)?.status === 'online' && !statusOf(ghId)?.attention, 10_000, 'github-web back to online');
    } finally {
      if (cfId) await app.admin({ do: 'delete', account: cfId });
      if (ghId) await app.admin({ do: 'delete', account: ghId });
      fakeCf.stop();
      fakeGh.stop();
    }
  },
  180_000,
);
