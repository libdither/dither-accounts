/**
 * Ephemeral phone-signed capability leases (`dither-lease-v1`, packages/manager/src/leases.ts) against a real manager
 * and a fake paired phone (packages/passkey/test/fake-device.ts):
 * - An app with NO permanent grant on an account requests a scoped lease from the phone and blocks until approved.
 * - While active, only the leased ops (and URL prefix / spend cap constraints) succeed; non-leased ops are still denied.
 * - Exhausting `maxUses` automatically ends the lease.
 * - Owner revocation (`DELETE /api/leases/:id`) ends access immediately.
 * - Denied requests, replays of signed lease statements, cross-app theft, forged signatures, and builtin account leases
 *   are all refused.
 */
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { answerText, askText, displayHash, leasePayload, messageHash, sha256hex, signText } from '@dither-accounts/approval';
import { AccountsClient, activateLease, CallFailed, register, requestLease, revokeLease, self } from '@dither-accounts/client';
import { browser, privacyCards } from '@dither-accounts/interfaces';
import { createManager, type Manager } from '@dither-accounts/manager';
import { kindOf } from '../packages/manager/src/kinds.ts';
import { FakeDevice } from '../packages/passkey/test/fake-device.ts';

let m: Manager;
let dir: string;
let phone: FakeDevice;
let appA: { app: string; token: string };
let appB: { app: string; token: string };
let clientA: AccountsClient;
let browserCalls: { op: string; input: Record<string, unknown> }[] = [];
let cardCalls: { op: string; input: Record<string, unknown> }[] = [];
const BROWSER_ACC = 'acc_lease_cf';
const PRIVACY_ACC = 'acc_lease_priv';

const until = async (f: () => boolean | Promise<boolean>, ms = 8000, what = 'condition') => {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await f()) return;
    await Bun.sleep(20);
  }
  throw new Error(`timed out waiting for ${what}`);
};

const api = async <T = any>(path: string, method = 'GET', body?: unknown): Promise<{ status: number; data: T }> => {
  const r = await fetch(m.url + path, {
    method,
    headers: { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: r.status, data: (await r.json().catch(() => ({}))) as T };
};

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), 'dacc-leases-'));
  const kinds = new Map([
    ['fakebrowser', kindOf({ kind: 'fakebrowser', name: 'FakeBrowser', interfaces: ['browser'], entry: '' }, '')],
    ['fakeprivacy', kindOf({ kind: 'fakeprivacy', name: 'FakePrivacy', interfaces: ['privacy.cards'], entry: '' }, '')],
  ]);
  m = await createManager({ openPage: true, dataDir: dir, port: 0, kinds, startAccounts: false });

  // Register two accounts handled in-process so we can test Router + Leases enforcement deterministically.
  const now = Date.now();
  m.store.run(
    'INSERT INTO account (id, kind, label, config, token, dir, enabled, created_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, 1, NULL, ?, ?)',
    BROWSER_ACC,
    'fakebrowser',
    'Cloudflare Demo',
    '{}',
    'tok1',
    join(dir, BROWSER_ACC),
    now,
    now,
  );
  m.store.run(
    'INSERT INTO account (id, kind, label, config, token, dir, enabled, created_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, 1, NULL, ?, ?)',
    PRIVACY_ACC,
    'fakeprivacy',
    'Privacy Demo',
    '{}',
    'tok2',
    join(dir, PRIVACY_ACC),
    now,
    now,
  );
  m.router.inProcess.set(BROWSER_ACC, async (op, input) => {
    browserCalls.push({ op, input });
    if (op === 'browser.tabs') return { tabs: [] };
    if (op === 'browser.open' || op === 'browser.go') return { tabId: 1, url: String(input.url), title: 'Demo', challenge: null };
    if (op === 'browser.press') return { tabId: 1, url: 'https://dash.cloudflare.com/', title: 'Pressed', challenge: null };
    return { ok: true };
  });
  m.router.inProcess.set(PRIVACY_ACC, async (op, input) => {
    cardCalls.push({ op, input });
    return { ok: true, op };
  });

  // Register two apps with ZERO permanent grants!
  appA = await register(m.url, { name: 'agent-a', requests: [] });
  appB = await register(m.url, { name: 'agent-b', requests: [] });
  clientA = new AccountsClient({ url: m.url, app: appA.app, token: appA.token });
  await until(() => clientA.connected, 10_000, 'clientA connected');

  // Pair and connect fake phone with approval key.
  phone = await FakeDevice.make('Test Phone');
  const pair = await api<{ link: string }>('/api/approvers/pair', 'POST');
  expect((await phone.pair(m.url, FakeDevice.parseLink(pair.data.link).code)).status).toBe(200);
  await phone.connect(m.url);
  await until(() => m.approvers.keyedOnline(phone.deviceId!), 8000, 'phone keyed online');
}, 30_000);

afterAll(async () => {
  clientA?.close();
  phone?.close();
  await m?.stop();
  rmSync(dir, { recursive: true, force: true });
});

test('phone-approved lease grants strictly scoped temporary access, enforces URL prefix & maxUses, and refuses non-leased ops', async () => {
  browserCalls = [];
  // Initially denied (no permanent grant, no lease)
  await expect(clientA.call(browser, BROWSER_ACC, 'browser.open', { url: 'https://dash.cloudflare.com/billing' })).rejects.toThrow(/may not write/);

  // Phone approves the incoming lease request automatically
  phone.decideApproval = () => ({ action: 'approve' });
  const reqRes = await requestLease(m.url, appA.app, appA.token, {
    account: BROWSER_ACC,
    interface: 'browser',
    ops: ['browser.open', 'browser.tabs'],
    waitSec: 3600,
    ttlSec: 3600,
    maxUses: 2,
    urlPrefix: 'https://dash.cloudflare.com/billing/',
    reason: 'Check billing settings',
  });
  expect(reqRes.ok).toBe(true);
  if (!reqRes.ok) throw new Error(reqRes.error);
  expect(reqRes.lease).toMatchObject({
    appId: appA.app,
    accountId: BROWSER_ACC,
    interface: 'browser',
    ops: ['browser.open', 'browser.tabs'],
    maxUses: 2,
    uses: 0,
    urlPrefix: 'https://dash.cloudflare.com/billing/',
    deviceName: 'Test Phone',
  });

  // Account now shows up in clientA's accounts list and in /api/state
  await until(() => clientA.accounts.some((a) => a.id === BROWSER_ACC && a.grants.browser === 'write'), 5000, 'leased account visible');
  const st = await api('/api/state');
  expect(st.data.leases.some((l: any) => l.id === reqRes.lease.id)).toBe(true);

  // Non-leased op (browser.press, browser.click) is STILL denied
  await expect(clientA.call(browser, BROWSER_ACC, 'browser.press', { ref: 'e1' })).rejects.toThrow(/may not manage/);

  // URL outside urlPrefix (including evil lookalike domain!) is denied and does NOT consume a use
  await expect(clientA.call(browser, BROWSER_ACC, 'browser.open', { url: 'https://dash.cloudflare.com/dns' })).rejects.toThrow(/may not write/);
  await expect(clientA.call(browser, BROWSER_ACC, 'browser.open', { url: 'https://dash.cloudflare.com.evil.example/billing/' })).rejects.toThrow(/may not write/);

  // Two matching calls succeed (exhausting maxUses = 2)
  const r1 = await clientA.call(browser, BROWSER_ACC, 'browser.open', { url: 'https://dash.cloudflare.com/billing/payment' });
  expect(r1.url).toBe('https://dash.cloudflare.com/billing/payment');
  const r2 = await clientA.call(browser, BROWSER_ACC, 'browser.tabs', {});
  expect(r2.tabs).toEqual([]);
  expect(browserCalls.length).toBe(2);

  // Third call is denied because maxUses is exhausted!
  await expect(clientA.call(browser, BROWSER_ACC, 'browser.tabs', {})).rejects.toThrow(/may not read/);
  await until(() => !clientA.accounts.some((a) => a.id === BROWSER_ACC), 5000, 'exhausted lease disappears');
});

test('phone denial refuses lease; owner revoke ends active lease immediately; app self-revoke works', async () => {
  phone.decideApproval = () => ({ action: 'deny', message: 'not now' });
  const denied = await requestLease(m.url, appA.app, appA.token, {
    account: BROWSER_ACC,
    interface: 'browser',
    ops: ['browser.tabs'],
    ttlSec: 300,
  });
  expect(denied.ok).toBe(false);
  if (!denied.ok) {
    expect(denied.outcome).toBe('denied');
    expect(denied.error).toContain('not now');
  }

  // Approve a lease, then owner revokes it via DELETE /api/leases/:id
  phone.decideApproval = () => ({ action: 'approve' });
  const active = await requestLease(m.url, appA.app, appA.token, {
    account: BROWSER_ACC,
    interface: 'browser',
    ops: ['browser.tabs'],
    ttlSec: 600,
  });
  expect(active.ok).toBe(true);
  if (!active.ok) throw new Error(active.error);
  expect(await clientA.call(browser, BROWSER_ACC, 'browser.tabs', {})).toEqual({ tabs: [] });

  const rev = await api(`/api/leases/${active.lease.id}`, 'DELETE');
  expect(rev.status).toBe(200);
  await expect(clientA.call(browser, BROWSER_ACC, 'browser.tabs', {})).rejects.toThrow(/may not read/);

  // Approve another lease and let app drop it early itself
  const active2 = await requestLease(m.url, appA.app, appA.token, {
    account: BROWSER_ACC,
    interface: 'browser',
    ops: ['browser.tabs'],
    ttlSec: 600,
  });
  expect(active2.ok).toBe(true);
  if (!active2.ok) throw new Error(active2.error);
  const me = await self(m.url, appA.app, appA.token);
  expect(me.leases.some((l: any) => l.id === active2.lease.id)).toBe(true);
  expect(await revokeLease(m.url, appA.app, appA.token, active2.lease.id)).toBe(true);
  await expect(clientA.call(browser, BROWSER_ACC, 'browser.tabs', {})).rejects.toThrow(/may not read/);
});

test('maxCents cap enforces spendLimit on privacy.cards.create and rejects uncapped cards', async () => {
  cardCalls = [];
  phone.decideApproval = () => ({ action: 'approve' });
  const res = await requestLease(m.url, appA.app, appA.token, {
    account: PRIVACY_ACC,
    interface: 'privacy.cards',
    ops: ['privacy.cards.create'],
    ttlSec: 300,
    maxUses: 2,
    maxCents: 500,
  });
  expect(res.ok).toBe(true);
  if (!res.ok) throw new Error(res.error);

  const dummyApproval = { statement: 's', payload: 'p', signature: 'sig' };
  // Uncapped card rejected by lease maxCents
  await expect(
    clientA.call(privacyCards, PRIVACY_ACC, 'privacy.cards.create', { memo: 'Uncapped', type: 'MERCHANT_LOCKED', approval: dummyApproval }),
  ).rejects.toThrow(/may not write/);
  // Over-cap card ($10 > $5) rejected
  await expect(
    clientA.call(privacyCards, PRIVACY_ACC, 'privacy.cards.create', {
      memo: 'TooBig',
      type: 'MERCHANT_LOCKED',
      spendLimit: 1000,
      spendLimitDuration: 'MONTHLY',
      approval: dummyApproval,
    }),
  ).rejects.toThrow(/may not write/);
  // Within-cap card ($5 <= $5) succeeds
  await clientA.call(privacyCards, PRIVACY_ACC, 'privacy.cards.create', {
    memo: 'JustRight',
    type: 'MERCHANT_LOCKED',
    spendLimit: 500,
    spendLimitDuration: 'MONTHLY',
    approval: dummyApproval,
  });
  expect(cardCalls.length).toBe(1);
  expect(await revokeLease(m.url, appA.app, appA.token, res.lease.id)).toBe(true);
});

test('security: rejects replay, cross-app theft, forged signature, and built-in account leases', async () => {
  // Built-in approver account can NEVER be leased
  const builtin = await requestLease(m.url, appA.app, appA.token, {
    account: 'approver',
    interface: 'approvals',
    ops: ['approvals.devices'],
    ttlSec: 60,
  });
  expect(builtin.ok).toBe(false);
  if (!builtin.ok) expect(builtin.error).toContain('cannot be leased');

  // Craft a real phone-signed lease for appA
  const payload = leasePayload({ app: appA.app, account: BROWSER_ACC, interface: 'browser', ops: ['browser.tabs'], ttlSec: 120 });
  const now = Date.now();
  const id = `apv_${Buffer.from(crypto.getRandomValues(new Uint8Array(16))).toString('base64url')}`;
  const title = 'Direct lease';
  const body = 'Direct lease body';
  const ask = askText({ id, kind: 'lease', asker: 'accounts', created: now - 1000, expires: now + 60_000, payloadSha256: sha256hex(payload), displaySha256: displayHash(title, body) });
  const statement = ask + answerText({ action: 'approve', messageSha256: messageHash(null), device: phone.deviceId!, signed: now });
  const signature = await signText(phone.approval.privateKey, statement);

  // Cross-app theft: appB cannot activate appA's signed lease
  const stolen = await activateLease(m.url, appB.app, appB.token, { statement, payload, signature });
  expect(stolen.ok).toBe(false);
  if (!stolen.ok) expect(stolen.error).toContain('not');

  // Forged signature rejected
  const rogue = (await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify'])) as CryptoKeyPair;
  const forgedSig = await signText(rogue.privateKey, statement);
  const forged = await activateLease(m.url, appA.app, appA.token, { statement, payload, signature: forgedSig });
  expect(forged.ok).toBe(false);

  // Valid activation succeeds once, then replay is rejected!
  const first = await activateLease(m.url, appA.app, appA.token, { statement, payload, signature });
  expect(first.ok).toBe(true);
  const replay = await activateLease(m.url, appA.app, appA.token, { statement, payload, signature });
  expect(replay.ok).toBe(false);
  if (!replay.ok) expect(replay.error).toContain('already been used');
  if (first.ok) expect(await revokeLease(m.url, appA.app, appA.token, first.lease.id)).toBe(true);
});
