import { describe, expect, test } from 'bun:test';
import {
  answerText,
  type ApprovalDevice,
  askText,
  checkRequest,
  displayHash,
  fillCardPayload,
  type FillCardPayload,
  messageHash,
  parsePayload,
  pressPayload,
  type PressPayload,
  readFillCard,
  readPress,
  sha256hex,
  signText,
  verifyFillCardApproval,
  verifyPressApproval,
} from '../src/statement.ts';

async function makeDevice(id = 'dev_phone1', name = 'Pixel'): Promise<{ pair: CryptoKeyPair; device: ApprovalDevice }> {
  const pair = (await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify'])) as CryptoKeyPair;
  const spki = Buffer.from(await crypto.subtle.exportKey('spki', pair.publicKey)).toString('base64');
  return { pair, device: { id, kind: 'phone', name, approvalKey: spki } };
}

async function signPayload(kind: string, payload: string, pair: CryptoKeyPair, deviceId: string, action = 'approve') {
  const now = 1_763_600_000_000;
  const id = 'apv_ABCDEFGHIJKLMNOPQRSTUV';
  const title = `Test ${kind}`;
  const body = `Body for ${kind}`;
  const ask = askText({
    id,
    kind,
    asker: 'accounts',
    created: now - 1000,
    expires: now + 180_000,
    payloadSha256: sha256hex(payload),
    displaySha256: displayHash(title, body),
  });
  const statement = ask + answerText({ action, messageSha256: messageHash(null), device: deviceId, signed: now });
  const signature = await signText(pair.privateKey, statement);
  return { statement, payload, signature, now, ask, title, body };
}

describe('dither-fillcard-v1 and dither-press-v1', () => {
  test('fillCardPayload round-trips and verifyFillCardApproval validates exact parameters', async () => {
    const { pair, device } = await makeDevice();
    const expected: FillCardPayload = {
      app: 'app_browser1',
      browserAccount: 'acc_cf1',
      url: 'https://dash.cloudflare.com/billing/payment',
      cardAccount: 'acc_priv1',
      cardId: 'card_tok_1',
      lastFour: '4242',
    };
    const payload = fillCardPayload(expected);
    const parsed = parsePayload(payload);
    expect(typeof parsed).not.toBe('string');
    expect(readFillCard(parsed as any)).toEqual(expected);

    const signed = await signPayload('fillcard', payload, pair, device.id);
    const ok = await verifyFillCardApproval(signed, [device], expected, signed.now);
    expect((await verifyFillCardApproval(signed, [{ ...device, kind: 'desk' }], expected, signed.now)).ok).toBe(false);
    expect(ok.ok).toBe(true);

    // Mismatched URL or cardId rejected
    expect((await verifyFillCardApproval(signed, [device], { ...expected, url: 'https://evil.example/' }, signed.now)).ok).toBe(false);
    expect((await verifyFillCardApproval(signed, [device], { ...expected, cardId: 'card_other' }, signed.now)).ok).toBe(false);
    // Denied action rejected
    const denied = await signPayload('fillcard', payload, pair, device.id, 'deny');
    expect((await verifyFillCardApproval(denied, [device], expected, denied.now)).ok).toBe(false);
  });

  test('pressPayload round-trips, verifyPressApproval checks shot-sha256, and checkRequest validates display.image', async () => {
    const { pair, device } = await makeDevice();
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const expected: PressPayload = {
      app: 'app_browser1',
      account: 'acc_cf1',
      url: 'https://dash.cloudflare.com/billing/payment',
      button: 'Activate Realtime TURN',
      shotSha256: sha256hex(png),
    };
    const payload = pressPayload(expected);
    const parsed = parsePayload(payload);
    expect(typeof parsed).not.toBe('string');
    expect(readPress(parsed as any)).toEqual(expected);

    const signed = await signPayload('press', payload, pair, device.id);
    expect((await verifyPressApproval(signed, [device], expected, signed.now)).ok).toBe(true);
    expect((await verifyPressApproval(signed, [device], { ...expected, button: 'Pay $9999' }, signed.now)).ok).toBe(false);
    expect((await verifyPressApproval(signed, [device], { ...expected, shotSha256: '0'.repeat(64) }, signed.now)).ok).toBe(false);

    // checkRequest accepts valid display.image and rejects invalid mime
    const goodCheck = checkRequest(
      {
        ask: signed.ask,
        display: {
          kind: 'press',
          asker: 'accounts',
          title: signed.title,
          body: signed.body,
          payload,
          urgency: 'high',
          actions: [
            { id: 'approve', label: 'Press', needs: 'signed' },
            { id: 'deny', label: 'Deny', needs: 'any' },
          ],
          image: { mime: 'image/png', base64: png.toString('base64') },
        },
      },
      signed.now,
    );
    expect(typeof goodCheck).not.toBe('string');

    const badImg = checkRequest(
      {
        ask: signed.ask,
        display: {
          kind: 'press',
          asker: 'accounts',
          title: signed.title,
          body: signed.body,
          payload,
          urgency: 'high',
          actions: [
            { id: 'approve', label: 'Press', needs: 'signed' },
            { id: 'deny', label: 'Deny', needs: 'any' },
          ],
          image: { mime: 'image/jpeg', base64: png.toString('base64') },
        },
      },
      signed.now,
    );
    expect(typeof badImg).toBe('string');
  });
});
