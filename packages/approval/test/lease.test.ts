import { describe, expect, test } from 'bun:test';
import {
  answerText,
  type ApprovalDevice,
  askText,
  displayHash,
  formatLeaseTtl,
  leasePayload,
  type LeasePayload,
  messageHash,
  parsePayload,
  readLease,
  sha256hex,
  signText,
  verifyLeaseApproval,
} from '../src/statement.ts';

async function makeDevice(id = 'dev_phone1', name = 'Pixel'): Promise<{ pair: CryptoKeyPair; device: ApprovalDevice }> {
  const pair = (await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify'])) as CryptoKeyPair;
  const spki = Buffer.from(await crypto.subtle.exportKey('spki', pair.publicKey)).toString('base64');
  return { pair, device: { id, kind: 'phone', name, approvalKey: spki } };
}

async function signLease(
  lease: LeasePayload,
  pair: CryptoKeyPair,
  deviceId: string,
  opts: { id?: string; kind?: string; action?: string; now?: number; expires?: number; signed?: number } = {},
) {
  const now = opts.now ?? 1_763_600_000_000;
  const id = opts.id ?? 'apv_ABCDEFGHIJKLMNOPQRSTUV';
  const payload = leasePayload(lease);
  const title = 'Lease request';
  const body = `Temporary lease for ${lease.app}`;
  const ask = askText({
    id,
    kind: opts.kind ?? 'lease',
    asker: 'accounts',
    created: now - 1000,
    expires: opts.expires ?? now + 180_000,
    payloadSha256: sha256hex(payload),
    displaySha256: displayHash(title, body),
  });
  const statement = ask + answerText({ action: opts.action ?? 'approve', messageSha256: messageHash(null), device: deviceId, signed: opts.signed ?? now });
  const signature = await signText(pair.privateKey, statement);
  return { statement, payload, signature, now };
}

describe('dither-lease-v1', () => {
  test('leasePayload produces canonical sorted ops and readLease round-trips it', () => {
    const raw: LeasePayload = {
      app: 'app_browser1',
      account: 'acc_cf1234',
      interface: 'browser',
      ops: ['browser.shot', 'browser.open', 'browser.read', 'browser.open'],
      ttlSec: 900,
      maxUses: 12,
      urlPrefix: 'https://dash.cloudflare.com/',
      maxCents: 500,
    };
    const text = leasePayload(raw);
    expect(text).toBe(
      'dither-lease-v1\napp app_browser1\naccount acc_cf1234\ninterface browser\nops browser.open,browser.read,browser.shot\nttl-sec 900\nmax-uses 12\nurl-prefix https://dash.cloudflare.com/\nmax-cents 500\n',
    );
    const p = parsePayload(text);
    expect(typeof p).not.toBe('string');
    expect(readLease(p as any)).toEqual({
      ...raw,
      ops: ['browser.open', 'browser.read', 'browser.shot'],
    });
    expect(formatLeaseTtl(45)).toBe('45s');
    expect(formatLeaseTtl(900)).toBe('15m');
    expect(formatLeaseTtl(3600)).toBe('1h');
    expect(formatLeaseTtl(95)).toBe('1m 35s');
  });

  test('readLease rejects malformed, unsorted, out-of-order, or out-of-bounds payloads', () => {
    const bads = [
      'dither-lease-v1\naccount acc_1\napp app_1\ninterface browser\nops browser.read\nttl-sec 60\n',
      'dither-lease-v1\napp badid\naccount acc_1\ninterface browser\nops browser.read\nttl-sec 60\n',
      'dither-lease-v1\napp app_1\naccount acc_1\ninterface browser\nops browser.shot,browser.open\nttl-sec 60\n',
      'dither-lease-v1\napp app_1\naccount acc_1\ninterface browser\nops browser.read,browser.read\nttl-sec 60\n',
      'dither-lease-v1\napp app_1\naccount acc_1\ninterface browser\nops browser.read\nttl-sec 5\n',
      'dither-lease-v1\napp app_1\naccount acc_1\ninterface browser\nops browser.read\nttl-sec 999999\n',
      'dither-lease-v1\napp app_1\naccount acc_1\ninterface browser\nops browser.read\nttl-sec 60\nmax-uses 0\n',
      'dither-lease-v1\napp app_1\naccount acc_1\ninterface browser\nops browser.read\nttl-sec 60\nurl-prefix ftp://example.com/\n',
    ];
    for (const b of bads) {
      const p = parsePayload(b);
      expect(typeof p === 'string' || typeof readLease(p) === 'string').toBe(true);
    }
  });

  test('verifyLeaseApproval accepts valid phone signature and rejects forged, wrong-app, denied, or elapsed leases', async () => {
    const { pair, device } = await makeDevice();
    const attacker = await makeDevice('dev_evil', 'Evil');
    const lease: LeasePayload = {
      app: 'app_browser1',
      account: 'acc_cf1234',
      interface: 'browser',
      ops: ['browser.open', 'browser.read'],
      ttlSec: 600,
      maxUses: 5,
    };

    const valid = await signLease(lease, pair, device.id);
    const ok = await verifyLeaseApproval(valid, [device], { app: 'app_browser1', account: 'acc_cf1234' }, valid.now);
    expect(ok.ok).toBe(true);
    if (ok.ok) {
      expect(ok.lease.ops).toEqual(['browser.open', 'browser.read']);
      expect(ok.expiresAt).toBe(valid.now + 600_000);
    }

    // Wrong app
    expect((await verifyLeaseApproval(valid, [device], { app: 'app_other' }, valid.now)).ok).toBe(false);
    // Forged signature
    const forged = await signLease(lease, attacker.pair, device.id);
    expect((await verifyLeaseApproval(forged, [device], { app: 'app_browser1' }, forged.now)).ok).toBe(false);
    // Denied action
    const denied = await signLease(lease, pair, device.id, { action: 'deny' });
    expect((await verifyLeaseApproval(denied, [device], { app: 'app_browser1' }, denied.now)).ok).toBe(false);
    // Wrong kind
    const wrongKind = await signLease(lease, pair, device.id, { kind: 'card' });
    expect((await verifyLeaseApproval(wrongKind, [device], { app: 'app_browser1' }, wrongKind.now)).ok).toBe(false);
    // TTL elapsed even if statement expires later
    const shortLease: LeasePayload = { ...lease, ttlSec: 15 };
    const elapsed = await signLease(shortLease, pair, device.id, { expires: valid.now + 120_000 });
    expect((await verifyLeaseApproval(elapsed, [device], { app: 'app_browser1' }, valid.now + 20_000)).ok).toBe(false);
    // Statement expired
    expect((await verifyLeaseApproval(valid, [device], { app: 'app_browser1' }, valid.now + 200_000)).ok).toBe(false);
  });
});
