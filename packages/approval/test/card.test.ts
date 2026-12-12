import { describe, expect, test } from 'bun:test';
import {
  type ApprovalDevice,
  type CardPayload,
  cardPayload,
  displayHash,
  formatCardLimit,
  messageHash,
  parsePayload,
  readCard,
  sha256hex,
  signText,
  statementText,
  verifyCardApproval,
} from '../src/statement.ts';

async function makeDevice(id = 'dev_phone123456', name = 'Test Phone') {
  const pair = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
  const spki = Buffer.from(await crypto.subtle.exportKey('spki', pair.publicKey)).toString('base64');
  const device: ApprovalDevice = { id, kind: 'phone', name, approvalKey: spki };
  return { pair, device };
}

async function signCard(
  card: CardPayload,
  pair: CryptoKeyPair,
  deviceId: string,
  opts: { id?: string; kind?: string; action?: string; created?: number; expires?: number; signed?: number; payloadOverride?: string } = {},
) {
  const now = opts.created ?? 1_763_600_000_000;
  const payload = opts.payloadOverride ?? cardPayload(card);
  const stmt = statementText({
    id: opts.id ?? 'apv_3qJ0d1x8Yc4mT2bE9kQwZp',
    kind: opts.kind ?? 'card',
    asker: 'privacy-cards-cli',
    created: now,
    expires: opts.expires ?? now + 300_000,
    payloadSha256: sha256hex(payload),
    displaySha256: displayHash('Create card: Acme Storage', 'Create card for Acme Storage'),
    action: opts.action ?? 'approve',
    messageSha256: messageHash(null),
    device: deviceId,
    signed: opts.signed ?? now + 10_000,
  });
  const signature = await signText(pair.privateKey, stmt);
  return { statement: stmt, payload, signature, now: now + 20_000 };
}

describe('card payloads and verification', () => {
  test('cardPayload and readCard round trip all ops and validate rules', () => {
    const create: CardPayload = {
      account: 'acc_demo1234',
      op: 'create',
      memo: 'Acme Storage',
      type: 'MERCHANT_LOCKED',
      limitCents: 500,
      limitDuration: 'MONTHLY',
      funding: 'fund_123',
    };
    const text = cardPayload(create);
    expect(text).toBe(
      'dither-card-v1\naccount acc_demo1234\nop create\nmemo Acme Storage\ntype MERCHANT_LOCKED\nlimit-cents 500\nlimit-duration MONTHLY\nfunding fund_123\n',
    );
    const parsed = parsePayload(text);
    expect(typeof parsed).toBe('object');
    if (typeof parsed !== 'string') expect(readCard(parsed)).toEqual(create);
    expect(formatCardLimit(500, 'MONTHLY')).toBe('$5.00 monthly');

    // Out of order rejected
    const outOfOrder = parsePayload('dither-card-v1\nop create\naccount acc_demo1234\nmemo X\ntype SINGLE_USE\n');
    if (typeof outOfOrder !== 'string') expect(typeof readCard(outOfOrder)).toBe('string');

    // Missing card-id for pause rejected
    const noId = parsePayload('dither-card-v1\naccount acc_demo1234\nop pause\n');
    if (typeof noId !== 'string') expect(typeof readCard(noId)).toBe('string');

    // card-id on create rejected
    const extraId = parsePayload('dither-card-v1\naccount acc_demo1234\nop create\ncard-id card_1\nmemo X\ntype SINGLE_USE\n');
    if (typeof extraId !== 'string') expect(typeof readCard(extraId)).toBe('string');

    // limit-cents without limit-duration rejected
    const halfLimit = parsePayload('dither-card-v1\naccount acc_demo1234\nop create\nmemo X\ntype SINGLE_USE\nlimit-cents 500\n');
    if (typeof halfLimit !== 'string') expect(typeof readCard(halfLimit)).toBe('string');
  });

  test('verifyCardApproval accepts a valid phone signature matching the expected operation', async () => {
    const { pair, device } = await makeDevice();
    const expected: CardPayload = {
      account: 'acc_demo1234',
      op: 'create',
      memo: 'Acme Storage',
      type: 'MERCHANT_LOCKED',
      limitCents: 500,
      limitDuration: 'MONTHLY',
    };
    const signed = await signCard(expected, pair, device.id);
    const res = await verifyCardApproval(signed, [device], expected, signed.now);
    expect((await verifyCardApproval(signed, [{ ...device, kind: 'desk' }], expected, signed.now)).ok).toBe(false);
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.statement.id).toBe('apv_3qJ0d1x8Yc4mT2bE9kQwZp');
      expect(res.device.id).toBe(device.id);
      expect(res.card).toEqual(expected);
    }
  });

  test('verifyCardApproval rejects missing, forged, tampered, wrong-op, unknown-device, denied, and expired approvals', async () => {
    const { pair, device } = await makeDevice();
    const other = await makeDevice('dev_other999999', 'Other');
    const expected: CardPayload = {
      account: 'acc_demo1234',
      op: 'create',
      memo: 'Acme Storage',
      type: 'MERCHANT_LOCKED',
      limitCents: 500,
      limitDuration: 'MONTHLY',
    };
    const valid = await signCard(expected, pair, device.id);

    // Missing
    expect((await verifyCardApproval(null, [device], expected, valid.now)).ok).toBe(false);

    // Forged signature (signed by another key)
    const forged = await signCard(expected, other.pair, device.id);
    expect((await verifyCardApproval(forged, [device], expected, forged.now)).ok).toBe(false);

    // Unknown device
    expect((await verifyCardApproval(valid, [other.device], expected, valid.now)).ok).toBe(false);

    // Tampered limit requested vs signed
    expect(
      (await verifyCardApproval(valid, [device], { ...expected, limitCents: 50000 }, valid.now)).ok,
    ).toBe(false);

    // Wrong account
    expect(
      (await verifyCardApproval(valid, [device], { ...expected, account: 'acc_other' }, valid.now)).ok,
    ).toBe(false);

    // Denied action instead of approve
    const denied = await signCard(expected, pair, device.id, { action: 'deny' });
    expect((await verifyCardApproval(denied, [device], expected, denied.now)).ok).toBe(false);

    // Wrong kind
    const wrongKind = await signCard(expected, pair, device.id, { kind: 'merge' });
    expect((await verifyCardApproval(wrongKind, [device], expected, wrongKind.now)).ok).toBe(false);

    // Expired
    expect((await verifyCardApproval(valid, [device], expected, 1_763_600_400_000)).ok).toBe(false);

    // Tampered payload bytes after signing
    expect(
      (await verifyCardApproval({ ...valid, payload: valid.payload.replace('500', '999') }, [device], { ...expected, limitCents: 999 }, valid.now)).ok,
    ).toBe(false);
  });
});
