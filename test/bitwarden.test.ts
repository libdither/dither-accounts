import { expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { b64u, fingerprint, sha256hex } from '@dither-accounts/approval';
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

test('CLI only, one selected accounts-only desk, signed document binding, revocation and consumption', async () => {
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
