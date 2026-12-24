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
import { inflateSync } from 'node:zlib';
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
  domChecks: { cc: string; exp?: string; cvv: string; overlays: number }[];
  navigate(path: string): void;
  stop(): void;
}

/** Counts pure-red pixels (R>220, G<40, B<40) in an 8-bit RGB/RGBA PNG buffer. */
function countPureRedPixels(png: Buffer): number {
  let off = 8;
  let w = 0;
  let h = 0;
  let colorType = 0;
  const idat: Buffer[] = [];
  while (off + 8 <= png.length) {
    const len = png.readUInt32BE(off);
    const type = png.subarray(off + 4, off + 8).toString('ascii');
    const data = png.subarray(off + 8, off + 8 + len);
    if (type === 'IHDR') {
      w = data.readUInt32BE(0);
      h = data.readUInt32BE(4);
      colorType = data[9]!;
    } else if (type === 'IDAT') {
      idat.push(data);
    } else if (type === 'IEND') {
      break;
    }
    off += 12 + len;
  }
  const bpp = colorType === 6 ? 4 : colorType === 2 ? 3 : 0;
  if (!w || !h || !bpp) throw new Error(`unsupported PNG format: ${w}x${h} colorType=${colorType}`);
  const raw = inflateSync(Buffer.concat(idat));
  const stride = w * bpp;
  const prev = new Uint8Array(stride);
  const cur = new Uint8Array(stride);
  let red = 0;
  for (let y = 0; y < h; y++) {
    const rowOff = y * (stride + 1);
    const filter = raw[rowOff]!;
    for (let i = 0; i < stride; i++) {
      const x = raw[rowOff + 1 + i]!;
      const a = i >= bpp ? cur[i - bpp]! : 0;
      const b = prev[i]!;
      const c = i >= bpp ? prev[i - bpp]! : 0;
      let v = x;
      if (filter === 1) v = (x + a) & 0xff;
      else if (filter === 2) v = (x + b) & 0xff;
      else if (filter === 3) v = (x + ((a + b) >> 1)) & 0xff;
      else if (filter === 4) {
        const p = a + b - c;
        const pa = Math.abs(p - a);
        const pb = Math.abs(p - b);
        const pc = Math.abs(p - c);
        const pr = pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
        v = (x + pr) & 0xff;
      }
      cur[i] = v;
    }
    for (let x = 0; x < w; x++) {
      const r = cur[x * bpp]!;
      const g = cur[x * bpp + 1]!;
      const b = cur[x * bpp + 2]!;
      if (r > 220 && g < 40 && b < 40) red++;
    }
    prev.set(cur);
  }
  return red;
}

function startFakeCloudflare(): FakeCloudflare {
  const created: FakeCloudflare['created'] = [];
  const domChecks: FakeCloudflare['domChecks'] = [];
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
      if (u.pathname === '/acct123/billing/payment') {
        return new Response(
          `<!doctype html><html><head><title>Payment — Cloudflare</title></head><body style="background:#ffffff;color:#111;margin:20px;font-family:sans-serif">
            <h1>Billing Payment</h1>
            <label for="bname">Billing name</label>
            <input id="bname" type="text" value="Acme Corp" /><br/>
            <label for="cc">Card number</label>
            <input id="cc" autocomplete="cc-number" value="4111 1111 1111 1111" style="background:#ff0000;color:#ffffff;width:240px;height:32px;border:0" /><br/>
            <label for="exp">Expiry</label>
            <input id="exp" autocomplete="cc-exp" value="01/29" style="background:#ff0000;color:#ffffff;width:90px;height:32px;border:0" /><br/>
            <label for="cvv">CVV</label>
            <input id="cvv" name="cvv" value="123" style="background:#ff0000;color:#ffffff;width:80px;height:32px;border:0" /><br/>
            <p>Backup card: 4242 4242 4242 4242 (CVV: 987)</p>
            <iframe title="Secure card payment input frame" srcdoc="<html><body style='margin:0;background:#ff0000'></body></html>" style="width:400px;height:140px;border:0;display:block"></iframe>
            <!-- Hidden / invisible captchas must NOT trigger challenge -->
            <iframe src="https://challenges.cloudflare.com/turnstile/v0/invisible" style="display:none;width:300px;height:65px"></iframe>
            <iframe src="https://challenges.cloudflare.com/turnstile/v0/zero" style="width:0;height:0;border:0"></iframe>
            <div class="grecaptcha-badge"><iframe src="https://www.google.com/recaptcha/api2/anchor?size=invisible" style="width:256px;height:60px"></iframe></div>
            <button id="check-dom">Verify DOM</button>
            <button id="pay-now">Pay now</button>
            <script>
              document.getElementById('check-dom').addEventListener('click', async () => {
                await fetch('/_domcheck', {
                  method: 'POST',
                  headers: { 'content-type': 'application/json' },
                  body: JSON.stringify({
                    cc: document.getElementById('cc').value,
                    exp: document.getElementById('exp').value,
                    cvv: document.getElementById('cvv').value,
                    overlays: document.querySelectorAll('[data-redact-mask]').length,
                  }),
                });
              });
              document.getElementById('pay-now').addEventListener('click', async (ev) => {
                await fetch('/_create', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name: 'paid:' + document.getElementById('cc').value.slice(-4), trusted: ev.isTrusted }) });
                location.href = '/acct123/networks/tunnels/created';
              });
            </script>
          </body></html>`,
          { headers: { 'content-type': 'text/html; charset=utf-8' } },
        );
      }
      if (u.pathname === '/_domcheck' && req.method === 'POST') {
        domChecks.push((await req.json()) as { cc: string; cvv: string; overlays: number });
        return Response.json({ ok: true });
      }
      if (u.pathname === '/acct123/checking') {
        return new Response(
          '<!doctype html><title>Just a moment…</title><h1>Performing security verification</h1><p>Checking your browser.</p>',
          { headers: { 'content-type': 'text/html; charset=utf-8' } },
        );
      }
      if (u.pathname === '/acct123/billing/visible-captcha') {
        return new Response(
          `<!doctype html><html><head><title>Captcha — Cloudflare</title></head><body>
            <h1>Please verify</h1>
            <iframe src="https://challenges.cloudflare.com/turnstile/v0/widget" srcdoc="<html><body>turnstile</body></html>" style="width:300px;height:65px;border:1px solid #999"></iframe>
          </body></html>`,
          { headers: { 'content-type': 'text/html; charset=utf-8' } },
        );
      }
      if (u.pathname === '/acct123/verify/methods') {
        return new Response(
          `<!doctype html><html><head><title>Verify — Cloudflare</title><style>
            .tile { display:inline-block; width:180px; height:120px; border:1px solid #333; cursor:pointer; margin:8px; padding:12px; }
            .sr-only { position:absolute; width:1px; height:1px; overflow:hidden; clip-path:inset(50%); }
            .overlay { position:absolute; inset:0; background:#eee; border:1px solid #999; z-index:99; }
          </style></head><body style="margin:20px;font-family:sans-serif">
            <section style="cursor:pointer">
              <div id="cc-tile" class="tile"><div><b>Credit card</b></div></div>
              <div id="del-tile" class="tile"><span>Delete profile</span></div>
            </section>
            <label id="radio-card" style="display:inline-block;padding:10px;border:1px solid #333;cursor:pointer">
              <input id="hidden-radio" type="radio" class="sr-only" />
              <span>Use backup method</span>
            </label>
            <div id="shadow-host"></div>
            <div style="margin-top:20px;position:relative;display:inline-block">
              <input id="secret-field" aria-label="Verification pin" type="text" style="width:240px;height:32px" />
              <div id="blocking-popup" class="overlay">Autofill popup</div>
            </div>
            <div id="status"></div>
            <script>
              const status = document.getElementById('status');
              document.getElementById('cc-tile').addEventListener('click', (ev) => { status.textContent = 'cc:' + ev.isTrusted; });
              document.getElementById('hidden-radio').addEventListener('change', () => { status.textContent = 'radio:' + document.getElementById('hidden-radio').checked; });
              const sh = document.getElementById('shadow-host').attachShadow({ mode: 'open' });
              sh.innerHTML = '<button id="sh-btn">Shadow action</button>';
              sh.getElementById('sh-btn').addEventListener('click', (ev) => { status.textContent = 'shadow:' + ev.isTrusted; });
              // Simulate a browser popup that steals the first click over #secret-field and closes on Escape.
              document.addEventListener('keydown', (ev) => {
                if (ev.key === 'Escape') document.getElementById('blocking-popup').style.display = 'none';
              });
            </script>
          </body></html>`,
          { headers: { 'content-type': 'text/html; charset=utf-8' } },
        );
      }
      return new Response('not found', { status: 404 });
    },
  });

  return {
    origin: `http://127.0.0.1:${server.port}`,
    created,
    domChecks,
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
    expect(shot.redactedCount).toBe(0);

    const after = await call('browser.click', { ref: el('Create tunnel').ref });
    expect(after.url).toBe(`${fake.origin}/acct123/networks/tunnels/created`);
    expect(fake.created).toEqual([{ name: 'edge-tunnel', trusted: true }]);

    // Payment page: hidden/invisible Turnstile & reCAPTCHA badges do NOT trigger challenge;
    // browser.read masks card/CVV inputs and scrubs PAN/CVV text; browser.shot masks all red
    // card inputs and payment iframes with opaque overlays and restores DOM untouched afterward.
    fake.domChecks.length = 0;
    const payNav = await call('browser.go', { tabId, url: `${fake.origin}/acct123/billing/payment` });
    expect(payNav.challenge).toBeNull();

    const payPage = await call('browser.read', { tabId });
    expect(payPage.challenge).toBeNull();
    expect(payPage.text).not.toContain('4242 4242 4242 4242');
    expect(payPage.text).toContain('••••4242');
    expect(payPage.text).not.toContain('987');
    expect(payPage.text).toContain('CVV: •••');
    const payEl = (name: string) => payPage.elements.find((e: any) => e.name === name);
    expect(payEl('Billing name')).toMatchObject({ role: 'textbox', value: 'Acme Corp' });
    expect(payEl('Billing name').sensitive).toBeUndefined();
    expect(payEl('Card number')).toMatchObject({ role: 'textbox', value: '(filled)', sensitive: true });
    expect(payEl('CVV')).toMatchObject({ role: 'textbox', value: '(filled)', sensitive: true });
    expect(JSON.stringify(payPage)).not.toContain('4111 1111 1111 1111');
    expect(JSON.stringify(payPage)).not.toContain('"123"');

    const payShot = await call('browser.shot', { tabId });
    expect(payShot.redactedCount).toBeGreaterThanOrEqual(4);
    const payPng = Buffer.from(payShot.base64, 'base64');
    expect(payPng.subarray(1, 4).toString()).toBe('PNG');
    // Every pure-red card input and payment iframe region must be completely covered by opaque overlays.
    expect(countPureRedPixels(payPng)).toBe(0);

    // Clicking Verify DOM confirms overlays were removed and original input values were never mutated.
    await call('browser.click', { tabId, ref: payEl('Verify DOM').ref });
    expect(fake.domChecks).toEqual([{ cc: '4111 1111 1111 1111', exp: '01/29', cvv: '123', overlays: 0 }]);

    // Internal broker ops: _typeCard types PAN/exp/CVV with real keystrokes and checks URL TOCTOU
    await expect(
      call('browser._typeCard', {
        tabId,
        expectedUrl: `${fake.origin}/wrong-page`,
        pan: '4000000000009999',
        exp: '11/31',
        cvv: '456',
        panRef: payEl('Card number').ref,
        expRef: payEl('Expiry').ref,
        cvvRef: payEl('CVV').ref,
      }),
    ).rejects.toThrow(/URL changed/);

    const filled = await call('browser._typeCard', {
      tabId,
      expectedUrl: `${fake.origin}/acct123/billing/payment`,
      pan: '4000000000009999',
      exp: '11/31',
      cvv: '456',
      panRef: payEl('Card number').ref,
      expRef: payEl('Expiry').ref,
      cvvRef: payEl('CVV').ref,
    });
    expect(filled.filled).toEqual(['pan', 'exp', 'cvv']);
    await call('browser.click', { tabId, ref: payEl('Verify DOM').ref });
    expect(fake.domChecks.at(-1)).toEqual({ cc: '4000000000009999', exp: '11/31', cvv: '456', overlays: 0 });

    // Internal broker ops: _inspectRef and _pressVerified (TOCTOU check + real click on guarded Pay now button)
    const payRef = payEl('Pay now').ref;
    const insp = await call('browser._inspectRef', { tabId, ref: payRef });
    expect(insp).toMatchObject({ name: 'Pay now', guarded: true, tag: 'button' });
    await expect(
      call('browser._pressVerified', { tabId, ref: payRef, expectedUrl: insp.url, expectedName: 'Different label' }),
    ).rejects.toThrow(/button label changed/);
    const pressed = await call('browser._pressVerified', { tabId, ref: payRef, expectedUrl: insp.url, expectedName: 'Pay now' });
    expect(pressed.url).toBe(`${fake.origin}/acct123/networks/tunnels/created`);
    expect(fake.created.at(-1)).toEqual({ name: 'paid:9999', trusted: true });

    // A full-page check that never redirects must remain visible to the caller and the owner handoff.
    const waiting = await call('browser.go', { tabId, url: `${fake.origin}/acct123/checking` });
    expect(waiting.challenge).toBe('a security check in progress');
    expect((await call('browser.read', { tabId })).challenge).toBe(waiting.challenge);
    expect((await call('browser._challenge', { tabId })).challenge).toBe(waiting.challenge);

    // Visible Turnstile captcha iframe DOES trigger challenge.
    const capNav = await call('browser.go', { tabId, url: `${fake.origin}/acct123/billing/visible-captcha` });
    expect(capNav.challenge).toBe('a captcha');

    // General-purpose clickable elements (pointer-cursor tiles, sr-only radio label, shadow DOM, guarded tile)
    // and focus-verified typing (dismissing an intercepting popup with Escape before typing).
    await call('browser.go', { tabId, url: `${fake.origin}/acct123/verify/methods` });
    const mPage = await call('browser.read', { tabId });
    const mEl = (name: string) => mPage.elements.find((e: any) => e.name === name);
    expect(mEl('Credit card')).toMatchObject({ role: 'button' });
    expect(mPage.elements.filter((e: any) => e.name === 'Credit card').length).toBe(1);
    expect(mEl('Delete profile')).toMatchObject({ role: 'button', guarded: true });
    expect(mEl('Use backup method')).toMatchObject({ role: 'radio', value: 'false' });
    expect(mEl('Shadow action')).toMatchObject({ role: 'button' });

    await expect(call('browser.click', { tabId, ref: mEl('Delete profile').ref })).rejects.toThrow(/only browser.press/);
    await call('browser.click', { tabId, ref: mEl('Credit card').ref });
    expect((await call('browser.read', { tabId })).text).toContain('cc:true');

    const mPage2 = await call('browser.read', { tabId });
    await call('browser.click', { tabId, ref: mPage2.elements.find((e: any) => e.name === 'Use backup method').ref });
    const mPage3 = await call('browser.read', { tabId });
    expect(mPage3.elements.find((e: any) => e.name === 'Use backup method')).toMatchObject({ role: 'radio', value: 'true' });

    await call('browser.click', { tabId, ref: mPage3.elements.find((e: any) => e.name === 'Shadow action').ref });
    const mPage4 = await call('browser.read', { tabId });
    expect(mPage4.text).toContain('shadow:true');

    // Overlay sits directly over #secret-field until Escape dismisses it: browser.type recovers and focuses it.
    await call('browser.type', { tabId, ref: mPage4.elements.find((e: any) => e.name === 'Verification pin').ref, text: 'hello-pin' });
    const mPage5 = await call('browser.read', { tabId });
    expect(mPage5.elements.find((e: any) => e.name === 'Verification pin')).toMatchObject({ value: 'hello-pin' });

    expect(await call('browser.close', { tabId })).toEqual({ closed: true });
    await expect(call('browser.read', { tabId })).rejects.toThrow(/not one this interface opened|closed/);

    // Return to /login so --rerun-each starts from the same signed-out state.
    fake.navigate('/login');
    await until(() => lastStatus()?.status === 'attention' && lastStatus()?.details?.pageKind === 'signin', 30_000, 'reset to login');
  },
  180_000,
);
