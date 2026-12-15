/**
 * Manager-brokered high-assurance browser ops (`browser.fillCard`, `browser.confirmPress`, `browser.waitClear`)
 * end-to-end against a real manager, a fake paired phone (`FakeDevice`), and the real Privacy `CardsController`:
 * - `browser.fillCard`: phone approves `dither-fillcard-v1` -> Privacy's `CardsController` independently verifies the
 *   phone's P-256 signature and anti-replay -> manager types `{ pan, exp, cvv }` into target browser -> caller receives
 *   ONLY metadata (`lastFour`, `memo`, `filled`), NEVER PAN/CVV/expiry; URL change aborts (TOCTOU).
 * - `browser.confirmPress`: captures redacted PNG, sends `dither-press-v1` with `shot-sha256` and verified PNG preview
 *   to phone, re-checks URL and button label before clicking; label change aborts (TOCTOU).
 * - `browser.waitClear`: notifies phone with live-view link while challenge is present, auto-cancels and returns
 *   `{ cleared: true }` when challenge clears, and returns `{ cleared: false }` if phone cancels.
 */
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { sha256hex } from '@dither-accounts/approval';
import { AccountsClient, register } from '@dither-accounts/client';
import { browser } from '@dither-accounts/interfaces';
import { createManager, type Manager } from '@dither-accounts/manager';
import { CardsController, recordUsedApproval } from '../extractors/privacy/src/cards.ts';
import { kindOf } from '../packages/manager/src/kinds.ts';
import { FakeDevice } from '../packages/passkey/test/fake-device.ts';

const BROWSER_ACC = 'acc_broker_cf';
const PRIVACY_ACC = 'acc_broker_priv';
const SECRET_PAN = '4111111111114242';
const SECRET_CVV = '789';
const FAKE_PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d]);

let m: Manager;
let dir: string;
let phone: FakeDevice;
let client: AccountsClient;
let clientNoPrivacy: AccountsClient;

let currentUrl = 'https://dash.cloudflare.com/billing/payment';
let currentButtonName = 'Activate Realtime TURN';
let currentChallenge: string | null = null;
let typedCards: Record<string, unknown>[] = [];
let shotBytes = FAKE_PNG;
let pressedButtons: Record<string, unknown>[] = [];
let usedPrivacyApprovals: Record<string, number> = {};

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
  dir = mkdtempSync(join(tmpdir(), 'dacc-broker-'));
  const kinds = new Map([
    ['fakebrowser', kindOf({ kind: 'fakebrowser', name: 'Cloudflare', interfaces: ['browser'], entry: '' }, '')],
    ['fakeprivacy', kindOf({ kind: 'fakeprivacy', name: 'Privacy.com', interfaces: ['privacy.cards'], entry: '' }, '')],
  ]);
  m = await createManager({
    openPage: true,
    dataDir: dir,
    port: 0,
    publicUrl: 'https://accounts.example.test',
    kinds,
    startAccounts: false,
    brokerPollMs: 40,
  });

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

  // Real Privacy CardsController running in-process so its independent P-256 signature verification is tested!
  const v2Card = {
    cardUuid: 'card_cf_1',
    memo: 'Cloudflare TURN',
    lastFour: '4242',
    type: 'MERCHANT_LOCKED',
    state: 'OPEN',
    spendLimit: 5,
    spendLimitDuration: 'MONTHLY',
    PAN: SECRET_PAN,
    CVV: SECRET_CVV,
    expMonth: '09',
    expYear: '2030',
  };
  const cardsCtrl = new CardsController({
    accountId: PRIVACY_ACC,
    apiKey: () => '',
    browserReq: async (method, path) => {
      if (method === 'GET' && path.startsWith('/api/v2/cards?')) return [200, JSON.stringify({ total: 1, data: [v2Card] })];
      if (method === 'GET' && path === '/api/v2/cards/card_cf_1') return [200, JSON.stringify({ data: v2Card })];
      return [404, '{}'];
    },
    approverKeys: async () => m.approvers.approvalKeys(),
    usedApprovals: () => usedPrivacyApprovals,
    markUsed: (id, exp) => {
      usedPrivacyApprovals = recordUsedApproval(usedPrivacyApprovals, id, exp);
    },
    emitChanged: () => {},
    log: () => {},
  });
  m.router.inProcess.set(PRIVACY_ACC, async (op, input) => {
    const res = cardsCtrl.handle({ ...input, t: op } as any);
    if (!res) throw new Error(`unsupported privacy op ${op}`);
    return res;
  });

  // Stand-in browser account simulating BrowserOps internal commands + TOCTOU checks.
  m.router.inProcess.set(BROWSER_ACC, async (op, input) => {
    if (op === 'browser._challenge') {
      return { tabId: 7, url: currentUrl, title: 'Payment — Cloudflare', challenge: currentChallenge };
    }
    if (op === 'browser._inspectRef') {
      return { tabId: 7, url: currentUrl, title: 'Payment — Cloudflare', name: currentButtonName, tag: 'button', guarded: true, x: 200, y: 300 };
    }
    if (op === 'browser.shot') {
      return { tabId: 7, mime: 'image/png', base64: shotBytes.toString('base64'), redactedCount: 2 };
    }
    if (op === 'browser._pressVerified') {
      if (input.expectedUrl !== currentUrl) throw new Error('page URL changed since screenshot approval; press aborted');
      if (input.expectedName !== currentButtonName) throw new Error('button label changed; press aborted');
      pressedButtons.push(input);
      return { tabId: 7, url: `${currentUrl}/done`, title: 'Activated', challenge: null };
    }
    if (op === 'browser._typeCard') {
      if (input.expectedUrl !== currentUrl) throw new Error('page URL changed since card-fill approval; fill aborted');
      typedCards.push(input);
      return { tabId: 7, url: currentUrl, title: 'Payment — Cloudflare', filled: ['pan', 'exp', 'cvv'], challenge: null };
    }
    throw new Error(`unexpected browser op ${op}`);
  });

  const reg1 = await register(m.url, { name: 'agent-full', requests: [] });
  m.store.addGrant({ app_id: reg1.app, interface: 'browser', accounts: [BROWSER_ACC], level: 'write' });
  m.store.addGrant({ app_id: reg1.app, interface: 'privacy.cards', accounts: [PRIVACY_ACC], level: 'read' });

  const reg2 = await register(m.url, { name: 'agent-browser-only', requests: [] });
  m.store.addGrant({ app_id: reg2.app, interface: 'browser', accounts: [BROWSER_ACC], level: 'write' });

  client = new AccountsClient({ url: m.url, app: reg1.app, token: reg1.token });
  clientNoPrivacy = new AccountsClient({ url: m.url, app: reg2.app, token: reg2.token });
  await until(() => client.connected && clientNoPrivacy.connected, 10_000, 'clients connected');

  phone = await FakeDevice.make('Pixel Broker');
  const pair = await api<{ link: string }>('/api/approvers/pair', 'POST');
  expect((await phone.pair(m.url, FakeDevice.parseLink(pair.data.link).code)).status).toBe(200);
  await phone.connect(m.url);
  await until(() => m.approvers.keyedOnline(phone.deviceId!), 8000, 'phone keyed online');
}, 30_000);

afterAll(async () => {
  client?.close();
  clientNoPrivacy?.close();
  phone?.close();
  await m?.stop();
  rmSync(dir, { recursive: true, force: true });
});

test('browser.fillCard: phone-approved secret-blind fill never leaks PAN/CVV to caller; denies unauthorized or phone-denied or TOCTOU URL change', async () => {
  currentUrl = 'https://dash.cloudflare.com/billing/payment';
  typedCards = [];

  // 1. App without privacy.cards read grant is refused before bothering the phone
  await expect(
    clientNoPrivacy.call(browser, BROWSER_ACC, 'browser.fillCard', { cardAccount: PRIVACY_ACC, cardId: 'card_cf_1', focusFrame: true }),
  ).rejects.toThrow(/may not read privacy.cards/);

  // 2. Phone denies -> nothing typed, nothing revealed
  phone.decideApproval = () => ({ action: 'deny', message: 'wrong card' });
  await expect(
    client.call(browser, BROWSER_ACC, 'browser.fillCard', { cardAccount: PRIVACY_ACC, cardId: 'card_cf_1', focusFrame: true }),
  ).rejects.toThrow(/wrong card/);
  expect(typedCards.length).toBe(0);

  // 3. Phone approves -> Privacy CardsController verifies dither-fillcard-v1 signature, target gets real PAN/exp/CVV,
  //    caller gets ONLY safe metadata (zero PAN/CVV/expiry in result!).
  let sawDisplay: any = null;
  phone.decideApproval = (r) => {
    sawDisplay = r.display;
    return { action: 'approve' };
  };
  const res = await client.call(browser, BROWSER_ACC, 'browser.fillCard', {
    cardAccount: PRIVACY_ACC,
    cardId: 'card_cf_1',
    focusFrame: true,
    expFormat: 'MM/YY',
    reason: 'Enable Realtime TURN',
  });
  expect(sawDisplay.kind).toBe('fillcard');
  expect(sawDisplay.body).toContain('••••4242');
  expect(sawDisplay.body).toContain('$5.00 monthly');
  expect(res).toEqual({
    tabId: 7,
    url: currentUrl,
    title: 'Payment — Cloudflare',
    cardId: 'card_cf_1',
    lastFour: '4242',
    memo: 'Cloudflare TURN',
    filled: ['pan', 'exp', 'cvv'],
    approvedBy: 'Pixel Broker',
    challenge: null,
  });
  const wire = JSON.stringify(res);
  expect(wire).not.toContain(SECRET_PAN);
  expect(wire).not.toContain(SECRET_CVV);
  expect(wire).not.toContain('09/30');
  // Target browser extractor received the real secret directly from the manager
  expect(typedCards[0]).toMatchObject({ pan: SECRET_PAN, exp: '09/30', cvv: SECRET_CVV, focusFrame: true });

  // 4. TOCTOU defense: if page URL mutates while waiting for phone approval, fill is aborted
  phone.decideApproval = () => {
    currentUrl = 'https://phishing.example/steal';
    return { action: 'approve' };
  };
  await expect(
    client.call(browser, BROWSER_ACC, 'browser.fillCard', { cardAccount: PRIVACY_ACC, cardId: 'card_cf_1' }),
  ).rejects.toThrow(/URL changed/);
  expect(typedCards.length).toBe(1);
});

test('browser.confirmPress: binds redacted screenshot shot-sha256, attaches verified PNG preview, and aborts on button TOCTOU', async () => {
  currentUrl = 'https://dash.cloudflare.com/billing/payment';
  currentButtonName = 'Activate Realtime TURN';
  pressedButtons = [];

  let sawDisplay: any = null;
  let windowMs = 0;
  phone.decideApproval = (r) => {
    windowMs = r.expiresAt - Number(/^created (\d+)$/m.exec(r.ask)?.[1]);
    sawDisplay = r.display;
    return { action: 'approve' };
  };

  const res = await client.call(browser, BROWSER_ACC, 'browser.confirmPress', { ref: 'e42', reason: 'Confirm free-tier TURN' });
  expect(windowMs).toBe(3_600_000);
  expect(sawDisplay.kind).toBe('press');
  expect(sawDisplay.image).toEqual({ mime: 'image/png', base64: FAKE_PNG.toString('base64') });
  const expectedHash = sha256hex(FAKE_PNG);
  expect(sawDisplay.payload).toContain(`shot-sha256 ${expectedHash}`);
  expect(res).toMatchObject({
    url: `${currentUrl}/done`,
    button: 'Activate Realtime TURN',
    shotSha256: expectedHash,
    approvedBy: 'Pixel Broker',
  });
  expect(pressedButtons.length).toBe(1);

  await expect(client.call(browser, BROWSER_ACC, 'browser.confirmPress', { ref: 'e42', waitSec: 3601 })).rejects.toThrow(/between 5 and 3600/);
  phone.decideApproval = (r) => {
    windowMs = r.expiresAt - Number(/^created (\d+)$/m.exec(r.ask)?.[1]);
    return { action: 'deny' };
  };
  await expect(client.call(browser, BROWSER_ACC, 'browser.confirmPress', { ref: 'e42', waitSec: 30 })).rejects.toThrow(/denied/);
  expect(windowMs).toBe(30_000);
  expect(pressedButtons.length).toBe(1);

  // Same URL and button, but a different visual quote.
  phone.decideApproval = () => {
    shotBytes = Buffer.concat([FAKE_PNG, Buffer.from('new total')]);
    return { action: 'approve' };
  };
  await expect(client.call(browser, BROWSER_ACC, 'browser.confirmPress', { ref: 'e42' })).rejects.toThrow(/page changed/);
  shotBytes = Buffer.alloc(530_000);
  await expect(client.call(browser, BROWSER_ACC, 'browser.confirmPress', { ref: 'e42' })).rejects.toThrow(/full preview/);
  shotBytes = FAKE_PNG;
  expect(pressedButtons.length).toBe(1);

  // TOCTOU: button label mutates before phone taps Approve -> press aborted!
  phone.decideApproval = () => {
    currentButtonName = 'Charge $9999 Now';
    return { action: 'approve' };
  };
  await expect(client.call(browser, BROWSER_ACC, 'browser.confirmPress', { ref: 'e42' })).rejects.toThrow(/button label changed/);
  expect(pressedButtons.length).toBe(1);
});

test('browser.waitClear: sends live-view alert to phone while challenge is present and resumes when cleared or cancelled', async () => {
  currentUrl = 'https://dash.cloudflare.com/billing/payment';
  currentChallenge = null;

  // Immediate return when no challenge is shown
  const immediate = await client.call(browser, BROWSER_ACC, 'browser.waitClear', { timeoutSec: 10 });
  expect(immediate).toEqual({ tabId: 7, cleared: true, url: currentUrl, title: 'Payment — Cloudflare', challenge: null });

  // Challenge present -> phone receives alert with live-view link -> challenge clears -> waitClear returns cleared: true
  currentChallenge = 'a captcha';
  let alertDisplay: any = null;
  phone.decideApproval = (r) => {
    alertDisplay = r.display;
    // Simulate owner opening live view and solving the captcha shortly after seeing the alert
    setTimeout(() => {
      currentChallenge = null;
    }, 80);
    return 'ignore'; // hold on to alert; manager should cancel it once challenge clears
  };
  const cleared = await client.call(browser, BROWSER_ACC, 'browser.waitClear', { timeoutSec: 10, reason: 'Billing Turnstile' });
  expect(cleared.cleared).toBe(true);
  expect(alertDisplay.kind).toBe('alert');
  expect(alertDisplay.body).toContain(`https://accounts.example.test/#accounts/${BROWSER_ACC}`);

  // Challenge present + phone taps Cancel (deny) -> returns cleared: false promptly
  currentChallenge = 'a captcha';
  phone.decideApproval = () => ({ action: 'deny' });
  const cancelled = await client.call(browser, BROWSER_ACC, 'browser.waitClear', { timeoutSec: 10 });
  expect(cancelled.cleared).toBe(false);
  expect(cancelled.challenge).toBe('a captcha');
});
