/**
 * Privacy.com virtual card management (`privacy.cards` interface, docs/privacy.md).
 *
 * Supports two backends:
 *   1. Official Developer API (`https://api.privacy.com/v1`, or `config.apiOrigin` in tests) when `secret.apiKey` is set.
 *   2. Browser-session API (`/api/v1/...` inside the sandboxed app.privacy.com page via hook.js `api.req`) when no API key
 *      is configured — works on the free Personal tier.
 *
 * Security invariants:
 *   - Read operations (`list`, `funding`) NEVER return PAN, CVV, or expiry.
 *   - Every mutating or reveal operation (`create`, `update`, `state`, `close`, `reveal`) MUST carry a phone-signed
 *     `dither-card-v1` approval verified against the manager's paired approver devices (`approver.keys`), matched
 *     byte-for-byte against the requested parameters, checked for expiry, and recorded in `usedApprovals` BEFORE
 *     calling Privacy's API so no signed approval can ever be replayed.
 *   - Never log `apiKey`, `pan`, `cvv`, or HTTP headers.
 */
import {
  type ApprovalDevice,
  CARD_DURATIONS,
  CARD_TYPES,
  type CardDuration,
  type CardPayload,
  type CardType,
  verifyCardApproval,
  verifyFillCardApproval,
} from '@dither-accounts/approval';
import type {
  PrivacyCard,
  PrivacyCardMode,
  PrivacyCardSecret,
  PrivacyFundingSource,
  SignedCardApproval,
} from '@dither-accounts/interfaces';
import { type Command, StatusError } from '@dither-accounts/link';

const DEFAULT_API_ORIGIN = 'https://api.privacy.com';
const CARD_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const MEMO_RE = /^[\x20-\x7e]{1,80}$/;
const REPLAY_KEEP_MS = 7 * 86_400_000;

const str = (v: unknown): string | null => (typeof v === 'string' && v.trim() ? v.trim() : null);
const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const obj = (v: unknown): Record<string, unknown> | null => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null);

/**
 * Normalizes a Privacy card object (official API snake_case or web app camelCase) without PAN/CVV/expiry.
 * Official API (`/v1/cards`) reports `spend_limit` in integer cents; the web app API (`/api/v2/cards`,
 * `/api/v1/card`) reports `spendLimit` in whole dollars, so browser mode scales by 100 into cents.
 */
export function normalizeCard(raw: Record<string, unknown>, mode: PrivacyCardMode = 'api'): PrivacyCard {
  const funding = obj(raw.funding) ?? obj(raw.fundingAccount) ?? obj(raw.funding_account);
  const id = str(raw.token) ?? str(raw.cardUuid) ?? str(raw.card_token) ?? str(raw.uuid) ?? str(raw.id) ?? '';
  const memo = str(raw.memo) ?? str(raw.nickname) ?? '';
  const lastFour = str(raw.last_four) ?? str(raw.lastFour) ?? null;
  const type = str(raw.type) ?? str(raw.cardType) ?? 'UNKNOWN';
  const state = str(raw.state) ?? str(raw.cardState) ?? 'UNKNOWN';
  const rawSpendLimit = num(raw.spend_limit) ?? num(raw.spendLimit);
  const spendLimit = rawSpendLimit === null ? null : mode === 'browser' ? Math.round(rawSpendLimit * 100) : rawSpendLimit;
  const spendLimitDuration = str(raw.spend_limit_duration) ?? str(raw.spendLimitDuration) ?? null;
  const hostname = str(raw.hostname) ?? null;
  const createdAt = str(raw.created) ?? str(raw.createdAt) ?? str(raw.dateCreated) ?? null;
  const fundingId = str(funding?.token) ?? str(funding?.fundingSourceUuid) ?? str(funding?.uuid) ?? str(funding?.bankAccountUuid) ?? str(raw.funding_token) ?? str(raw.bankAccountUuid) ?? null;
  const fundingName = str(funding?.nickname) ?? str(funding?.account_name) ?? str(funding?.accountName) ?? str(funding?.name) ?? str(raw.fundingBank) ?? str(raw.fundingAccount) ?? null;
  const fundingLastFour = str(funding?.last_four) ?? str(funding?.lastFour) ?? str(funding?.number) ?? null;
  return {
    id,
    memo,
    lastFour,
    type,
    state,
    spendLimit,
    spendLimitDuration,
    hostname,
    createdAt,
    fundingId,
    fundingName,
    fundingLastFour,
  };
}

/** Extracts full PAN/CVV/expiry from a card object, only for explicitly approved create/reveal calls. */
export function extractSecret(raw: Record<string, unknown>, fallbackCardId?: string): PrivacyCardSecret | null {
  const cardId = str(raw.token) ?? str(raw.cardUuid) ?? str(raw.card_token) ?? str(raw.uuid) ?? str(raw.id) ?? fallbackCardId ?? '';
  const pan = str(raw.pan) ?? str(raw.PAN) ?? str(raw.cardNumber) ?? str(raw.card_number);
  const cvv = str(raw.cvv) ?? str(raw.CVV) ?? str(raw.securityCode) ?? str(raw.cvc);
  const expMonth = str(raw.exp_month) ?? str(raw.expMonth) ?? (typeof raw.exp_month === 'number' ? String(raw.exp_month).padStart(2, '0') : null) ?? (typeof raw.expMonth === 'number' ? String(raw.expMonth).padStart(2, '0') : null);
  const expYear = str(raw.exp_year) ?? str(raw.expYear) ?? (typeof raw.exp_year === 'number' ? String(raw.exp_year) : null) ?? (typeof raw.expYear === 'number' ? String(raw.expYear) : null);
  if (!cardId || !pan || !cvv || !expMonth || !expYear) return null;
  return { cardId, pan, cvv, expMonth, expYear };
}

/** Normalizes a funding source from either official API or web app responses. */
export function normalizeFunding(raw: Record<string, unknown>): PrivacyFundingSource {
  return {
    id: str(raw.token) ?? str(raw.fundingSourceUuid) ?? str(raw.bankAccountUuid) ?? str(raw.uuid) ?? str(raw.id) ?? '',
    type: str(raw.type) ?? str(raw.fundingType) ?? str(raw.bankType) ?? 'UNKNOWN',
    state: str(raw.state) ?? 'UNKNOWN',
    nickname: str(raw.nickname) ?? str(raw.name) ?? null,
    accountName: str(raw.account_name) ?? str(raw.accountName) ?? str(raw.institution) ?? null,
    lastFour: str(raw.last_four) ?? str(raw.lastFour) ?? str(raw.number) ?? null,
  };
}

function parseJson(text: string, label: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    throw new StatusError(`${label}: Privacy returned non-JSON`, 502);
  }
}

function listOf(parsed: unknown): Record<string, unknown>[] {
  if (Array.isArray(parsed)) return parsed.map(obj).filter((x): x is Record<string, unknown> => !!x);
  const o = obj(parsed);
  if (!o) return [];
  for (const key of ['data', 'cards', 'fundingSources', 'funding_sources', 'items']) {
    if (Array.isArray(o[key])) return (o[key] as unknown[]).map(obj).filter((x): x is Record<string, unknown> => !!x);
  }
  return [];
}

function cardObjectOf(parsed: unknown): Record<string, unknown> | null {
  const o = obj(parsed);
  if (!o) return null;
  const nested = obj(o.data) ?? obj(o.card);
  if (nested && (nested.token || nested.cardUuid || nested.id || nested.pan)) return nested;
  if (Array.isArray(o.data) && o.data.length === 1) return obj(o.data[0]);
  return o;
}

export type BrowserMethod = 'GET' | 'POST' | 'PUT' | 'PATCH';

export interface CardsDeps {
  accountId: string;
  apiKey: () => string;
  apiOrigin?: () => string;
  browserReq: (method: BrowserMethod, path: string, body?: unknown) => Promise<[number, string]>;
  approverKeys: () => Promise<ApprovalDevice[]>;
  usedApprovals: () => Record<string, number>;
  markUsed: (id: string, expires: number) => void;
  emitChanged: (ev: { op: string; cardId: string; memo?: string }) => void;
  log: (level: 'debug' | 'info' | 'warn' | 'error', msg: string, data?: unknown) => void;
  now?: () => number;
}

export class CardsController {
  constructor(private deps: CardsDeps) {}

  private mode(): PrivacyCardMode {
    return this.deps.apiKey() ? 'api' : 'browser';
  }

  private apiBase(): string {
    return (this.deps.apiOrigin?.() || DEFAULT_API_ORIGIN).replace(/\/$/, '');
  }

  private async apiReq(method: 'GET' | 'POST' | 'PUT', path: string, body?: unknown): Promise<[number, string]> {
    const key = this.deps.apiKey();
    if (!key) throw new StatusError('no Privacy API key configured', 401);
    const headers: Record<string, string> = { Authorization: `api-key ${key}`, Accept: 'application/json' };
    const init: RequestInit = { method, headers, signal: AbortSignal.timeout(30_000) };
    if (body !== undefined) {
      headers['Content-Type'] = 'application/json';
      init.body = JSON.stringify(body);
    }
    const r = await fetch(`${this.apiBase()}${path}`, init);
    return [r.status, await r.text()];
  }

  private async browserTry(method: BrowserMethod, paths: string[], body?: unknown): Promise<[number, string]> {
    return this.browserTryReqs(
      paths.map((p) => [method, p] as [BrowserMethod, string]),
      body,
    );
  }

  private async browserTryReqs(reqs: [BrowserMethod, string][], body?: unknown): Promise<[number, string]> {
    let last: [number, string] = [404, ''];
    for (const [m, p] of reqs) {
      const res = await this.deps.browserReq(m, p, body);
      last = res;
      if (res[0] !== 404 && res[0] !== 405) return res;
    }
    return last;
  }

  private checkHttp(status: number, text: string, label: string): unknown {
    if (status === 401 || status === 403) {
      throw new StatusError(`${label}: Privacy refused the request (HTTP ${status})`, status);
    }
    if (status < 200 || status > 299) {
      let detail = '';
      try {
        const j = JSON.parse(text) as Record<string, unknown>;
        const m = str(j.message) ?? str(j.error);
        if (m) detail = `: ${m.slice(0, 160)}`;
      } catch {}
      throw new StatusError(`${label}: Privacy returned HTTP ${status}${detail}`, status >= 400 && status < 500 ? status : 502);
    }
    return parseJson(text, label);
  }

  /** Verifies phone-signed approval and consumes it atomically before executing any Privacy mutation/reveal. */
  private async authorize(approval: unknown, expected: CardPayload): Promise<void> {
    const now = this.deps.now?.() ?? Date.now();
    const devices = await this.deps.approverKeys();
    const res = await verifyCardApproval(approval as SignedCardApproval | undefined, devices, expected, now);
    if (!res.ok) {
      this.deps.log('warn', 'privacy.cards approval rejected', { op: expected.op, reason: res.error });
      throw new StatusError(res.error, 403);
    }
    const used = this.deps.usedApprovals();
    if (res.statement.id in used) {
      this.deps.log('warn', 'privacy.cards approval replay rejected', { op: expected.op, id: res.statement.id });
      throw new StatusError('this signed approval has already been used', 403);
    }
    // Consume BEFORE making any upstream call so retries/races cannot replay the same approval.
    this.deps.markUsed(res.statement.id, res.statement.expires);
    this.deps.log('info', 'privacy.cards approval verified', { op: expected.op, id: res.statement.id, device: res.device.id });
  }

  private validateCardId(raw: unknown): string {
    if (typeof raw !== 'string' || !CARD_ID_RE.test(raw)) throw new StatusError('cardId must be a valid card token', 400);
    return raw;
  }

  private validateMemo(raw: unknown, required: boolean): string | undefined {
    if (raw === undefined || raw === null) {
      if (required) throw new StatusError('memo is required', 400);
      return undefined;
    }
    if (typeof raw !== 'string' || !MEMO_RE.test(raw) || raw.trim() !== raw) {
      throw new StatusError('memo must be 1-80 trimmed printable ASCII characters', 400);
    }
    return raw;
  }

  private validateLimit(centsRaw: unknown, durRaw: unknown): { limitCents?: number; limitDuration?: CardDuration } {
    const hasCents = centsRaw !== undefined && centsRaw !== null;
    const hasDur = durRaw !== undefined && durRaw !== null;
    if (hasCents !== hasDur) throw new StatusError('spendLimit and spendLimitDuration must be provided together', 400);
    if (!hasCents) return {};
    if (typeof centsRaw !== 'number' || !Number.isInteger(centsRaw) || centsRaw < 0 || centsRaw > 9_999_999_999) {
      throw new StatusError('spendLimit must be a non-negative integer number of cents', 400);
    }
    if (typeof durRaw !== 'string' || !CARD_DURATIONS.includes(durRaw as CardDuration)) {
      throw new StatusError(`spendLimitDuration must be one of ${CARD_DURATIONS.join(', ')}`, 400);
    }
    return { limitCents: centsRaw, limitDuration: durRaw as CardDuration };
  }

  private browserLimitDollars(limitCents: number | undefined): number | undefined {
    if (limitCents === undefined) return undefined;
    if (limitCents % 100 !== 0) {
      throw new StatusError('Privacy browser-session mode only supports whole-dollar spend limits (multiples of 100 cents)', 400);
    }
    return Math.round(limitCents / 100);
  }

  async list(): Promise<{ cards: PrivacyCard[]; mode: PrivacyCardMode }> {
    const mode = this.mode();
    const all: PrivacyCard[] = [];
    if (mode === 'api') {
      let page = 1;
      for (let guard = 0; guard < 50; guard++) {
        const [status, text] = await this.apiReq('GET', `/v1/cards?page=${page}&page_size=100`);
        const parsed = this.checkHttp(status, text, 'privacy.cards.list');
        for (const r of listOf(parsed)) {
          const c = normalizeCard(r, mode);
          if (c.id) all.push(c);
        }
        const totalPages = num(obj(parsed)?.total_pages) ?? 1;
        if (page >= totalPages) break;
        page++;
      }
    } else {
      const [status, text] = await this.browserTry('GET', ['/api/v2/cards?cardStates=OPEN&cardStates=PAUSED&limit=100', '/api/v2/cards', '/api/v1/card', '/api/v1/cards']);
      const parsed = this.checkHttp(status, text, 'privacy.cards.list');
      for (const r of listOf(parsed)) {
        const c = normalizeCard(r, mode);
        if (c.id) all.push(c);
      }
    }
    return { cards: all, mode };
  }

  async funding(): Promise<{ funding: PrivacyFundingSource[]; mode: PrivacyCardMode }> {
    const mode = this.mode();
    const [status, text] =
      mode === 'api'
        ? await this.apiReq('GET', '/v1/fundingsource')
        : await this.browserTry('GET', ['/api/v2/funding', '/api/v1/fundingsource', '/api/v1/funding']);
    const parsed = this.checkHttp(status, text, 'privacy.cards.funding');
    const funding = listOf(parsed).map(normalizeFunding).filter((f) => !!f.id);
    return { funding, mode };
  }

  async create(cmd: Command): Promise<{ card: PrivacyCard; secret?: PrivacyCardSecret; mode: PrivacyCardMode }> {
    const memo = this.validateMemo(cmd.memo, true)!;
    if (typeof cmd.type !== 'string' || !CARD_TYPES.includes(cmd.type as CardType)) {
      throw new StatusError(`type must be one of ${CARD_TYPES.join(', ')}`, 400);
    }
    const type = cmd.type as CardType;
    const { limitCents, limitDuration } = this.validateLimit(cmd.spendLimit, cmd.spendLimitDuration);
    const mode = this.mode();
    const browserDollars = mode === 'browser' ? this.browserLimitDollars(limitCents) : undefined;
    let funding: string | undefined;
    if (cmd.fundingToken !== undefined && cmd.fundingToken !== null) {
      if (typeof cmd.fundingToken !== 'string' || !CARD_ID_RE.test(cmd.fundingToken)) {
        throw new StatusError('fundingToken must be a valid funding source id', 400);
      }
      funding = cmd.fundingToken;
    }

    const expected: CardPayload = { account: this.deps.accountId, op: 'create', memo, type };
    if (limitCents !== undefined) expected.limitCents = limitCents;
    if (limitDuration !== undefined) expected.limitDuration = limitDuration;
    if (funding !== undefined) expected.funding = funding;
    await this.authorize(cmd.approval, expected);

    let parsed: unknown;
    if (mode === 'api') {
      const body: Record<string, unknown> = { type, memo };
      if (limitCents !== undefined) {
        body.spend_limit = limitCents;
        body.spend_limit_duration = limitDuration;
      }
      if (funding) body.funding_token = funding;
      const [status, text] = await this.apiReq('POST', '/v1/cards', body);
      parsed = this.checkHttp(status, text, 'privacy.cards.create');
    } else {
      // Privacy's live web app creates via POST /api/v2/cards with { type, memo } only (additional fields fail 400
      // "Invalid options for card creation"), then applies spend limit / funding via PATCH /api/v2/cards/:id.
      const v2Res = await this.deps.browserReq('POST', '/api/v2/cards', { type, memo });
      if (v2Res[0] !== 404 && v2Res[0] !== 405) {
        parsed = this.checkHttp(v2Res[0], v2Res[1], 'privacy.cards.create');
        const createdRaw = cardObjectOf(parsed);
        const createdId = createdRaw ? normalizeCard(createdRaw, mode).id : '';
        if (createdId && browserDollars !== undefined && limitDuration) {
          const [ls, lt] = await this.deps.browserReq('PATCH', `/api/v2/cards/${encodeURIComponent(createdId)}`, {
            spendLimit: browserDollars,
            spendLimitDuration: limitDuration,
          });
          parsed = this.checkHttp(ls, lt, 'privacy.cards.create (set spend limit)');
        }
        if (createdId && funding) {
          const [fs, ft] = await this.deps.browserReq('GET', '/api/v2/funding');
          if (fs >= 200 && fs <= 299) {
            const match = listOf(parseJson(ft, 'privacy.cards.funding')).find(
              (f) =>
                str(f.fundingSourceUuid) === funding ||
                str(f.uuid) === funding ||
                str(f.token) === funding ||
                String(f.bankAccountID ?? '') === funding,
            );
            const bankAccountID = match?.bankAccountID;
            if (bankAccountID !== undefined && bankAccountID !== null) {
              const [ps, pt] = await this.deps.browserReq('PATCH', `/api/v2/cards/${encodeURIComponent(createdId)}`, { bankAccountID });
              parsed = this.checkHttp(ps, pt, 'privacy.cards.create (set funding)');
            }
          }
        }
      } else {
        const legacyBody: Record<string, unknown> = { type, memo };
        if (browserDollars !== undefined) {
          legacyBody.spendLimit = browserDollars;
          legacyBody.spendLimitDuration = limitDuration;
        }
        if (funding) legacyBody.fundingAccountUuid = funding;
        const [status, text] = await this.browserTry('POST', ['/api/v1/card', '/api/v1/cards'], legacyBody);
        parsed = this.checkHttp(status, text, 'privacy.cards.create');
      }
    }

    const raw = cardObjectOf(parsed);
    if (!raw) throw new StatusError('privacy.cards.create: unexpected response shape', 502);
    const card = normalizeCard(raw, mode);
    const secret = extractSecret(raw, card.id) ?? undefined;
    this.deps.emitChanged({ op: 'create', cardId: card.id, memo: card.memo });
    return secret ? { card, secret, mode } : { card, mode };
  }

  async update(cmd: Command): Promise<{ card: PrivacyCard; mode: PrivacyCardMode }> {
    const cardId = this.validateCardId(cmd.cardId);
    const memo = this.validateMemo(cmd.memo, false);
    const { limitCents, limitDuration } = this.validateLimit(cmd.spendLimit, cmd.spendLimitDuration);
    if (memo === undefined && limitCents === undefined) {
      throw new StatusError('update requires at least memo or spendLimit+spendLimitDuration', 400);
    }
    const mode = this.mode();
    const browserDollars = mode === 'browser' ? this.browserLimitDollars(limitCents) : undefined;

    const expected: CardPayload = { account: this.deps.accountId, op: 'update', cardId };
    if (memo !== undefined) expected.memo = memo;
    if (limitCents !== undefined) expected.limitCents = limitCents;
    if (limitDuration !== undefined) expected.limitDuration = limitDuration;
    await this.authorize(cmd.approval, expected);

    let parsed: unknown;
    if (mode === 'api') {
      const body: Record<string, unknown> = { card_token: cardId };
      if (memo !== undefined) body.memo = memo;
      if (limitCents !== undefined) {
        body.spend_limit = limitCents;
        body.spend_limit_duration = limitDuration;
      }
      const [status, text] = await this.apiReq('PUT', '/v1/cards', body);
      parsed = this.checkHttp(status, text, 'privacy.cards.update');
    } else {
      const v2Body: Record<string, unknown> = {};
      if (memo !== undefined) v2Body.memo = memo;
      if (browserDollars !== undefined) {
        v2Body.spendLimit = browserDollars;
        v2Body.spendLimitDuration = limitDuration;
      }
      const v2Res = await this.deps.browserReq('PATCH', `/api/v2/cards/${encodeURIComponent(cardId)}`, v2Body);
      if (v2Res[0] !== 404 && v2Res[0] !== 405) {
        parsed = this.checkHttp(v2Res[0], v2Res[1], 'privacy.cards.update');
      } else {
        const legacyBody: Record<string, unknown> = { cardUuid: cardId, card_token: cardId, ...v2Body };
        const [status, text] = await this.browserTryReqs(
          [
            ['PUT', `/api/v2/cards/${encodeURIComponent(cardId)}`],
            ['PUT', '/api/v2/cards'],
            ['PUT', '/api/v1/card'],
            ['PUT', '/api/v1/cards'],
          ],
          legacyBody,
        );
        parsed = this.checkHttp(status, text, 'privacy.cards.update');
      }
    }

    const raw = cardObjectOf(parsed);
    if (!raw) throw new StatusError('privacy.cards.update: unexpected response shape', 502);
    const card = normalizeCard(raw, mode);
    this.deps.emitChanged({ op: 'update', cardId: card.id || cardId, memo: card.memo });
    return { card, mode };
  }

  async setState(cmd: Command): Promise<{ card: PrivacyCard; mode: PrivacyCardMode }> {
    const cardId = this.validateCardId(cmd.cardId);
    if (cmd.state !== 'OPEN' && cmd.state !== 'PAUSED') {
      throw new StatusError('state must be OPEN or PAUSED', 400);
    }
    const op = cmd.state === 'PAUSED' ? 'pause' : 'resume';
    await this.authorize(cmd.approval, { account: this.deps.accountId, op, cardId });

    const mode = this.mode();
    const [status, text] =
      mode === 'api'
        ? await this.apiReq('PUT', '/v1/cards', { card_token: cardId, state: cmd.state })
        : await (async (): Promise<[number, string]> => {
            const v2State = await this.deps.browserReq('PATCH', `/api/v2/cards/${encodeURIComponent(cardId)}/state`, { state: cmd.state });
            if (v2State[0] !== 404 && v2State[0] !== 405) return v2State;
            return this.browserTryReqs(
              [
                ['PATCH', `/api/v2/cards/${encodeURIComponent(cardId)}`],
                ['PUT', `/api/v2/cards/${encodeURIComponent(cardId)}`],
                ['PUT', '/api/v2/cards'],
                ['PUT', '/api/v1/card'],
                ['PUT', '/api/v1/cards'],
              ],
              { cardUuid: cardId, card_token: cardId, state: cmd.state },
            );
          })();
    const parsed = this.checkHttp(status, text, 'privacy.cards.state');
    const raw = cardObjectOf(parsed);
    if (!raw) throw new StatusError('privacy.cards.state: unexpected response shape', 502);
    const card = normalizeCard(raw, mode);
    this.deps.emitChanged({ op, cardId: card.id || cardId, memo: card.memo });
    return { card, mode };
  }

  async close(cmd: Command): Promise<{ card: PrivacyCard; mode: PrivacyCardMode }> {
    const cardId = this.validateCardId(cmd.cardId);
    await this.authorize(cmd.approval, { account: this.deps.accountId, op: 'close', cardId });

    const mode = this.mode();
    const [status, text] =
      mode === 'api'
        ? await this.apiReq('PUT', '/v1/cards', { card_token: cardId, state: 'CLOSED' })
        : await (async (): Promise<[number, string]> => {
            const v2State = await this.deps.browserReq('PATCH', `/api/v2/cards/${encodeURIComponent(cardId)}/state`, { state: 'CLOSED' });
            if (v2State[0] !== 404 && v2State[0] !== 405) return v2State;
            return this.browserTryReqs(
              [
                ['PATCH', `/api/v2/cards/${encodeURIComponent(cardId)}`],
                ['PUT', `/api/v2/cards/${encodeURIComponent(cardId)}`],
                ['PUT', '/api/v2/cards'],
                ['PUT', '/api/v1/card'],
                ['PUT', '/api/v1/cards'],
              ],
              { cardUuid: cardId, card_token: cardId, state: 'CLOSED' },
            );
          })();
    const parsed = this.checkHttp(status, text, 'privacy.cards.close');
    const raw = cardObjectOf(parsed);
    if (!raw) throw new StatusError('privacy.cards.close: unexpected response shape', 502);
    const card = normalizeCard(raw, mode);
    this.deps.emitChanged({ op: 'close', cardId: card.id || cardId, memo: card.memo });
    return { card, mode };
  }

  /**
   * Authorizes `privacy.cards.reveal` with either a direct `dither-card-v1` (`op: reveal`) approval OR a
   * manager-brokered `dither-fillcard-v1` approval bound to this Privacy account and cardId.
   */
  private async authorizeReveal(approval: unknown, cardId: string): Promise<void> {
    const signed = approval as Partial<SignedCardApproval> | undefined;
    if (signed && typeof signed.payload === 'string' && signed.payload.startsWith('dither-fillcard-v1\n')) {
      const now = this.deps.now?.() ?? Date.now();
      const devices = await this.deps.approverKeys();
      const res = await verifyFillCardApproval(signed, devices, { cardAccount: this.deps.accountId, cardId }, now);
      if (!res.ok) {
        this.deps.log('warn', 'privacy.cards fillcard approval rejected', { reason: res.error });
        throw new StatusError(res.error, 403);
      }
      const used = this.deps.usedApprovals();
      if (res.statement.id in used) {
        this.deps.log('warn', 'privacy.cards fillcard approval replay rejected', { id: res.statement.id });
        throw new StatusError('this signed approval has already been used', 403);
      }
      this.deps.markUsed(res.statement.id, res.statement.expires);
      this.deps.log('info', 'privacy.cards fillcard approval verified', { id: res.statement.id, device: res.device.id });
      return;
    }
    await this.authorize(approval, { account: this.deps.accountId, op: 'reveal', cardId });
  }

  async reveal(cmd: Command): Promise<{ secret: PrivacyCardSecret; mode: PrivacyCardMode }> {
    const cardId = this.validateCardId(cmd.cardId);
    await this.authorizeReveal(cmd.approval, cardId);

    const mode = this.mode();
    let raw: Record<string, unknown> | null = null;
    if (mode === 'api') {
      const [status, text] = await this.apiReq('GET', `/v1/cards?card_token=${encodeURIComponent(cardId)}`);
      const parsed = this.checkHttp(status, text, 'privacy.cards.reveal');
      const items = listOf(parsed);
      raw = items.find((r) => normalizeCard(r, mode).id === cardId) ?? items[0] ?? cardObjectOf(parsed);
    } else {
      const [status, text] = await this.browserTry('GET', [
        `/api/v2/cards/${encodeURIComponent(cardId)}`,
        `/api/v1/card/${encodeURIComponent(cardId)}`,
        `/api/v1/cards/${encodeURIComponent(cardId)}`,
      ]);
      if (status >= 200 && status <= 299) {
        raw = cardObjectOf(parseJson(text, 'privacy.cards.reveal'));
      } else if (status === 404) {
        const [ls, lt] = await this.browserTry('GET', ['/api/v2/cards?cardStates=OPEN&cardStates=PAUSED&limit=100', '/api/v2/cards', '/api/v1/card', '/api/v1/cards']);
        const parsed = this.checkHttp(ls, lt, 'privacy.cards.reveal');
        raw = listOf(parsed).find((r) => normalizeCard(r, mode).id === cardId) ?? null;
      } else {
        this.checkHttp(status, text, 'privacy.cards.reveal');
      }
    }
    const secret = raw ? extractSecret(raw, cardId) : null;
    if (!secret) throw new StatusError('Privacy did not return PAN/CVV/expiry for that card', 502);
    return { secret, mode };
  }

  handle(cmd: Command): Promise<unknown> | undefined {
    switch (cmd.t) {
      case 'privacy.cards.list':
        return this.list();
      case 'privacy.cards.funding':
        return this.funding();
      case 'privacy.cards.create':
        return this.create(cmd);
      case 'privacy.cards.update':
        return this.update(cmd);
      case 'privacy.cards.state':
        return this.setState(cmd);
      case 'privacy.cards.close':
        return this.close(cmd);
      case 'privacy.cards.reveal':
        return this.reveal(cmd);
      default:
        return undefined;
    }
  }
}

/** Prunes used approval IDs that expired more than 7 days ago and records the newly consumed one. */
export function recordUsedApproval(used: Record<string, number>, id: string, expires: number, now = Date.now()): Record<string, number> {
  const next: Record<string, number> = {};
  for (const [k, exp] of Object.entries(used)) {
    if (exp + REPLAY_KEEP_MS > now) next[k] = exp;
  }
  next[id] = expires;
  return next;
}
