/**
 * Cloudflare kind tests:
 * 1. Pure unit tests for status classification (Cloudflare login/sign-up, GitHub OAuth sign-in, challenges,
 *    Cloudflare Dashboard / Zero Trust online, unknown/blank pages) and manifest/extension permissions.
 * 2. End-to-end in a real Chromium (Xvfb/Wayland, the extension, live view) against a local stand-in server:
 *    login attention -> sign-in -> online -> challenge attention -> online again -> browser interface ops
 *    (open, tabs, read, type, guarded button refusal, real click, shot, close, off-site URL refusal).
 *    Skipped without browser sandbox tools (test/needs.ts).
 */
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Server, ServerWebSocket, Subprocess } from 'bun';
import { browserBins } from '../../../test/needs.ts';
import manifest from '../manifest.ts';
import { pageKind, SIGN_IN_MESSAGE, signedInLayer, state } from '../src/status.ts';

// ------------------------------------------------------------------ unit tests

test('manifest and extension permissions cover Cloudflare Dashboard and Zero Trust, with sign-in relay', () => {
  expect(manifest.kind).toBe('cloudflare');
  expect(manifest.name).toBe('Cloudflare');
  expect(manifest.interfaces).toEqual(['browser']);
  expect(manifest.screen).toBe(true);
  expect(manifest.signIn).toEqual({
    sites: [
      'https://dash.cloudflare.com',
      'https://one.dash.cloudflare.com',
      'https://sso.cloudflare.com',
      'https://api.cloudflare.com',
      'https://oidc.iam.cfapi.net',
    ],
  });
  expect(manifest.add?.blurb).toContain('Cloudflare');
  expect(manifest.add?.next).toContain('GitHub');

  const ext = JSON.parse(readFileSync(join(import.meta.dir, '../src/extension/manifest.json'), 'utf8'));
  expect(ext.manifest_version).toBe(3);
  expect(ext.permissions).toEqual(['tabs', 'scripting', 'webNavigation', 'alarms']);
  expect(ext.host_permissions).toEqual([
    'https://dash.cloudflare.com/*',
    'https://one.dash.cloudflare.com/*',
    'https://*.cloudflare.com/*',
  ]);
});

test('pageKind and state: login, sign-up, GitHub OAuth, challenges, and online dashboards', () => {
  // Login & sign-up on Cloudflare
  for (const url of [
    'https://dash.cloudflare.com/login',
    'https://dash.cloudflare.com/login?next=/home',
    'https://dash.cloudflare.com/sign-up',
    'https://dash.cloudflare.com/sign-up/verify',
    'https://dash.cloudflare.com/two-factor',
    'https://one.dash.cloudflare.com/login',
  ]) {
    expect(pageKind(url)).toBe('signin');
    expect(state('signin')).toEqual({
      status: 'attention',
      attention: { kind: 'login', message: SIGN_IN_MESSAGE, liveView: true },
    });
  }

  // GitHub OAuth sign-in flow
  for (const url of [
    'https://github.com/login',
    'https://github.com/login/oauth/authorize',
    'https://github.com/session',
    'https://github.com/sessions/two-factor',
  ]) {
    expect(pageKind(url)).toBe('signin');
  }

  // Cloudflare challenges
  for (const url of [
    'https://challenges.cloudflare.com/cdn-cgi/challenge-platform/h/g',
    'https://dash.cloudflare.com/cdn-cgi/challenge-platform/h/b/orchestrate',
    'https://dash.cloudflare.com/challenge',
  ]) {
    expect(pageKind(url)).toBe('challenge');
    expect(state('challenge')).toEqual({
      status: 'attention',
      attention: { kind: 'login', message: SIGN_IN_MESSAGE, liveView: true },
    });
  }

  // Signed-in dashboard and Zero Trust
  for (const url of [
    'https://dash.cloudflare.com/',
    'https://dash.cloudflare.com/00000000000000000000000000000000/home/domains',
    'https://one.dash.cloudflare.com/',
    'https://one.dash.cloudflare.com/00000000000000000000000000000000/networks/tunnels',
  ]) {
    expect(pageKind(url)).toBe('app');
    expect(state('app')).toEqual({ status: 'online', attention: null });
  }

  // Connecting / non-dashboard pages
  expect(pageKind(null)).toBe('none');
  expect(pageKind('')).toBe('none');
  expect(pageKind('about:blank')).toBe('none');
  expect(state('none')).toEqual({ status: 'connecting', attention: null });
  expect(pageKind('https://example.com/')).toBe('other');
  expect(state('other')).toEqual({
    status: 'attention',
    attention: { kind: 'login', message: SIGN_IN_MESSAGE, liveView: true },
  });

  // Layers
  expect(signedInLayer('app', 'https://dash.cloudflare.com/acct/home')).toEqual({ name: 'signed in', state: 'ok', note: 'on dash.cloudflare.com' });
  expect(signedInLayer('signin', 'https://github.com/login')).toEqual({ name: 'signed in', state: 'waiting', note: 'waiting for sign-in in the live view' });
  expect(signedInLayer('challenge', 'https://challenges.cloudflare.com/')).toEqual({ name: 'signed in', state: 'waiting', note: 'waiting on a Cloudflare challenge in the live view' });
});

// ------------------------------------------------------------------ browser e2e

const bins = browserBins('cloudflare browser');
const it = test.skipIf(!bins);

interface FakeCloudflare {
  origin: string;
  created: { name: string; trusted: boolean }[];
  navigate(path: string): void;
  stop(): void;
}

function startFakeCloudflare(): FakeCloudflare {
  const created: FakeCloudflare['created'] = [];
  const waiters: Array<(path: string) => void> = [];
  let pendingNav: string | null = null;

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
        const next = await new Promise<string>((resolve) => {
          waiters.push(resolve);
        });
        return new Response(next);
      }
      if (u.pathname === '/') {
        return new Response(null, { status: 302, headers: { location: '/login' } });
      }
      if (u.pathname === '/login') {
        return new Response(
          `<!doctype html><html><head><title>Log in — Cloudflare</title></head><body><h1>Log in to Cloudflare</h1><button>Continue with GitHub</button>${navScript}</body></html>`,
          { headers: { 'content-type': 'text/html; charset=utf-8' } },
        );
      }
      if (u.pathname === '/cdn-cgi/challenge-platform/check') {
        return new Response(
          `<!doctype html><html><head><title>Just a moment…</title></head><body><p>Verify you are human</p>${navScript}</body></html>`,
          { headers: { 'content-type': 'text/html; charset=utf-8' } },
        );
      }
      if (u.pathname === '/acct123/home/domains') {
        return new Response(
          `<!doctype html><html><head><title>Account Home — Cloudflare</title></head><body><h1>Websites</h1><p>example.com — Active</p>${navScript}</body></html>`,
          { headers: { 'content-type': 'text/html; charset=utf-8' } },
        );
      }
      if (u.pathname === '/acct123/networks/tunnels') {
        return new Response(
          `<!doctype html><html><head><title>Tunnels — Cloudflare Zero Trust</title></head><body>
            <h1>Cloudflare Tunnels</h1>
            <label for="tname">Tunnel name</label>
            <input id="tname" type="text" placeholder="my-tunnel" />
            <button id="create">Create tunnel</button>
            <button id="del">Delete tunnel</button>
            <script>
              document.getElementById('create').addEventListener('click', async (ev) => {
                const name = document.getElementById('tname').value;
                await fetch('/_create', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name, trusted: ev.isTrusted }) });
                location.href = '/acct123/networks/tunnels/created';
              });
            </script>
          </body></html>`,
          { headers: { 'content-type': 'text/html; charset=utf-8' } },
        );
      }
      if (u.pathname === '/_create' && req.method === 'POST') {
        const body = (await req.json()) as { name: string; trusted: boolean };
        created.push(body);
        return Response.json({ ok: true });
      }
      if (u.pathname === '/acct123/networks/tunnels/created') {
        return new Response(
          `<!doctype html><html><head><title>Tunnel created — Cloudflare</title></head><body><h1>Tunnel ready</h1></body></html>`,
          { headers: { 'content-type': 'text/html; charset=utf-8' } },
        );
      }
      return new Response('not found', { status: 404 });
    },
  });

  return {
    origin: `http://127.0.0.1:${server.port}`,
    created,
    navigate(path: string) {
      if (waiters.length) {
        for (const w of waiters.splice(0)) w(path);
      } else {
        pendingNav = path;
      }
    },
    stop() {
      for (const w of waiters.splice(0)) w('');
      server.stop(true);
    },
  };
}

let fake: FakeCloudflare;
let hub: Server<undefined>;
let sock: ServerWebSocket<undefined> | null = null;
let proc: Subprocess | null = null;
let dir: string;
const events: any[] = [];
const replies = new Map<string, any>();

const lastStatus = () => events.filter((e) => e.t === 'status').at(-1);
const until = async (f: () => boolean, ms: number, what: string) => {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (f()) return;
    await Bun.sleep(100);
  }
  const st = lastStatus();
  throw new Error(`timed out waiting for ${what}; last status ${JSON.stringify(st && { status: st.status, attention: st.attention, layers: st.layers, details: st.details })}`);
};
async function call(t: string, input: Record<string, unknown> = {}) {
  const rid = `r${Math.random().toString(36).slice(2)}`;
  sock!.send(JSON.stringify({ t, rid, ...input }));
  await until(() => replies.has(rid), 20_000, `a reply to ${t}`);
  const r = replies.get(rid);
  if (!r.ok) throw new Error(`${t}: ${r.error}`);
  return r.result;
}

beforeAll(async () => {
  if (!bins) return;
  fake = startFakeCloudflare();
  hub = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch(req, server) {
      return server.upgrade(req) ? undefined : new Response('no', { status: 400 });
    },
    websocket: {
      open(ws) {
        sock = ws;
      },
      message(_ws, m) {
        const e = JSON.parse(String(m));
        if (e.t === 'reply') replies.set(e.id, e);
        else events.push(e);
      },
    },
  });
  dir = mkdtempSync(join(tmpdir(), 'dacc-cloudflare-'));
  proc = Bun.spawn(['bun', join(import.meta.dir, '../src/main.ts')], {
    env: {
      ...process.env,
      DITHER_HUB_URL: `ws://127.0.0.1:${hub.port}/extractor`,
      DITHER_ACCOUNT_ID: 'acc_cftest',
      DITHER_ADAPTER_TOKEN: 'token',
      DITHER_ACCOUNT_DIR: dir,
      DITHER_ACCOUNT_CONFIG: JSON.stringify({ testOrigin: fake.origin }),
      DITHER_ACCOUNT_LABEL: 'Cloudflare test',
    },
    stdout: 'ignore',
    stderr: 'ignore',
  });
}, 30_000);

afterAll(async () => {
  if (!bins) return;
  try {
    sock?.send(JSON.stringify({ t: 'shutdown' }));
  } catch {}
  const exited = proc ? await Promise.race([proc.exited, Bun.sleep(8000).then(() => null)]) : 0;
  if (exited === null) proc?.kill('SIGKILL');
  hub?.stop(true);
  fake?.stop();
  rmSync(dir, { recursive: true, force: true });
}, 30_000);

it(
  'starts on login attention, goes online after sign-in, handles challenge attention, and drives tabs via browser ops',
  async () => {
    fake.created.length = 0;
    await until(() => events.some((e) => e.t === 'hello'), 20_000, 'hello');
    expect(events.find((e) => e.t === 'hello')).toMatchObject({
      kind: 'cloudflare',
      interfaces: ['browser'],
      capabilities: ['liveView'],
    });

    // Starts redirected to /login → attention with liveView
    await until(() => lastStatus()?.status === 'attention' && lastStatus()?.details?.pageKind === 'signin', 60_000, 'login attention');
    expect(lastStatus().attention).toEqual({ kind: 'login', message: SIGN_IN_MESSAGE, liveView: true });

    // Owner signs in → dashboard → online
    fake.navigate('/acct123/home/domains');
    await until(() => lastStatus()?.status === 'online' && lastStatus()?.details?.pageKind === 'app', 30_000, 'online after sign-in');

    // Challenge page → attention again, then back to dashboard → online
    fake.navigate('/cdn-cgi/challenge-platform/check');
    await until(() => lastStatus()?.status === 'attention' && lastStatus()?.details?.pageKind === 'challenge', 30_000, 'challenge attention');
    fake.navigate('/acct123/home/domains');
    await until(() => lastStatus()?.status === 'online' && lastStatus()?.details?.pageKind === 'app', 30_000, 'online after challenge');

    // Browser interface: off-site refused, read before open fails, real input works, guarded Delete refused below manage
    await expect(call('browser.read')).rejects.toThrow(/no tab of this interface is open/);
    await expect(call('browser.open', { url: 'https://elsewhere.example.com/' })).rejects.toThrow(/not this account's site/);

    const opened = await call('browser.open', { url: `${fake.origin}/acct123/networks/tunnels` });
    expect(opened).toMatchObject({ title: 'Tunnels — Cloudflare Zero Trust', challenge: null });
    const tabId = opened.tabId;
    expect((await call('browser.tabs')).tabs).toEqual([expect.objectContaining({ tabId, active: true })]);

    const page = await call('browser.read');
    expect(page.text).toContain('Cloudflare Tunnels');
    const el = (name: string) => page.elements.find((e: any) => e.name === name);
    expect(el('Tunnel name')).toMatchObject({ role: 'textbox' });
    expect(el('Create tunnel')).toMatchObject({ role: 'button' });
    expect(el('Create tunnel').guarded).toBeUndefined();
    expect(el('Delete tunnel')).toMatchObject({ role: 'button', guarded: true });

    await call('browser.type', { ref: el('Tunnel name').ref, text: 'edge-tunnel' });
    await expect(call('browser.click', { ref: el('Delete tunnel').ref })).rejects.toThrow(/only browser.press/);

    const shot = await call('browser.shot');
    expect(Buffer.from(shot.base64, 'base64').subarray(1, 4).toString()).toBe('PNG');

    const after = await call('browser.click', { ref: el('Create tunnel').ref });
    expect(after.url).toBe(`${fake.origin}/acct123/networks/tunnels/created`);
    expect(fake.created).toEqual([{ name: 'edge-tunnel', trusted: true }]);

    expect(await call('browser.close', { tabId })).toEqual({ closed: true });
    await expect(call('browser.read', { tabId })).rejects.toThrow(/not one this interface opened|closed/);

    // Return to /login so --rerun-each starts from the same signed-out state.
    fake.navigate('/login');
    await until(() => lastStatus()?.status === 'attention' && lastStatus()?.details?.pageKind === 'signin', 30_000, 'reset to login');
  },
  180_000,
);
