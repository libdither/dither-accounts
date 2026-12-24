/** One full trip through the helper, CLI, manager, paired test desk and the real site extension on a private display. */
import { expect, spyOn, test } from 'bun:test';
import { createHash, X509Certificate } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { b64u, fingerprint } from '@dither-accounts/approval';
import { register } from '@dither-accounts/client';
import { createManager } from '@dither-accounts/manager';
import { seal } from '../../../scripts/bitwarden-login.ts';
import { browserBins } from '../../../test/needs.ts';
import { FakeDevice } from '../../passkey/test/fake-device.ts';

const bins = browserBins('Bitwarden login');
const root = resolve(import.meta.dir, '../../..');

async function until(what: string, f: () => boolean) {
  const end = Date.now() + 30_000;
  while (Date.now() < end) {
    if (f()) return;
    await Bun.sleep(30);
  }
  throw new Error('Waiting for ' + what);
}

for (const mode of ['owner', 'app', 'listener']) test.skipIf(!bins)(`${mode} fills once without submitting or giving apps access to the filled tab`, async () => {
  const byApp = mode !== 'owner';
  const serve = mode === 'listener';
  const dir = mkdtempSync(join(tmpdir(), 'site-login-'));
  const key = join(dir, 'key.pem');
  const cert = join(dir, 'cert.pem');
  const tls = Bun.spawnSync(['openssl', 'req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', key, '-out', cert, '-subj', '/CN=login.example.test']);
  expect(tls.success).toBe(true);
  const pin = createHash('sha256').update(new X509Certificate(readFileSync(cert)).publicKey.export({ format: 'der', type: 'spki' })).digest('base64');
  const browser = join(dir, 'chromium');
  writeFileSync(browser, `#!/bin/sh
exec "${bins!.chromium}" --host-resolver-rules="MAP login.example.test 127.0.0.1" --ignore-certificate-errors-spki-list="${pin}" "$@"
`, { mode: 0o700 });
  const username = 'alice@example.com';
  const password = 'made up ' + crypto.randomUUID();
  const uuid = crypto.randomUUID();
  const session = crypto.randomUUID();
  let ready = false, submitted = false, filled = false;
  const release = Promise.withResolvers<void>();
  const site = Bun.serve({
    port: 0, hostname: '127.0.0.1', tls: { key: Bun.file(key), cert: Bun.file(cert) },
    async fetch(req) {
      const path = new URL(req.url).pathname;
      if (path === '/ready') ready = true;
      if (path === '/ok') filled = true;
      if (req.method === 'POST') submitted = true;
      if (path === '/close') await release.promise;
      if (path === '/unsafe') return new Response('<form method="post" action="https://other.example.test"><input name="username"><input type="password"></form>', { headers: { 'content-type': 'text/html' } });
      if (!['/', '/replace', '/app'].includes(path)) return new Response(null, { status: 204 });
      return new Response(`<form method="post"><input name="username"><input type="password"><button>Sign in</button></form>
        <script>
        window.onload = () => fetch('/ready');
        const [user, pass] = document.querySelectorAll('input');
        if (location.pathname === '/replace') {
          user.oninput = () => pass.replaceWith(pass.cloneNode());
          fetch('/close').then(() => window.close());
        }
        pass.oninput = () => {
          if (user.value === ${JSON.stringify(username)} && pass.value === ${JSON.stringify(password)} && !window.pendingLogin) fetch('/ok');
        };
        </script>`, { headers: { 'content-type': 'text/html' } });
    },
  });
  const origin = `https://login.example.test:${site.port}`;
  const desk = await FakeDevice.make('Laptop');
  desk.kind = 'desk';
  const m = await createManager({ dataDir: dir, port: 0, openPage: true });
  try {
    const pairing = m.approvers.newPairing('desk', true);
    expect((await desk.pair(m.url, pairing.code)).ok).toBe(true);
    await desk.connect();
    await until('desk', () => m.approvers.keyedOnline(desk.deviceId!));
    const kind = m.kinds.get('site')!;
    m.kinds.set('site', { ...kind, env: { ...kind.env, CHROMIUM_BIN: browser } });
    const response = await fetch(m.url + '/api/accounts', { method: 'POST', body: JSON.stringify({ kind: 'site', config: { url: origin } }) });
    const { id } = await response.json() as { id: string };
    expect(id).toBeTruthy();
    const page = () => (m.router.lastEvent(id, 'status')?.details as any)?.page;
    await until('login form', () => ready && page() === origin + '/');

    // Exercise the isolated document's own checks independently of the manager. The app controls
    // neither login operation. Even a valid envelope must not reach a replaced password field.
    const prepare = { t: 'login.prepare', id: 'apv_' + b64u(crypto.getRandomValues(new Uint8Array(16))), origin, expires: Date.now() + 60_000 };
    const open = async (path: string) => await m.router.callAsPage(id, 'browser.open', { url: origin + path }) as { tabId: number };
    // A newly opened tab can leave focus in the address bar. Click in its form as the owner would.
    const focus = async (tab: { tabId: number }) => {
      const read = await m.router.callAsPage(id, 'browser.read', { tabId: tab.tabId }) as { elements: { name: string; ref: string }[] };
      const user = read.elements.find((el) => el.name === 'username')!;
      await m.router.callAsPage(id, 'browser.click', { tabId: tab.tabId, ref: user.ref });
    };
    const unsafe = await open('/unsafe');
    await focus(unsafe);
    await until('cross-origin action', () => page() === origin + '/unsafe');
    expect(await m.sup.command(id, prepare, 5000)).toBe(false);
    await m.router.callAsPage(id, 'browser.close', { tabId: unsafe.tabId });
    await focus(await open('/replace'));
    await until('replacement test', () => page() === origin + '/replace');
    const target = await m.sup.command(id, prepare, 5000) as { publicKey: string };
    const envelope = await seal(prepare.id, target.publicKey, { username, password });
    expect(await m.sup.command(id, { t: 'login.fill', ...envelope }, 5000)).toBe(false);
    release.resolve();
    await until('original tab', () => page() === origin + '/');
    expect(filled).toBe(false);

    const { app, token } = await register(m.url, { name: 'Browser', requests: [] });
    const credFile = join(dir, 'app.json');
    let tabId: number | undefined;
    if (byApp) {
      m.store.addGrant({ app_id: app, interface: 'browser', accounts: [id], level: 'write' });
      writeFileSync(credFile, JSON.stringify({ url: m.url, app, token }));
      const tab = await m.router.call(app, id, 'browser.open', { url: origin + '/app' }) as { tabId: number };
      tabId = tab.tabId;
      await focus(tab);
      expect(await m.sup.command(id, { ...prepare, origin: 'https://other.example.test', tabId }, 5000)).toBe(false);
      expect(await m.sup.command(id, { ...prepare, tabId: tabId + 1 }, 5000)).toBe(false);
    }
    const listener = spyOn(m.router.broker!.logins, 'listen');
    const trace = join(dir, 'operations');
    const item = { type: 1, id: uuid, login: { username, password, uris: [{ uri: origin }] } };
    writeFileSync(join(dir, 'bw'), `#!${process.execPath}
      if (process.env.BW_SESSION !== ${JSON.stringify(session)} || process.argv.includes(process.env.BW_SESSION)) process.exit(2);
      require('node:fs').appendFileSync(${JSON.stringify(trace)}, process.argv[2] + ' ');
      console.error(process.env.BW_SESSION);
      if (process.argv[2] === 'get' && process.argv[3] === 'item' && process.argv[4] === '${uuid}') console.log(JSON.stringify(${JSON.stringify(item)}));
      else if (process.argv[2] !== 'lock') process.exit(3);
    `, { mode: 0o700 });
    const unlock = join(dir, 'unlock');
    writeFileSync(unlock, `#!${process.execPath}
      if (process.env.BW_SESSION || process.argv.length !== 2) process.exit(2);
      require('node:fs').appendFileSync(${JSON.stringify(trace)}, 'unlock ');
      console.log(${JSON.stringify(session)});
    `, { mode: 0o700 });
    const helper = Bun.spawn([process.execPath, join(root, 'scripts/bitwarden-login.ts'), id, origin, uuid, fingerprint(desk.approvalSpki),
      ...(serve ? ['--serve', app, unlock] : byApp ? ['--for-app', app] : []),
      '--', process.execPath, join(root, 'packages/manager/src/cli.ts'), 'bitwarden', '--url', m.url, '--data', dir], {
      stdin: serve ? 'ignore' : Buffer.from(session), stdout: 'pipe', stderr: 'pipe', env: { ...process.env, PATH: dir + ':' + process.env.PATH, BW_SESSION: undefined },
    });
    if (byApp) {
      await until('laptop listener', () => listener.mock.calls.some(([r]) => r.app === app && r.account === id) || helper.exitCode != null);
      expect(helper.exitCode).toBeNull();
      expect(await Bun.file(trace).exists()).toBe(false);
      expect(desk.requests.some((r) => r.display?.kind === 'bitwarden')).toBe(false);
    }
    const caller = byApp ? Bun.spawn([process.execPath, join(root, 'scripts/browse.ts'), 'fill-login', '--account', id,
      '--tab', String(tabId), '--url', m.url, '--json'], {
      stdout: 'pipe', stderr: 'pipe', env: { ...process.env, DITHER_BROWSER_CLI_FILE: credFile },
    }) : null;
    await until('specific approval or helper failure', () => desk.requests.some((r) => r.display?.kind === 'bitwarden') || helper.exitCode != null);
    const request = desk.requests.find((r) => r.display?.kind === 'bitwarden');
    expect(request?.display.body).toContain(origin);
    if (caller) {
      expect(request?.display.body).toContain(app);
      expect(request?.display.body).toContain(`tab ${tabId}`);
      expect(caller.exitCode).toBeNull();
      await expect(m.router.call(app, id, 'browser.read', { tabId })).rejects.toThrow('private login');
    }
    expect(await Bun.file(trace).exists()).toBe(false);
    await desk.answerApproval(request!.id, 'fill');
    if (caller) {
      expect(await caller.exited).toBe(0);
      expect(await new Response(caller.stdout).json()).toEqual({ filled: true });
      expect(await new Response(caller.stderr).text()).toBe('');
    }
    if (serve) {
      // The listener waits again with a new challenge. The still-private tab cannot trigger a second unlock.
      await until('fresh listener', () => listener.mock.calls.some(([r]) => r.app === app && r.id !== request!.id) || helper.exitCode != null);
      expect(helper.exitCode).toBeNull();
      await expect(m.router.call(app, id, 'browser.fillLogin', { tabId })).rejects.toThrow('not confirmed');
    }
    const [out, err, code] = await Promise.all([new Response(helper.stdout).text(), new Response(helper.stderr).text(), helper.exited]);
    const log = readFileSync(join(m.store.account(id)!.dir, 'adapter.log'), 'utf8');
    for (const value of [session, username, password, uuid]) expect(out + err + log + JSON.stringify(request)).not.toContain(value);
    expect(readFileSync(trace, 'utf8')).toBe(serve ? 'unlock get lock ' : 'get lock ');
    expect(code).toBe(serve ? 1 : 0);
    await until('both fields received in the page', () => filled);
    expect(submitted).toBe(false);
    for (const op of ['browser.read', 'browser.shot', 'browser.open']) {
      await expect(m.router.callAsPage(id, op, op === 'browser.open' ? { url: origin } : {})).rejects.toThrow('private login');
    }
  } finally {
    release.resolve();
    desk.ws?.close();
    await m.stop();
    site.stop(true);
    rmSync(dir, { recursive: true, force: true });
  }
}, 90_000);
