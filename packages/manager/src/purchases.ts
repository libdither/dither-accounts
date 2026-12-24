/**
 * One-shot checkout pilot. Only the fake merchant in test/purchases.test.ts wires this up.
 * No HTTP route, browser, credentials, live merchant or reusable approval. See docs/purchases.md.
 */
import { Database } from 'bun:sqlite';
import { answerText, askText, b64u, type Display, displayHash, messageHash, sha256hex, verifySignature } from '@dither-accounts/approval';
import type { Approvals } from './approvals.ts';

export interface Quote {
  quote: string;
  merchant: string;
  seller: string;
  item: string;
  variant: string;
  quantity: number;
  unitCents: number;
  taxCents: number;
  shippingCents: number;
  totalCents: number;
  currency: 'USD';
  destination: string; // masked reference
  funding: string; // masked reference
  billing: 'once';
  expires: number;
}

export interface Receipt {
  operation: string;
  digest: string;
  order: string;
  totalCents: number;
  currency: 'USD';
}

export interface Merchant {
  quote(operation: string): Promise<Quote>;
  /** Must enforce the exact quoted terms and deduplicate on operation, including concurrent submissions. */
  submit(operation: string, quote: Quote, digest: string): Promise<Receipt>;
  lookup(operation: string): Promise<Receipt | null>;
}

type State = 'waiting' | 'approved' | 'stopped' | 'submitting' | 'unknown' | 'confirmed';
interface Job {
  operation: string;
  approval: string;
  digest: string;
  cents: number;
  state: State;
  revision: number;
  detail: string;
}

const usd = (cents: number) => `USD ${(cents / 100).toFixed(2)}`;
const validRef = (x: unknown): x is string => typeof x === 'string' && /^[a-zA-Z0-9_-]{1,64}$/.test(x);
const amount = (n: number) => Number.isSafeInteger(n) && n >= 0 && n <= 100_000_000;

/** Copy just these fields in a stable order. The display and the submission use this same snapshot. */
function snapshot(q: Quote): Quote {
  const { quote, merchant, seller, item, variant, quantity, unitCents, taxCents, shippingCents, totalCents, currency, destination, funding, billing, expires } = q;
  if (!validRef(quote) || ![merchant, seller, item, variant, destination, funding].every((s) => typeof s === 'string' && /^[ -~]{1,80}$/.test(s) && s.trim() === s))
    throw new Error('incomplete checkout details');
  if (currency !== 'USD' || billing !== 'once' || !Number.isSafeInteger(expires) || !Number.isInteger(quantity) || quantity < 1 || quantity > 1000 ||
      ![unitCents, taxCents, shippingCents, totalCents].every(amount) || !totalCents || totalCents !== unitCents * quantity + taxCents + shippingCents)
    throw new Error('unsupported or inconsistent quote');
  return Object.freeze({ quote, merchant, seller, item, variant, quantity, unitCents, taxCents, shippingCents, totalCents, currency, destination, funding, billing, expires });
}

export class PurchasePilot {
  private readonly db: Database;

  /** One journal per fixed USD budget. Reopen only after the previous runner has stopped. */
  constructor(path: string, private approvals: Approvals, private merchant: Merchant,
    private allowed: (app: string, account: string) => boolean, private limitCents: number) {
    if (!amount(limitCents)) throw new Error('invalid budget');
    this.db = new Database(path, { create: true, strict: true });
    this.db.exec(`PRAGMA synchronous = FULL;
      CREATE TABLE IF NOT EXISTS job (
        operation TEXT PRIMARY KEY, approval TEXT UNIQUE NOT NULL, digest TEXT NOT NULL, cents INTEGER NOT NULL,
        state TEXT NOT NULL, revision INTEGER NOT NULL, detail TEXT NOT NULL
      )`);
  }

  close() { this.db.close(); }

  get(operation: string): Job | null {
    return this.db.query<Job, [string]>('SELECT * FROM job WHERE operation = ?').get(operation);
  }

  remaining() {
    const { used } = this.db.query<{ used: number }, []>(
      "SELECT coalesce(sum(cents),0) AS used FROM job WHERE state IN ('submitting','unknown','confirmed')",
    ).get()!;
    return this.limitCents - used;
  }

  private publish(j: Job) {
    this.approvals.progress({ id: j.approval, revision: j.revision, summary: j.detail, final: j.state === 'confirmed' || j.state === 'stopped' });
    return j;
  }

  private move(j: Job, state: State, detail: string) {
    this.db.query('UPDATE job SET state = ?, revision = revision + 1, detail = ? WHERE operation = ? AND revision = ?')
      .run(state, detail, j.operation, j.revision);
    return this.get(j.operation)!;
  }

  async run(operation: string, app: string, account: string, signal?: AbortSignal): Promise<Job> {
    if (![operation, app, account].every(validRef) || signal?.aborted || !this.allowed(app, account)) throw new Error('not permitted');
    const prior = this.get(operation);
    if (prior) return prior;
    const q = snapshot(await this.merchant.quote(operation));
    const created = Date.now();
    if (q.expires <= created || q.expires > created + 300_000 || signal?.aborted || !this.allowed(app, account)) throw new Error('quote expired, too long or cancelled');
    const id = `apv_${b64u(crypto.getRandomValues(new Uint8Array(16)))}`;
    const payload = `dither-purchase-v1\ncheckout ${JSON.stringify({ operation, app, account, ...q })}\n`;
    const digest = sha256hex(payload);
    const display: Display = {
      kind: 'purchase', asker: 'accounts', urgency: 'high', payload,
      title: `Test order · ${usd(q.totalCents)} once at ${q.merchant}`,
      body: [
        'Simulated checkout. No money will move.',
        `${q.quantity} × ${q.item} (${q.variant}) at ${usd(q.unitCents)} each`, `Sold by ${q.seller}`,
        `Tax ${usd(q.taxCents)} · Shipping ${usd(q.shippingCents)} · Total ${usd(q.totalCents)}`,
        `Deliver to ${q.destination} · Pay with ${q.funding}`, `App ${app} · Account ${account}`,
        `Order ${operation} · Quote ${q.quote} until ${new Date(q.expires).toISOString()}`,
      ].join('\n'),
      actions: [{ id: 'approve', label: 'Approve one test order', needs: 'signed' }, { id: 'deny', label: 'Deny', needs: 'any' }],
    };
    const ask = askText({ id, kind: display.kind, asker: display.asker, created, expires: q.expires, payloadSha256: digest, displaySha256: displayHash(display.title, display.body) });
    const inserted = this.db.query("INSERT INTO job VALUES (?, ?, ?, ?, 'waiting', 1, 'Quote ready. Waiting for approval.') ON CONFLICT(operation) DO NOTHING")
      .run(operation, id, digest, q.totalCents);
    let job = this.get(operation)!;
    if (!inserted.changes) return job;
    const stop = (why: string) => this.publish(this.move(job, 'stopped', why));
    try {
      const waiting = this.approvals.askAndWait(ask, display, { signal });
      this.publish(job);
      const result = await waiting;
      if (result.kind !== 'answer' || !result.answer.ok || result.answer.action !== 'approve') return stop('No approval. Nothing submitted.');
      const a = result.answer;
      const key = () => this.approvals.devices().find((d) => d.id === a.device && (d.kind === 'phone' || d.kind === 'desk'))?.approvalKey;
      const pk = key();
      const statement = ask + answerText({ action: 'approve', signed: a.signed, device: a.device, messageSha256: messageHash(a.message) });
      if (!pk || a.statement !== statement || !a.signature || !(await verifySignature(pk, statement, a.signature))) return stop('Approval did not verify.');
      job = this.publish(this.move(job, 'approved', 'Approved. Checking the price and terms again.'));
      if (job.state !== 'approved') return job;
      const fresh = snapshot(await this.merchant.quote(operation));
      if (JSON.stringify(q) !== JSON.stringify(fresh)) return stop('Quote changed. Ask again with the new terms.');
      // No await between the last checks, reserving budget, consuming approval and dispatch.
      const reserved = this.db.transaction(() => {
        if (signal?.aborted || !this.allowed(app, account) || pk !== key() || Date.now() >= q.expires)
          return this.move(job, 'stopped', 'Permission or quote expired. Nothing submitted.');
        if (this.remaining() < q.totalCents) return this.move(job, 'stopped', 'Budget exceeded. Nothing submitted.');
        return this.move(job, 'submitting', 'Submitting one test order.');
      }).immediate();
      job = this.publish(reserved);
    } catch {
      return stop('Could not verify the quote or approval. Nothing submitted.');
    }
    if (job.state !== 'submitting') return job;
    try {
      return this.checkReceipt(job, await this.merchant.submit(operation, q, digest));
    } catch {
      return this.checkReceipt(job, null);
    }
  }

  private checkReceipt(j: Job, r: Receipt | null) {
    if (!r || !validRef(r.order) || r.operation !== j.operation || r.digest !== j.digest || r.totalCents !== j.cents || r.currency !== 'USD') {
      if (j.state === 'unknown') return this.publish(j);
      return this.publish(this.move(j, 'unknown', 'Checking whether the order went through. Budget held. Do not reorder.'));
    }
    return this.publish(this.move(j, 'confirmed', `Test order …${r.order.slice(-4)} confirmed for ${usd(j.cents)}. ${usd(this.remaining())} left.`));
  }

  /** After a restart or ambiguous submission, look up the existing operation. Never replay a submission. */
  async recover() {
    for (const j of this.db.query<Job, []>('SELECT * FROM job').all()) {
      if (j.state === 'waiting' || j.state === 'approved') this.publish(this.move(j, 'stopped', 'Interrupted before submission. Ask again.'));
      else if (j.state === 'submitting' || j.state === 'unknown') this.checkReceipt(j, await this.merchant.lookup(j.operation).catch(() => null));
      else this.publish(j);
    }
  }
}
