/**
 * Approval mirroring (`approvals.asked`, `approvals.ended`, `approvals.waiting`, `approvals.deny`), tiered device
 * policy (`requirePhone`), and smart UnifiedPush wake-up modes (`smart`, `always`, `chat-only`).
 */
import type { Server } from 'bun';
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { askText, type Display, displayHash, fillEmailCodePayload, sha256hex } from '@dither-accounts/approval';
import { AccountsClient, CallFailed, register } from '@dither-accounts/client';
import { approvals } from '@dither-accounts/interfaces';
import { createManager, type Manager } from '@dither-accounts/manager';
import type { ApproversState } from '../packages/manager/src/api-types.ts';
import { leaseRequiresPhone } from '../packages/manager/src/leases.ts';
import { FakeDevice } from '../packages/passkey/test/fake-device.ts';

let m: Manager;
let dir: string;
let push: Server<undefined>;
const pushes: string[] = [];
let app: AccountsClient;
const got: { account: string; ev: Record<string, any> }[] = [];
let phone: FakeDevice;
let desk: FakeDevice;

const until = async (f: () => boolean | Promise<boolean>, ms = 8000, what = 'condition') => {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await f()) return;
    await Bun.sleep(20);
  }
  throw new Error(`timed out waiting for ${what}`);
};

const api = async <T = any>(path: string, method = 'GET', body?: unknown): Promise<T> =>
  (await (await fetch(m.url + path, { method, headers: { 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) })).json()) as T;

const call = <K extends keyof (typeof approvals)['ops'] & string>(op: K, input: any) => app.call(approvals, 'approver', op, input);

const pairDevice = async (d: FakeDevice, o: { push?: string | null; kind?: 'phone' | 'desk' } = {}) => {
  const p = await api<{ link: string }>(`/api/approvers/pair?kind=${o.kind ?? 'phone'}`, 'POST');
  expect((await d.pair(m.url, FakeDevice.parseLink(p.link).code)).status).toBe(200);
  if (o.kind) d.kind = o.kind;
  await d.connect(m.url, { push: o.push ?? null });
  await until(() => m.approvers.keyedOnline(d.deviceId!), 8000, `${d.name} keyed`);
};

let seq = 0;
function makeAsk(o: { kind?: string; asker?: string; title?: string; body?: string; payload?: string; expiresIn?: number } = {}) {
  seq++;
  const id = `apv_${Buffer.from(crypto.getRandomValues(new Uint8Array(16))).toString('base64url')}`;
  const now = Date.now();
  const display: Display = {
    kind: o.kind ?? 'press',
    asker: o.asker ?? 'accounts',
    title: o.title ?? `Confirm action ${seq}`,
    body: o.body ?? 'Press Create on example.com',
    payload: o.payload ?? '',
    urgency: 'high',
    actions: [
      { id: 'approve', label: 'Press button', needs: 'signed' },
      { id: 'deny', label: 'Deny', needs: 'any' },
    ],
  };
  const ask = askText({
    id,
    kind: display.kind,
    asker: display.asker,
    created: now,
    expires: now + (o.expiresIn ?? 60_000),
    payloadSha256: sha256hex(display.payload),
    displaySha256: displayHash(display.title, display.body),
  });
  return { id, ask, display, expiresAt: now + (o.expiresIn ?? 60_000) };
}

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), 'dacc-approvals-mirror-'));
  push = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    fetch: async (req) => {
      pushes.push(await req.text());
      return new Response(null, { status: 201 });
    },
  });
  m = await createManager({
    openPage: true,
    dataDir: dir,
    port: 0,
    kinds: new Map(),
    approverPushHttp: true,
    approvalWakeDelayMs: 250,
  });
  const reg = await register(m.url, { name: 'chat-hub', requests: [{ interface: 'approvals', level: 'write', accounts: ['approver'] }] });
  const st = await api('/api/state');
  for (const x of st.apps) for (const r of x.requests) if (r.state === 'pending') await api(`/api/requests/${r.id}/approve`, 'POST', {});
  app = new AccountsClient({
    url: m.url,
    app: reg.app,
    token: reg.token,
    onEvents: (account, evs) => got.push(...evs.map((ev) => ({ account, ev: ev as Record<string, any> }))),
  });
  await until(() => app.connected, 10_000, 'hub app connected');
  phone = await FakeDevice.make('Phone A');
  desk = await FakeDevice.make('Laptop A');
  await pairDevice(phone, { push: `http://127.0.0.1:${push.port}/up/phone`, kind: 'phone' });
  await pairDevice(desk, { kind: 'desk' });
}, 20_000);

afterAll(async () => {
  phone?.close();
  desk?.close();
  app?.close();
  await m?.stop();
  push?.stop(true);
  rmSync(dir, { recursive: true, force: true });
});

describe('approvals mirroring, phone-only tier, and smart wake', () => {
  test('leaseRequiresPhone flags financial/card ops and maxCents, allows read-only & browser ops', () => {
    expect(leaseRequiresPhone(['privacy.cards.list'])).toBe(false);
    expect(leaseRequiresPhone(['browser.open', 'browser.read', 'browser.click'])).toBe(false);
    expect(leaseRequiresPhone(['privacy.cards.create'])).toBe(true);
    expect(leaseRequiresPhone(['privacy.cards.reveal'])).toBe(true);
    expect(leaseRequiresPhone(['browser.fillCard'])).toBe(true);
    expect(leaseRequiresPhone(['browser.press'])).toBe(true);
    expect(leaseRequiresPhone(['exchange.take'])).toBe(true);
    expect(leaseRequiresPhone(['browser.open'], 500)).toBe(true);
  });

  test('internal askAndWait mirrors approvals.asked, lists in approvals.waiting, and resolves on approvals.deny', async () => {
    phone.decideApproval = desk.decideApproval = () => 'ignore';
    const r = makeAsk({ title: 'Press Create on example.com' });
    const waitP = m.approvals.askAndWait(r.ask, r.display);

    await until(() => got.some((g) => g.ev.t === 'approvals.asked' && g.ev.id === r.id), 4000, 'approvals.asked event');
    const waiting = await call('approvals.waiting', {});
    expect(waiting.items.some((x) => x.id === r.id && x.display.title === r.display.title)).toBe(true);

    // Denying via approvals.deny resolves askAndWait as denied with message and emits approvals.ended.
    expect(await call('approvals.deny', { id: r.id, message: 'not right now' })).toEqual({ denied: true });
    const out = await waitP;
    expect(out).toEqual({ kind: 'ended', outcome: 'denied', message: 'not right now' });
    expect(await call('approvals.deny', { id: r.id, message: 'a later attempt' })).toEqual({ denied: false });
    expect(await call('approvals.deny', { id: r.id, message: 'not right now' })).toEqual({ denied: true });
    expect(await call('approvals.answers', { ids: [r.id] })).toEqual({
      answers: [], ended: [{ id: r.id, outcome: 'denied', message: 'not right now' }],
    });
    await until(() => got.some((g) => g.ev.t === 'approvals.ended' && g.ev.id === r.id && g.ev.outcome === 'denied'), 4000, 'approvals.ended event');
    expect((await call('approvals.waiting', {})).items.some((x) => x.id === r.id)).toBe(false);
  }, 15_000);

  test('an accounts-only laptop receives manager requests but never a hub ask with a matching asker name', async () => {
    const limited = await FakeDevice.make('Limited laptop');
    const { link } = await api('/api/approvers/pair?kind=desk&scope=accounts', 'POST');
    expect((await limited.pair(m.url, FakeDevice.parseLink(link).code)).status).toBe(200);
    limited.kind = 'desk';
    try {
      await limited.connect(m.url);
      await until(() => m.approvers.keyedOnline(limited.deviceId!), 4000, 'limited signer online');
      const r = makeAsk({ asker: 'accounts' });
      await call('approvals.ask', r);
      const check = await api('/api/approvers/check-desk', 'POST');
      await until(() => limited.approvals.has(check.id), 4000, 'later deskcheck delivered');
      expect(limited.approvals.has(r.id)).toBe(false);
      expect(phone.approvals.has(check.id)).toBe(false);
      await call('approvals.cancel', { id: r.id });
      await call('approvals.cancel', { id: check.id });
    } finally {
      limited.close();
      m.approvers.remove(limited.deviceId!);
    }
  });

  test('requirePhone blocks desk delivery, rejects intent with 409, and accepts phone approval', async () => {
    phone.decideApproval = desk.decideApproval = () => 'ignore';
    const r = makeAsk({ kind: 'fillcard', title: 'Fill card on shop.example' });
    const waitP = m.approvals.askAndWait(r.ask, r.display, { requirePhone: true });

    await until(() => phone.approvals.has(r.id), 4000, 'phone holds requirePhone request');
    // Desk device must never receive it.
    expect(desk.approvals.has(r.id)).toBe(false);
    // Subscriber receives requirePhone: true in approvals.asked and approvals.waiting.
    await until(() => got.some((g) => g.ev.t === 'approvals.asked' && g.ev.id === r.id && g.ev.requirePhone === true), 4000, 'asked requirePhone');
    const waiting = await call('approvals.waiting', {});
    expect(waiting.items.find((x) => x.id === r.id)?.requirePhone).toBe(true);

    // Intent from page must be rejected with 409.
    const err = (await call('approvals.intent', { id: r.id, action: 'approve', message: null }).catch((e) => e)) as CallFailed;
    expect(err).toBeInstanceOf(CallFailed);
    expect(err.code).toBe('invalid');
    expect(err.message).toContain('phone');

    // Phone approval succeeds.
    await phone.answerApproval(r.id, 'approve');
    const out = await waitP;
    expect(out.kind).toBe('answer');
    if (out.kind === 'answer') {
      expect(out.answer.ok).toBe(true);
      if (out.answer.ok) expect(out.answer.deviceKind).toBe('phone');
    }
  }, 15_000);

  test('a laptop cannot change its role or key, and direct card requests are phone-only without a flag', async () => {
    const n = desk.received.filter((x) => x.t === 'pong').length;
    desk.send(await desk.keysFrame({ kind: 'phone' }));
    desk.send(await desk.keysFrame({ approval: phone.approvalSpki }));
    desk.send({ t: 'ping' });
    await until(() => desk.received.filter((x) => x.t === 'pong').length > n, 4000, 'both keys frames processed');
    expect(m.approvers.device(desk.deviceId)).toMatchObject({ kind: 'desk', approvalKey: desk.approvalSpki });
    const r = makeAsk({ kind: 'card' });
    await call('approvals.ask', { ask: r.ask, display: r.display });
    expect((await call('approvals.waiting', {})).items.find((x) => x.id === r.id)?.requirePhone).toBe(true);
    await expect(call('approvals.intent', { id: r.id, action: 'approve' })).rejects.toThrow(/phone/);
    await call('approvals.cancel', { id: r.id });
    expect((await call('approvals.answers', { ids: [r.id] })).ended).toEqual([{ id: r.id, outcome: 'cancelled' }]);

    expect(leaseRequiresPhone(['browser.fillEmailCode'])).toBe(true);
    const fcPayload = fillEmailCodePayload({
      app: 'app_demo',
      browserAccount: 'acc_site1',
      url: 'https://accounts.acme.example/verify',
      mailAccount: 'acc_mail1',
      messageId: 'INBOX.1.2',
      sender: 'noreply@acme.example',
    });
    const fc = makeAsk({ kind: 'policy', payload: fcPayload });
    await call('approvals.ask', { ask: fc.ask, display: fc.display });
    expect((await call('approvals.waiting', {})).items.find((x) => x.id === fc.id)?.requirePhone).toBe(true);
    await expect(call('approvals.intent', { id: fc.id, action: 'approve' })).rejects.toThrow(/phone/);
    await call('approvals.cancel', { id: fc.id });
  });

  test('smart wake delays phone push while desk signer & hub subscriber are online, and chat-only suppresses phone push', async () => {
    // Take phone offline so we can observe UnifiedPush wake calls.
    phone.close();
    await until(() => !m.approvers.online(phone.deviceId!), 4000, 'phone offline');
    desk.decideApproval = () => 'ignore';

    // Default wakeMode is smart.
    expect((await api<ApproversState>('/api/approvers')).wakeMode).toBe('smart');

    // 1. Answered on desk within wakeDelayMs -> ZERO phone push sent.
    pushes.length = 0;
    const r1 = makeAsk({ title: 'Answered on laptop quickly' });
    const p1 = m.approvals.askAndWait(r1.ask, r1.display);
    await until(() => desk.approvals.has(r1.id), 4000, 'desk holds r1');
    expect(pushes.length).toBe(0);
    await desk.answerApproval(r1.id, 'approve');
    const o1 = await p1;
    expect(o1.kind).toBe('answer');
    await Bun.sleep(350);
    expect(pushes.length).toBe(0);

    // 2. Unanswered past wakeDelayMs -> fallback wake sent to phone.
    pushes.length = 0;
    const r2 = makeAsk({ title: 'Unanswered falls back to phone' });
    const p2 = m.approvals.askAndWait(r2.ask, r2.display);
    await until(() => desk.approvals.has(r2.id), 4000, 'desk holds r2');
    expect(pushes.length).toBe(0);
    await until(() => pushes.length === 1, 2000, 'delayed phone wake');
    await call('approvals.cancel', { id: r2.id });
    await p2;

    // 3. requirePhone wakes a fresh offline phone immediately even in smart mode (separate phone avoids WAKE_GAP_MS 5s dedup).
    const phone2 = await FakeDevice.make('Phone B');
    await pairDevice(phone2, { push: `http://127.0.0.1:${push.port}/up/phone2`, kind: 'phone' });
    phone2.close();
    await until(() => !m.approvers.online(phone2.deviceId!), 4000, 'phone2 offline');
    pushes.length = 0;
    const r3 = makeAsk({ kind: 'fillcard', title: 'Phone-only wakes immediately' });
    const p3 = m.approvals.askAndWait(r3.ask, r3.display, { requirePhone: true });
    await until(() => pushes.length === 1, 2000, 'immediate phone wake for requirePhone');
    await call('approvals.cancel', { id: r3.id });
    await p3;

    // 4. chat-only suppresses direct phone wake even for requirePhone; persists via PATCH /api/approvers/settings.
    const phone3 = await FakeDevice.make('Phone C');
    await pairDevice(phone3, { push: `http://127.0.0.1:${push.port}/up/phone3`, kind: 'phone' });
    phone3.close();
    await until(() => !m.approvers.online(phone3.deviceId!), 4000, 'phone3 offline');
    const updated = await api<ApproversState>('/api/approvers/settings', 'PATCH', { wakeMode: 'chat-only' });
    expect(updated.wakeMode).toBe('chat-only');
    pushes.length = 0;
    const r4 = makeAsk({ kind: 'fillcard', title: 'Chat-only suppresses push' });
    const p4 = m.approvals.askAndWait(r4.ask, r4.display, { requirePhone: true });
    await Bun.sleep(350);
    expect(pushes.length).toBe(0);
    await call('approvals.cancel', { id: r4.id });
    await p4;
    phone2.close();
    phone3.close();

    // Reset back to smart.
    expect((await api<ApproversState>('/api/approvers/settings', 'PATCH', { wakeMode: 'smart' })).wakeMode).toBe('smart');
  }, 20_000);
});
