import { expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { b64u, fingerprint, sha256hex } from '@dither-accounts/approval';
import { register } from '@dither-accounts/client';
import { createManager } from '@dither-accounts/manager';
import { type Login, loginAsk } from '../packages/approval/src/bitwarden.ts';
import { CLI_HEADER } from '../packages/manager/src/auth.ts';
import { FakeDevice } from '../packages/passkey/test/fake-device.ts';
import { approved, credentials, seal } from '../scripts/bitwarden-login.ts';

const origin = 'https://login.example.com';
const uuid = crypto.randomUUID();
const login = { username: 'alice@example.com', password: 'invented password' };

test('only the pinned login with an eligible HTTPS URI can leave the helper, without notes or codes', () => {
  const item = { type: 1, id: uuid, notes: 'private', login: { ...login, totp: 'private', uris: [{ uri: origin + '/path' }] } };
  expect(credentials(item, uuid, origin)).toEqual(login);
  for (const change of [{ id: crypto.randomUUID() }, { type: 2 }, { reprompt: 1 }, { viewPassword: false }, { deletedDate: 'yesterday' }]) {
    expect(() => credentials({ ...item, ...change }, uuid, origin)).toThrow();
  }
  for (const uri of ['https://example.com', 'https://login.example.com.evil.test', 'http://login.example.com', origin + ':444', 'https://user@login.example.com']) {
    expect(() => credentials({ ...item, login: { ...login, uris: [{ uri }] } }, uuid, origin)).toThrow();
  }
  for (const match of [2, 3, 4, 5]) expect(() => credentials({ ...item, login: { ...login, uris: [{ uri: origin, match }] } }, uuid, origin)).toThrow();
});

test('the locked listener renews on idle but stops on an invalid proof without invoking the session program', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'login-listener-'));
  try {
    const trace = join(dir, 'calls');
    const unlock = join(dir, 'unlock');
    const transport = join(dir, 'transport.ts');
    writeFileSync(unlock, `#!${process.execPath}
      require('node:fs').appendFileSync(${JSON.stringify(trace)}, 'unexpected unlock');
    `, { mode: 0o700 });
    writeFileSync(transport, `
      import { existsSync, appendFileSync } from 'node:fs';
      const file = ${JSON.stringify(trace)};
      const idle = !existsSync(file);
      const { op, id } = JSON.parse(await Bun.stdin.text());
      appendFileSync(file, op + ' ' + id + '\\n');
      console.log(JSON.stringify(idle ? { idle } : { signature: 'invalid' }));
    `);
    const desk = await FakeDevice.make('Laptop');
    const helper = Bun.spawn([process.execPath, join(import.meta.dir, '../scripts/bitwarden-login.ts'),
      'acc_demo', origin, uuid, fingerprint(desk.approvalSpki), '--serve', 'app_abcdefghijklmnop', unlock,
      '--', process.execPath, transport], {
      stdin: 'ignore', stdout: 'ignore', stderr: 'ignore', env: { ...process.env, BW_SESSION: undefined, PATH: dir },
    });
    expect(await helper.exited).toBe(1);
    const calls = readFileSync(trace, 'utf8').trim().split('\n').map((s) => s.split(' '));
    expect(calls.map(([op]) => op)).toEqual(['listen', 'listen', 'cancel']);
    expect(calls[0][1]).not.toBe(calls[1][1]);
    expect(calls[2][1]).toBe(calls[1][1]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('one selected desk, signed document and app binding, revocation and consumption', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'bitwarden-'));
  const m = await createManager({ dataDir: dir, port: 0, openPage: true, startAccounts: false });
  const desk = await FakeDevice.make('Laptop');
  const phone = await FakeDevice.make();
  try {
    const account = 'acc_demo';
    m.store.run("INSERT INTO account (id, kind, label, token, dir, enabled, created_at, updated_at) VALUES (?, 'site', 'Site', 'fake', ?, 1, 0, 0)", account, dir);
    const key = await crypto.subtle.generateKey({ name: 'RSA-OAEP', modulusLength: 2048, hash: 'SHA-256', publicExponent: new Uint8Array([1, 0, 1]) }, false, ['encrypt', 'decrypt']);
    const publicKey = Buffer.from(await crypto.subtle.exportKey('spki', key.publicKey)).toString('base64');
    const sent: unknown[] = [];
    m.router.inProcess.set(account, async (op, input) => {
      if (op === 'login.prepare') return { tabId: 3, publicKey };
      sent.push(input);
      return op === 'login.fill';
    });
    desk.kind = 'desk';
    for (const device of [desk, phone]) {
      const pair = m.approvers.newPairing(device.kind, device === desk);
      expect((await device.pair(m.url, pair.code)).ok).toBe(true);
      await device.connect();
      const end = Date.now() + 4000;
      while (!m.approvers.keyedOnline(device.deviceId!) && Date.now() < end) await Bun.sleep(10);
      expect(m.approvers.keyedOnline(device.deviceId!)).toBe(true);
    }
    const fresh = (): Login => ({ id: 'apv_' + b64u(crypto.getRandomValues(new Uint8Array(16))), account, origin, item: sha256hex(uuid), signer: fingerprint(desk.approvalSpki) });
    const post = (op: string, input: object, headers: Record<string, string> = { [CLI_HEADER]: m.http.auth.cliToken }) =>
      fetch(m.url + '/api/bitwarden', { method: 'POST', headers, body: JSON.stringify({ op, ...input }) });
    const r = fresh();
    const fake = loginAsk(r, { tabId: 3, publicKey, created: Date.now() });
    await expect(m.approvals.handle('approvals.ask', fake)).rejects.toThrow('manager-only');
    await expect(m.router.callAsPage(account, 'login.fill')).rejects.toThrow();
    expect((await post('prepare', r, {})).status).toBe(403);
    expect((await post('prepare', r, { [CLI_HEADER]: m.http.auth.cliToken, origin: m.url })).status).toBe(403);
    expect((await post('prepare', { ...r, signer: fingerprint(phone.approvalSpki) })).status).toBe(409);
    desk.decideApproval = () => ({ action: 'deny' });
    expect((await post('prepare', fresh())).status).toBe(409);
    desk.decideApproval = () => ({ action: 'fill' });
    const proof = await (await post('prepare', r)).json() as any;
    expect(await approved(r, proof)).toBe(true);
    expect(await approved(r, proof, proof.destination.created + 60_000)).toBe(false);
    expect(await approved(r, { ...proof, signature: 'fake' })).toBe(false);
    expect(await approved(r, { ...proof, destination: { ...proof.destination, tabId: 5 } })).toBe(false);
    expect(await approved(r, { ...proof, destination: { ...proof.destination, publicKey: 'A'.repeat(392) } })).toBe(false);
    for (const change of [{ id: fresh().id }, { account: 'acc_other' }, { origin: origin + ':444' }, { item: sha256hex('other') }, { signer: fingerprint(phone.approvalSpki) }]) {
      expect(await approved({ ...r, ...change }, proof)).toBe(false);
    }
    const envelope = await seal(r.id, publicKey, login);
    expect((await post('finish', envelope)).status).toBe(200);
    expect((await post('finish', envelope)).status).toBe(409);
    expect((await post('prepare', r)).status).toBe(409);
    const bad = fresh();
    expect((await post('prepare', bad)).ok).toBe(true);
    expect((await post('finish', { id: bad.id })).status).toBe(409);
    expect((await post('finish', { ...envelope, id: bad.id })).status).toBe(409);

    // A laptop can wait for one particular app. Neither the app nor the CLI can skip the other half.
    const app = (await register(m.url, { name: 'Browser', requests: [] })).app;
    const other = (await register(m.url, { name: 'Other', requests: [] })).app;
    const scoped = () => ({ ...fresh(), app });
    const logins = m.router.broker!.logins;
    const listen = (r = scoped(), signal = new AbortController().signal) => logins.listen(r, signal);
    const request = (caller = app, input: object = { tabId: 3 }) => m.router.call(caller, account, 'browser.fillLogin', { ...input });
    expect(await listen()).toBeNull(); // no standing grant
    for (const app_id of [app, other]) m.store.addGrant({ app_id, interface: 'browser', accounts: [account], level: 'write' });
    expect((await post('listen', scoped(), {})).status).toBe(403);
    expect((await post('prepare', scoped())).status).toBe(409);
    await expect(request()).rejects.toThrow('not confirmed');
    const abort = new AbortController();
    const stopped = listen(scoped(), abort.signal);
    abort.abort();
    expect(await stopped).toBeNull();
    await expect(request()).rejects.toThrow('not confirmed');
    const selected = scoped();
    const waiting = listen(selected);
    expect(await listen()).toBeNull();
    await expect(request(other)).rejects.toThrow('not confirmed');
    await expect(request(app, { tabId: 3, origin })).rejects.toThrow();
    await expect(request(app, { tabId: 0 })).rejects.toThrow();
    const result = request().catch((e) => e);
    await expect(request()).rejects.toThrow('not confirmed');
    const signed = (await waiting)!;
    if ('idle' in signed) throw new Error('Unexpected listener expiry');
    expect(await approved(selected, signed)).toBe(true);
    expect(await approved({ ...selected, app: other }, signed)).toBe(false);
    expect(await approved({ ...selected, app: undefined }, signed)).toBe(false);
    m.store.run('UPDATE grant_ SET dry_run = 1 WHERE app_id = ?', app);
    expect((await post('finish', { ...envelope, id: selected.id })).status).toBe(409);
    expect(await result).toMatchObject({ message: expect.stringContaining('not confirmed') });
    expect(await request()).toEqual({ dryRun: true });
    m.store.run('UPDATE grant_ SET dry_run = 0 WHERE app_id = ?', app);
    const mismatch = listen();
    await expect(request(app, { tabId: 4 })).rejects.toThrow('not confirmed');
    expect(await mismatch).toBeNull();
    desk.decideApproval = () => ({ action: 'deny' });
    const denied = listen();
    await expect(request()).rejects.toThrow('not confirmed');
    expect(await denied).toBeNull();
    desk.decideApproval = () => ({ action: 'fill' });
    const cancelled = scoped();
    const cancelProof = listen(cancelled);
    const lost = request().catch((e) => e);
    expect(await cancelProof).toBeTruthy();
    expect((await post('cancel', { id: cancelled.id })).ok).toBe(true);
    expect(await lost).toMatchObject({ message: expect.stringContaining('not confirmed') });
    expect((await post('finish', { ...envelope, id: cancelled.id })).status).toBe(409);
    m.store.addGrant({ app_id: other, interface: 'accounts', kinds: ['site'], level: 'manage' });
    expect(await listen({ ...scoped(), app: other })).toBeNull(); // separate live-view access

    const revoked = fresh();
    expect((await post('prepare', revoked)).ok).toBe(true);
    m.approvers.remove(desk.deviceId!);
    expect((await post('finish', { ...envelope, id: revoked.id })).status).toBe(409);
    expect(sent).toEqual([envelope]);
    expect(phone.requests).toHaveLength(0);
    const visible = JSON.stringify({ sent, requests: desk.requests, audit: m.approvers.approvals(20) });
    for (const secret of [uuid, login.username, login.password]) expect(visible).not.toContain(secret);
  } finally {
    desk.ws?.close();
    phone.ws?.close();
    await m.stop();
    rmSync(dir, { recursive: true, force: true });
  }
}, 20_000);
