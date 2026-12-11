import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import {
  type ApprovalDevice,
  type CardPayload,
  cardPayload,
  displayHash,
  messageHash,
  sha256hex,
  signText,
  statementText,
} from '@dither-accounts/approval';
import { CardsController, recordUsedApproval } from '../src/cards.ts';

interface FakeCard {
  token: string;
  memo: string;
  last_four: string;
  type: string;
  state: string;
  spend_limit: number;
  spend_limit_duration: string;
  hostname: string | null;
  created: string;
  pan: string;
  cvv: string;
  exp_month: string;
  exp_year: string;
  funding: { token: string; type: string; state: string; nickname: string; account_name: string; last_four: string };
}

async function makeApprover(id = 'dev_phone001', name = 'Phone') {
  const pair = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
  const spki = Buffer.from(await crypto.subtle.exportKey('spki', pair.publicKey)).toString('base64');
  const device: ApprovalDevice = { id, kind: 'phone', name, approvalKey: spki };
  return { pair, device };
}

let apvCounter = 0;
async function sign(
  card: CardPayload,
  pair: CryptoKeyPair,
  deviceId: string,
  opts: { id?: string; expires?: number; action?: string; now?: number } = {},
) {
  const created = opts.now ?? Date.now() - 5_000;
  const id = opts.id ?? `apv_testCardApprovalId${String(++apvCounter).padStart(4, '0')}`;
  const payload = cardPayload(card);
  const statement = statementText({
    id,
    kind: 'card',
    asker: 'privacy-cards-cli',
    created,
    expires: opts.expires ?? created + 300_000,
    payloadSha256: sha256hex(payload),
    displaySha256: displayHash(`Card ${card.op}`, `Signed request for ${card.op}`),
    action: opts.action ?? 'approve',
    messageSha256: messageHash(null),
    device: deviceId,
    signed: created + 1_000,
  });
  const signature = await signText(pair.privateKey, statement);
  return { statement, payload, signature };
}

describe('CardsController (official API + browser mode + signed approvals)', () => {
  const API_KEY = 'test-privacy-api-key-12345';
  const ACCOUNT = 'acc_demo1234';
  const fundingSource = {
    token: 'fund_checking_1',
    type: 'DEPOSITORY_CHECKING',
    state: 'ENABLED',
    nickname: 'Primary Checking',
    account_name: 'Demo Bank',
    last_four: '4321',
  };

  let cardsDb: FakeCard[] = [];
  let apiCalls = 0;
  let server: ReturnType<typeof Bun.serve>;
  let apiOrigin = '';

  beforeAll(() => {
    server = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      async fetch(req) {
        apiCalls++;
        const url = new URL(req.url);
        if (req.headers.get('authorization') !== `api-key ${API_KEY}`) {
          return Response.json({ message: 'unauthorized' }, { status: 401 });
        }
        if (url.pathname === '/v1/fundingsource' && req.method === 'GET') {
          return Response.json([fundingSource]);
        }
        if (url.pathname === '/v1/cards' && req.method === 'GET') {
          const tok = url.searchParams.get('card_token');
          if (tok) {
            const found = cardsDb.filter((c) => c.token === tok);
            return Response.json({ data: found, page: 1, total_pages: 1, total_entries: found.length });
          }
          const page = Number(url.searchParams.get('page') ?? '1');
          const slice = page === 1 ? cardsDb.slice(0, 1) : cardsDb.slice(1);
          return Response.json({ data: slice, page, total_pages: cardsDb.length > 1 ? 2 : 1, total_entries: cardsDb.length });
        }
        if (url.pathname === '/v1/cards' && req.method === 'POST') {
          const b = (await req.json()) as Record<string, any>;
          const idx = cardsDb.length + 1;
          const card: FakeCard = {
            token: `card_tok_${idx}`,
            memo: String(b.memo ?? ''),
            last_four: String(1000 + idx),
            type: String(b.type ?? 'MERCHANT_LOCKED'),
            state: 'OPEN',
            spend_limit: Number(b.spend_limit ?? 0),
            spend_limit_duration: String(b.spend_limit_duration ?? 'FOREVER'),
            hostname: null,
            created: '2026-12-06T00:00:00Z',
            pan: `411111111111${String(1000 + idx)}`,
            cvv: `${100 + idx}`,
            exp_month: '09',
            exp_year: '2030',
            funding: fundingSource,
          };
          cardsDb.push(card);
          return Response.json(card);
        }
        if (url.pathname === '/v1/cards' && req.method === 'PUT') {
          const b = (await req.json()) as Record<string, any>;
          const card = cardsDb.find((c) => c.token === b.card_token);
          if (!card) return Response.json({ message: 'not found' }, { status: 404 });
          if (typeof b.memo === 'string') card.memo = b.memo;
          if (typeof b.spend_limit === 'number') card.spend_limit = b.spend_limit;
          if (typeof b.spend_limit_duration === 'string') card.spend_limit_duration = b.spend_limit_duration;
          if (typeof b.state === 'string') card.state = b.state;
          return Response.json(card);
        }
        return Response.json({ message: 'not found' }, { status: 404 });
      },
    });
    apiOrigin = `http://127.0.0.1:${server.port}`;
  });

  afterAll(() => server.stop(true));

  test('official API mode: funding, create, paginated list (no PAN/CVV), update, pause, resume, reveal, close', async () => {
    cardsDb = [];
    const { pair, device } = await makeApprover();
    let used: Record<string, number> = {};
    const changed: unknown[] = [];
    const logs: string[] = [];

    const ctrl = new CardsController({
      accountId: ACCOUNT,
      apiKey: () => API_KEY,
      apiOrigin: () => apiOrigin,
      browserReq: async () => {
        throw new Error('browserReq must not be called in API mode');
      },
      approverKeys: async () => [device],
      usedApprovals: () => used,
      markUsed: (id, exp) => {
        used = recordUsedApproval(used, id, exp);
      },
      emitChanged: (ev) => changed.push(ev),
      log: (_lvl, msg, data) => logs.push(`${msg} ${JSON.stringify(data ?? {})}`),
    });

    const f = await ctrl.funding();
    expect(f.mode).toBe('api');
    expect(f.funding).toEqual([
      {
        id: 'fund_checking_1',
        type: 'DEPOSITORY_CHECKING',
        state: 'ENABLED',
        nickname: 'Primary Checking',
        accountName: 'Demo Bank',
        lastFour: '4321',
      },
    ]);

    // Create two cards to exercise pagination
    const create1: CardPayload = {
      account: ACCOUNT,
      op: 'create',
      memo: 'Acme Storage',
      type: 'MERCHANT_LOCKED',
      limitCents: 500,
      limitDuration: 'MONTHLY',
      funding: 'fund_checking_1',
    };
    const r1 = await ctrl.create({
      t: 'privacy.cards.create',
      memo: 'Acme Storage',
      type: 'MERCHANT_LOCKED',
      spendLimit: 500,
      spendLimitDuration: 'MONTHLY',
      fundingToken: 'fund_checking_1',
      approval: await sign(create1, pair, device.id),
    });
    expect(r1.mode).toBe('api');
    expect(r1.card.id).toBe('card_tok_1');
    expect(r1.card.spendLimit).toBe(500);
    expect(r1.secret?.pan).toBe('4111111111111001');
    expect(r1.secret?.cvv).toBe('101');

    const create2: CardPayload = { account: ACCOUNT, op: 'create', memo: 'One-off Vendor', type: 'SINGLE_USE', limitCents: 2500, limitDuration: 'TRANSACTION' };
    await ctrl.create({
      t: 'privacy.cards.create',
      memo: 'One-off Vendor',
      type: 'SINGLE_USE',
      spendLimit: 2500,
      spendLimitDuration: 'TRANSACTION',
      approval: await sign(create2, pair, device.id),
    });

    // List spans both pages and NEVER returns PAN/CVV/expiry
    const listed = await ctrl.list();
    expect(listed.cards.length).toBe(2);
    expect(listed.cards.map((c) => c.memo)).toEqual(['Acme Storage', 'One-off Vendor']);
    const serialized = JSON.stringify(listed);
    expect(serialized).not.toContain('4111111111111001');
    expect(serialized).not.toContain('"cvv"');
    expect(serialized).not.toContain('"pan"');

    // Update memo & limit
    const updPayload: CardPayload = { account: ACCOUNT, op: 'update', cardId: 'card_tok_1', memo: 'Acme Cloud', limitCents: 1000, limitDuration: 'MONTHLY' };
    const upd = await ctrl.update({
      t: 'privacy.cards.update',
      cardId: 'card_tok_1',
      memo: 'Acme Cloud',
      spendLimit: 1000,
      spendLimitDuration: 'MONTHLY',
      approval: await sign(updPayload, pair, device.id),
    });
    expect(upd.card.memo).toBe('Acme Cloud');
    expect(upd.card.spendLimit).toBe(1000);

    // Pause and resume
    const paused = await ctrl.setState({
      t: 'privacy.cards.state',
      cardId: 'card_tok_1',
      state: 'PAUSED',
      approval: await sign({ account: ACCOUNT, op: 'pause', cardId: 'card_tok_1' }, pair, device.id),
    });
    expect(paused.card.state).toBe('PAUSED');

    const resumed = await ctrl.setState({
      t: 'privacy.cards.state',
      cardId: 'card_tok_1',
      state: 'OPEN',
      approval: await sign({ account: ACCOUNT, op: 'resume', cardId: 'card_tok_1' }, pair, device.id),
    });
    expect(resumed.card.state).toBe('OPEN');

    // Reveal
    const rev = await ctrl.reveal({
      t: 'privacy.cards.reveal',
      cardId: 'card_tok_1',
      approval: await sign({ account: ACCOUNT, op: 'reveal', cardId: 'card_tok_1' }, pair, device.id),
    });
    expect(rev.secret).toEqual({ cardId: 'card_tok_1', pan: '4111111111111001', cvv: '101', expMonth: '09', expYear: '2030' });

    // Close
    const closed = await ctrl.close({
      t: 'privacy.cards.close',
      cardId: 'card_tok_1',
      approval: await sign({ account: ACCOUNT, op: 'close', cardId: 'card_tok_1' }, pair, device.id),
    });
    expect(closed.card.state).toBe('CLOSED');

    // Never logged PAN, CVV, or API key
    const allLogs = logs.join('\n');
    expect(allLogs).not.toContain(API_KEY);
    expect(allLogs).not.toContain('4111111111111001');
    expect(allLogs).not.toContain('101');
    expect(changed.length).toBe(6);
  });

  test('security: rejects missing, forged, tampered, expired, and replayed approvals without touching upstream API', async () => {
    cardsDb = [];
    const { pair, device } = await makeApprover();
    const attacker = await makeApprover('dev_attacker', 'Attacker');
    let used: Record<string, number> = {};

    const ctrl = new CardsController({
      accountId: ACCOUNT,
      apiKey: () => API_KEY,
      apiOrigin: () => apiOrigin,
      browserReq: async () => [500, 'unused'],
      approverKeys: async () => [device],
      usedApprovals: () => used,
      markUsed: (id, exp) => {
        used = recordUsedApproval(used, id, exp);
      },
      emitChanged: () => {},
      log: () => {},
    });

    const before = apiCalls;
    const base: CardPayload = { account: ACCOUNT, op: 'create', memo: 'Acme', type: 'SINGLE_USE', limitCents: 500, limitDuration: 'TRANSACTION' };

    // 1. Missing approval
    await expect(ctrl.create({ t: 'privacy.cards.create', memo: 'Acme', type: 'SINGLE_USE', spendLimit: 500, spendLimitDuration: 'TRANSACTION' })).rejects.toThrow(/required/);

    // 2. Forged signature
    const forged = await sign(base, attacker.pair, device.id);
    await expect(
      ctrl.create({ t: 'privacy.cards.create', memo: 'Acme', type: 'SINGLE_USE', spendLimit: 500, spendLimitDuration: 'TRANSACTION', approval: forged }),
    ).rejects.toThrow(/signature/);

    // 3. Tampered spendLimit (signed for $5, requested $500)
    const valid = await sign(base, pair, device.id);
    await expect(
      ctrl.create({ t: 'privacy.cards.create', memo: 'Acme', type: 'SINGLE_USE', spendLimit: 50000, spendLimitDuration: 'TRANSACTION', approval: valid }),
    ).rejects.toThrow(/does not match/);

    // 4. Expired
    const expired = await sign(base, pair, device.id, { now: Date.now() - 600_000, expires: Date.now() - 1_000 });
    await expect(
      ctrl.create({ t: 'privacy.cards.create', memo: 'Acme', type: 'SINGLE_USE', spendLimit: 500, spendLimitDuration: 'TRANSACTION', approval: expired }),
    ).rejects.toThrow(/expired/);

    // Zero upstream calls made for any rejected attempt!
    expect(apiCalls).toBe(before);

    // 5. Valid once, then replay rejected without a second upstream call
    await ctrl.create({ t: 'privacy.cards.create', memo: 'Acme', type: 'SINGLE_USE', spendLimit: 500, spendLimitDuration: 'TRANSACTION', approval: valid });
    expect(apiCalls).toBe(before + 1);
    await expect(
      ctrl.create({ t: 'privacy.cards.create', memo: 'Acme', type: 'SINGLE_USE', spendLimit: 500, spendLimitDuration: 'TRANSACTION', approval: valid }),
    ).rejects.toThrow(/already been used/);
    expect(apiCalls).toBe(before + 1);
  });

  test('browser-session mode works on free Personal tier with whole-dollar web API and /api/v1/cards fallback', async () => {
    const { pair, device } = await makeApprover();
    let used: Record<string, number> = {};
    const sentBodies: Record<string, any>[] = [];
    const webCards: Record<string, any>[] = [
      {
        cardUuid: 'web_card_1',
        memo: 'Web Card',
        lastFour: '8888',
        cardType: 'MERCHANT_LOCKED',
        cardState: 'OPEN',
        // Privacy web app reports spendLimit in whole dollars (12 = $12.00 = 1200 cents).
        spendLimit: 12,
        spendLimitDuration: 'MONTHLY',
        pan: '4000000000008888',
        cvv: '777',
        expMonth: '05',
        expYear: '2029',
        fundingAccount: { bankAccountUuid: 'bank_1', nickname: 'Main Checking', lastFour: '9999' },
      },
    ];

    const ctrl = new CardsController({
      accountId: ACCOUNT,
      apiKey: () => '',
      browserReq: async (method, path, body) => {
        // Simulate 404 on /api/v1/card so /api/v1/cards fallback is exercised
        if (path === '/api/v1/card' && method === 'GET') return [404, '{"error":"not found"}'];
        if (path === '/api/v1/cards' && method === 'GET') return [200, JSON.stringify({ data: webCards })];
        if (path === '/api/v1/fundingsource' && method === 'GET') {
          return [200, JSON.stringify({ fundingSources: [{ bankAccountUuid: 'bank_1', bankType: 'CHECKING', state: 'ENABLED', nickname: 'Main Checking', lastFour: '9999' }] })];
        }
        if (path === '/api/v1/card' && method === 'POST') {
          const b = body as Record<string, any>;
          sentBodies.push(b);
          const created = {
            cardUuid: 'web_card_2',
            memo: b.memo,
            lastFour: '7777',
            cardType: b.type,
            cardState: 'OPEN',
            spendLimit: b.spendLimit,
            spendLimitDuration: b.spendLimitDuration,
            pan: '4000000000007777',
            cvv: '555',
            expMonth: '11',
            expYear: '2031',
          };
          webCards.push(created);
          return [200, JSON.stringify({ card: created })];
        }
        if (path === '/api/v1/card' && method === 'PUT') {
          const b = body as Record<string, any>;
          sentBodies.push(b);
          const c = webCards.find((x) => x.cardUuid === b.cardUuid);
          if (!c) return [404, '{}'];
          if (typeof b.spendLimit === 'number') c.spendLimit = b.spendLimit;
          if (typeof b.spendLimitDuration === 'string') c.spendLimitDuration = b.spendLimitDuration;
          return [200, JSON.stringify({ card: c })];
        }
        if (path === '/api/v1/card/web_card_1' && method === 'GET') {
          return [200, JSON.stringify(webCards[0])];
        }
        return [404, '{}'];
      },
      approverKeys: async () => [device],
      usedApprovals: () => used,
      markUsed: (id, exp) => {
        used = recordUsedApproval(used, id, exp);
      },
      emitChanged: () => {},
      log: () => {},
    });

    const list = await ctrl.list();
    expect(list.mode).toBe('browser');
    expect(list.cards[0]).toMatchObject({
      id: 'web_card_1',
      memo: 'Web Card',
      lastFour: '8888',
      spendLimit: 1200,
      fundingId: 'bank_1',
      fundingName: 'Main Checking',
      fundingLastFour: '9999',
    });
    expect(JSON.stringify(list)).not.toContain('4000000000008888');

    const funding = await ctrl.funding();
    expect(funding.mode).toBe('browser');
    expect(funding.funding[0]?.id).toBe('bank_1');

    // Fractional-dollar limits are refused before consuming the approval or hitting Privacy's web API
    const fracPayload: CardPayload = { account: ACCOUNT, op: 'create', memo: 'Frac Card', type: 'MERCHANT_LOCKED', limitCents: 350, limitDuration: 'MONTHLY' };
    await expect(
      ctrl.create({
        t: 'privacy.cards.create',
        memo: 'Frac Card',
        type: 'MERCHANT_LOCKED',
        spendLimit: 350,
        spendLimitDuration: 'MONTHLY',
        approval: await sign(fracPayload, pair, device.id),
      }),
    ).rejects.toThrow(/whole-dollar/);
    expect(Object.keys(used)).toEqual([]);
    expect(sentBodies).toEqual([]);

    // Whole-dollar limit (500 cents = $5) is sent as 5 dollars and normalized back to 500 cents
    const createPayload: CardPayload = { account: ACCOUNT, op: 'create', memo: 'New Web Card', type: 'MERCHANT_LOCKED', limitCents: 500, limitDuration: 'MONTHLY' };
    const created = await ctrl.create({
      t: 'privacy.cards.create',
      memo: 'New Web Card',
      type: 'MERCHANT_LOCKED',
      spendLimit: 500,
      spendLimitDuration: 'MONTHLY',
      approval: await sign(createPayload, pair, device.id),
    });
    expect(created.mode).toBe('browser');
    expect(created.card.id).toBe('web_card_2');
    expect(created.card.spendLimit).toBe(500);
    expect(sentBodies[0]).toMatchObject({ spendLimit: 5, spendLimitDuration: 'MONTHLY' });
    expect(created.secret?.pan).toBe('4000000000007777');

    // Update also converts cents -> dollars and rejects fractional dollars
    const badUpd: CardPayload = { account: ACCOUNT, op: 'update', cardId: 'web_card_1', limitCents: 1550, limitDuration: 'MONTHLY' };
    await expect(
      ctrl.update({
        t: 'privacy.cards.update',
        cardId: 'web_card_1',
        spendLimit: 1550,
        spendLimitDuration: 'MONTHLY',
        approval: await sign(badUpd, pair, device.id),
      }),
    ).rejects.toThrow(/whole-dollar/);

    const goodUpd: CardPayload = { account: ACCOUNT, op: 'update', cardId: 'web_card_1', limitCents: 2500, limitDuration: 'MONTHLY' };
    const updated = await ctrl.update({
      t: 'privacy.cards.update',
      cardId: 'web_card_1',
      spendLimit: 2500,
      spendLimitDuration: 'MONTHLY',
      approval: await sign(goodUpd, pair, device.id),
    });
    expect(updated.card.spendLimit).toBe(2500);
    expect(sentBodies[1]).toMatchObject({ spendLimit: 25, spendLimitDuration: 'MONTHLY' });

    const revealed = await ctrl.reveal({
      t: 'privacy.cards.reveal',
      cardId: 'web_card_1',
      approval: await sign({ account: ACCOUNT, op: 'reveal', cardId: 'web_card_1' }, pair, device.id),
    });
    expect(revealed.secret).toEqual({ cardId: 'web_card_1', pan: '4000000000008888', cvv: '777', expMonth: '05', expYear: '2029' });
  });

  test('browser-session mode handles real Privacy v2 web API shape (strict POST + PATCH limit/funding + /state)', async () => {
    const { pair, device } = await makeApprover();
    let used: Record<string, number> = {};
    const v2Card: Record<string, any> = {
      cardUuid: 'v2_card_1',
      memo: 'Storage Box',
      lastFour: '1234',
      type: 'MERCHANT_LOCKED',
      state: 'OPEN',
      spendLimit: 5,
      spendLimitDuration: 'MONTHLY',
      PAN: '4222222222221234',
      CVV: '909',
      expMonth: '08',
      expYear: '2030',
      bankAccountUuid: 'fsrc_1',
      fundingBank: 'Demo Bank',
      fundingAccount: 'Checking',
    };
    const calls: { method: string; path: string; body?: unknown }[] = [];

    const ctrl = new CardsController({
      accountId: ACCOUNT,
      apiKey: () => '',
      browserReq: async (method, path, body) => {
        calls.push({ method, path, body });
        if (method === 'GET' && path.startsWith('/api/v2/cards?')) return [200, JSON.stringify({ total: 1, data: [v2Card] })];
        if (method === 'GET' && path === '/api/v2/funding') {
          return [
            200,
            JSON.stringify({
              total: 1,
              data: [{ fundingSourceUuid: 'fsrc_1', bankAccountID: 42, fundingType: 'DEPOSITORY_CHECKING', state: 'ENABLED', name: 'Checking', institution: 'Demo Bank', number: '4321' }],
            }),
          ];
        }
        if (method === 'POST' && path === '/api/v2/cards') {
          const b = body as Record<string, any>;
          // Strict v2 check: rejects any fields beyond type and memo (just like real Privacy.com!)
          if (Object.keys(b).some((k) => k !== 'type' && k !== 'memo')) {
            return [400, JSON.stringify({ message: 'Invalid options for card creation' })];
          }
          const created = { ...v2Card, cardUuid: 'v2_card_new', memo: b.memo, type: b.type, spendLimit: 0, spendLimitDuration: 'FOREVER' };
          return [200, JSON.stringify(created)];
        }
        if (method === 'PATCH' && path === '/api/v2/cards/v2_card_new') {
          const b = body as Record<string, any>;
          const updated = { ...v2Card, cardUuid: 'v2_card_new', memo: 'New Box', spendLimit: b.spendLimit ?? 5, spendLimitDuration: b.spendLimitDuration ?? 'MONTHLY' };
          return [200, JSON.stringify(updated)];
        }
        if (method === 'PATCH' && path === '/api/v2/cards/v2_card_1/state') {
          const b = body as Record<string, any>;
          if (b.state) v2Card.state = b.state;
          return [200, JSON.stringify(v2Card)];
        }
        return [404, '{}'];
      },
      approverKeys: async () => [device],
      usedApprovals: () => used,
      markUsed: (id, exp) => {
        used = recordUsedApproval(used, id, exp);
      },
      emitChanged: () => {},
      log: () => {},
    });

    const listed = await ctrl.list();
    expect(listed.cards[0]).toMatchObject({ id: 'v2_card_1', memo: 'Storage Box', spendLimit: 500, fundingId: 'fsrc_1', fundingName: 'Demo Bank' });
    expect(JSON.stringify(listed)).not.toContain('4222222222221234');

    const fund = await ctrl.funding();
    expect(fund.funding[0]).toEqual({
      id: 'fsrc_1',
      type: 'DEPOSITORY_CHECKING',
      state: 'ENABLED',
      nickname: 'Checking',
      accountName: 'Demo Bank',
      lastFour: '4321',
    });

    // Create on v2 sends ONLY { type, memo }, then PATCHes spendLimit/spendLimitDuration and bankAccountID
    const v2CreatePayload: CardPayload = { account: ACCOUNT, op: 'create', memo: 'New Box', type: 'MERCHANT_LOCKED', limitCents: 500, limitDuration: 'MONTHLY', funding: 'fsrc_1' };
    const v2Created = await ctrl.create({
      t: 'privacy.cards.create',
      memo: 'New Box',
      type: 'MERCHANT_LOCKED',
      spendLimit: 500,
      spendLimitDuration: 'MONTHLY',
      fundingToken: 'fsrc_1',
      approval: await sign(v2CreatePayload, pair, device.id),
    });
    expect(v2Created.card.id).toBe('v2_card_new');
    expect(v2Created.card.spendLimit).toBe(500);
    expect(calls.some((c) => c.method === 'POST' && c.path === '/api/v2/cards' && JSON.stringify(c.body) === JSON.stringify({ type: 'MERCHANT_LOCKED', memo: 'New Box' }))).toBe(true);
    expect(calls.some((c) => c.method === 'PATCH' && c.path === '/api/v2/cards/v2_card_new' && JSON.stringify(c.body) === JSON.stringify({ spendLimit: 5, spendLimitDuration: 'MONTHLY' }))).toBe(true);
    expect(calls.some((c) => c.method === 'PATCH' && c.path === '/api/v2/cards/v2_card_new' && JSON.stringify(c.body) === JSON.stringify({ bankAccountID: 42 }))).toBe(true);

    const paused = await ctrl.setState({
      t: 'privacy.cards.state',
      cardId: 'v2_card_1',
      state: 'PAUSED',
      approval: await sign({ account: ACCOUNT, op: 'pause', cardId: 'v2_card_1' }, pair, device.id),
    });
    expect(paused.card.state).toBe('PAUSED');
    expect(calls.some((c) => c.method === 'PATCH' && c.path === '/api/v2/cards/v2_card_1/state')).toBe(true);

    // Reveal falls back cleanly to listing v2 cards when /api/v2/cards/:id is 404, extracting uppercase PAN/CVV
    const rev = await ctrl.reveal({
      t: 'privacy.cards.reveal',
      cardId: 'v2_card_1',
      approval: await sign({ account: ACCOUNT, op: 'reveal', cardId: 'v2_card_1' }, pair, device.id),
    });
    expect(rev.secret).toEqual({ cardId: 'v2_card_1', pan: '4222222222221234', cvv: '909', expMonth: '08', expYear: '2030' });
  });
});
