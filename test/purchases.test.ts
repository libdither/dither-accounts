import { afterAll, beforeAll, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createManager, type Manager } from '@dither-accounts/manager';
import { type Merchant, PurchasePilot, type Quote, type Receipt } from '../packages/manager/src/purchases.ts';
import { FakeDevice } from '../packages/passkey/test/fake-device.ts';

const dir = mkdtempSync(join(tmpdir(), 'purchase-pilot-'));
let m: Manager;
let phone: FakeDevice;
let other: FakeDevice;

class FakeShop implements Merchant {
  readonly basket: Quote = {
    quote: 'quote-1', merchant: 'Example shop', seller: 'Example seller', item: 'Notebook', variant: 'Blue',
    quantity: 2, unitCents: 400, taxCents: 50, shippingCents: 150, totalCents: 1000, currency: 'USD',
    destination: 'Home ending 12', funding: 'Card ending 34', billing: 'once', expires: Date.now() + 120_000,
  };
  orders = new Map<string, Receipt>();
  submits = 0;
  loseReply = false;
  badReceipt = false;
  async quote() { return { ...this.basket }; }
  async submit(operation: string, quote: Quote, digest: string) {
    this.submits++;
    if (JSON.stringify(quote) !== JSON.stringify(this.basket) || Date.now() >= quote.expires) throw new Error('quote changed');
    const receipt = this.orders.get(operation) ?? { operation, digest, order: 'order-1234', totalCents: quote.totalCents, currency: quote.currency };
    this.orders.set(operation, receipt);
    if (this.loseReply) throw new Error('connection lost');
    return this.badReceipt ? { ...receipt, totalCents: 1 } : receipt;
  }
  async lookup(operation: string) { return this.orders.get(operation) ?? null; }
}

async function pair(name: string) {
  const d = await FakeDevice.make(name);
  const { code } = m.approvers.newPairing();
  expect((await d.pair(m.url, code)).status).toBe(200);
  await d.connect(m.url);
  const deadline = Date.now() + 5000;
  while (!m.approvers.keyedOnline(d.deviceId!)) {
    if (Date.now() >= deadline) throw new Error('test phone did not announce its key');
    await Bun.sleep(10);
  }
  return d;
}

beforeAll(async () => {
  m = await createManager({ dataDir: dir, hostname: '127.0.0.1', port: 0, kinds: new Map(), startAccounts: false });
  phone = await pair('Test phone');
  other = await pair('Other phone');
});

afterAll(async () => {
  phone?.close();
  other?.close();
  await m?.stop();
  rmSync(dir, { recursive: true, force: true });
});

function setup(label: string) {
  const shop = new FakeShop();
  const permission = { valid: true };
  const open = () => new PurchasePilot(join(dir, label + '.sqlite'), m.approvals, shop, () => permission.valid, 1500);
  const pilot = open();
  phone.decideApproval = () => ({ action: 'approve' });
  other.decideApproval = () => 'ignore';
  const run = (id = label, signal?: AbortSignal) => pilot.run(id, 'shop-app', 'shopping', signal);
  return { shop, permission, open, pilot, run };
}

test('two valid phone signatures and duplicate calls consume one decision and submit once', async () => {
  const { shop, pilot, run } = setup('race');
  try {
    other.decideApproval = () => ({ action: 'approve' });
    const [a, b] = await Promise.all([run(), run()]);
    expect(a.approval).toBe(b.approval);
    expect((await run()).state).toBe('confirmed');
    expect(shop.submits).toBe(1);
    expect(pilot.remaining()).toBe(500);
    const result = await m.approvals.handle('approvals.answers', { ids: [a.approval] }) as any;
    expect(result.answers).toHaveLength(1);
    expect(result.progress).toMatchObject([{ final: true, summary: 'Test order …1234 confirmed for USD 10.00. USD 5.00 left.' }]);
  } finally { pilot.close(); }
});

test('two approved jobs share one budget, including an order whose response was lost', async () => {
  const { shop, pilot, run, open } = setup('lost');
  shop.loseReply = true;
  const jobs = await Promise.all([run('one'), run('two')]);
  expect(jobs.map((j) => j.state).sort()).toEqual(['stopped', 'unknown']);
  expect(pilot.remaining()).toBe(500);
  pilot.close();
  const reopened = open();
  try {
    const id = jobs.find((j) => j.state === 'unknown')!.operation;
    await reopened.recover();
    expect(reopened.get(id)?.state).toBe('confirmed');
    await reopened.run(id, 'shop-app', 'shopping');
    expect(shop.submits).toBe(1);
    expect(reopened.remaining()).toBe(500);
  } finally { reopened.close(); }
});

test('same checkout, changed total or seller invalidates the signed order', async () => {
  for (const field of ['price', 'seller']) {
    const { shop, pilot, run } = setup(field);
    try {
      phone.decideApproval = () => {
        if (field === 'price') { shop.basket.taxCents++; shop.basket.totalCents++; }
        else shop.basket.seller = 'Different seller';
        return { action: 'approve' };
      };
      expect((await run()).detail).toContain('Quote changed');
      expect(shop.submits).toBe(0);
      expect(pilot.remaining()).toBe(1500);
    } finally { pilot.close(); }
  }
});

test('revocation, denial and cancellation while waiting prevent submission', async () => {
  for (const stop of ['revoke', 'deny', 'abort']) {
    const { shop, permission, pilot, run } = setup(stop);
    const ac = new AbortController();
    try {
      phone.decideApproval = () => {
        if (stop === 'revoke') permission.valid = false;
        if (stop === 'abort') { ac.abort(); return 'ignore'; }
        return { action: stop === 'deny' ? 'deny' : 'approve' };
      };
      expect((await run(stop, ac.signal)).state).toBe('stopped');
      expect(shop.submits).toBe(0);
      expect(pilot.remaining()).toBe(1500);
    } finally { pilot.close(); }
  }
});

test('bad receipt and inconclusive lookup leave the reservation in place', async () => {
  const { shop, pilot, run } = setup('wrong');
  try {
    shop.badReceipt = true;
    expect((await run()).state).toBe('unknown');
    shop.orders.clear();
    await pilot.recover();
    expect((await run()).state).toBe('unknown');
    expect(pilot.remaining()).toBe(500);
    expect(shop.submits).toBe(1);
  } finally { pilot.close(); }
});

test('an incomplete quote, inconsistent total, recurring billing or expiry cannot even ask', async () => {
  const { shop, pilot, run } = setup('invalid');
  try {
    for (const patch of [{ funding: '' }, { totalCents: 1 }, { billing: 'recurring' }, { expires: Date.now() - 1 }]) {
      const before = { ...shop.basket };
      Object.assign(shop.basket, patch);
      await expect(run()).rejects.toThrow();
      Object.assign(shop.basket, before);
    }
    expect(pilot.get('invalid')).toBeNull();
    expect(shop.submits).toBe(0);
  } finally { pilot.close(); }
});
