/**
 * Approvals (docs/approver.md "Approvals"): the bytes an approver device signs, the request a device is shown, and the
 * checks on both. The statement's format is dither-chat's contract (its docs/approvals.md, "The statement"), and the
 * hub and its CLI verify the very same bytes, so this follows dither-chat's packages/approvals/src/statement.ts byte
 * for byte. No I/O: the manager, the desk signer and the tests use it.
 */
import { createHash } from 'node:crypto';

export const STATEMENT_V1 = 'dither-approval-v1';
/** What the identity key signs in the `keys` frame, before deviceId, kind and the approval key. */
export const KEY_STATEMENT_V1 = 'dither-approver-key-v1';
export const DEVICE_KINDS = ['phone', 'desk'] as const;
export type DeviceKind = (typeof DEVICE_KINDS)[number];

/** The asker's part of the statement. */
export interface Ask {
  id: string;
  kind: string;
  asker: string;
  created: number;
  expires: number;
  payloadSha256: string;
  displaySha256: string;
}

/** The device's part. */
export interface Answer {
  action: string;
  messageSha256: string;
  device: string;
  signed: number;
}

export type Statement = Ask & Answer;

export interface Action {
  id: string;
  label: string;
  needs: 'signed' | 'any';
}

/** Optional redacted PNG preview attached to visual approvals (verified against `shot-sha256` in payload). */
export interface DisplayImage {
  mime: 'image/png';
  base64: string;
}

/** What a device shows, and checks against the ask's hashes. */
export interface Display {
  kind: string;
  asker: string;
  title: string;
  body: string;
  payload: string;
  urgency: 'high' | 'normal' | 'low';
  actions: Action[];
  image?: DisplayImage;
}

export const MAX_IMAGE_BASE64 = 700_000;

export const ID_RE = /^apv_[A-Za-z0-9_-]{22}$/;
export const NAME_RE = /^[a-z0-9-]{1,32}$/;
export const DEVICE_RE = /^dev_[A-Za-z0-9_-]{1,64}$/;
const HEX64 = /^[0-9a-f]{64}$/;
const MS = /^(0|[1-9][0-9]{0,15})$/;
export const MAX_TITLE = 200;
export const MAX_BODY = 32 * 1024;
export const MAX_PAYLOAD = 4 * 1024;
export const MAX_MESSAGE = 1000;
export const MAX_ACTIONS = 8;

export const sha256hex = (b: string | Uint8Array) => createHash('sha256').update(b).digest('hex');
export const b64u = (b: Uint8Array | string) => Buffer.from(b).toString('base64url');
export const fromB64u = (s: string) => new Uint8Array(Buffer.from(s, 'base64url'));

/** A title as it is kept and hashed: one line, no control characters, at most 200 characters. */
export const cleanTitle = (t: string) => t.replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, MAX_TITLE);
/** display-sha256: what the device showed, title and body. */
export const displayHash = (title: string, body: string) => sha256hex(`${title}\n\n${body}`);
/** message-sha256: of the message's UTF-8, of "" when there is none. */
export const messageHash = (message: string | null | undefined) => sha256hex(message ?? '');

const lines = (ls: string[]) => ls.map((l) => `${l}\n`).join('');

export function askText(a: Ask): string {
  return lines([STATEMENT_V1, `id ${a.id}`, `kind ${a.kind}`, `asker ${a.asker}`, `created ${a.created}`, `expires ${a.expires}`, `payload-sha256 ${a.payloadSha256}`, `display-sha256 ${a.displaySha256}`]);
}

export function answerText(a: Answer): string {
  return lines([`action ${a.action}`, `message-sha256 ${a.messageSha256}`, `device ${a.device}`, `signed ${a.signed}`]);
}

export const statementText = (s: Statement) => askText(s) + answerText(s);

const ASK_KEYS = ['id', 'kind', 'asker', 'created', 'expires', 'payload-sha256', 'display-sha256'];
const ANSWER_KEYS = ['action', 'message-sha256', 'device', 'signed'];

function fields(text: string, keys: string[]): Record<string, string> | string {
  if (!text.endsWith('\n')) return 'it ends with a newline';
  const ls = text.slice(0, -1).split('\n');
  if (ls[0] !== STATEMENT_V1) return `not a ${STATEMENT_V1} statement`;
  if (ls.length !== keys.length + 1) return `it has exactly ${keys.length} fields`;
  const v: Record<string, string> = {};
  for (let i = 0; i < keys.length; i++) {
    const line = ls[i + 1]!;
    const sp = line.indexOf(' ');
    if (sp < 0 || line.slice(0, sp) !== keys[i]) return `field ${i + 1} should be ${keys[i]}`;
    v[keys[i]!] = line.slice(sp + 1);
  }
  if (!ID_RE.test(v.id!)) return 'a bad id';
  // Any well-formed kind: the hub may add kinds (the contract grows by adding), and it checks its own.
  if (!NAME_RE.test(v.kind!)) return 'a bad kind';
  if (!NAME_RE.test(v.asker!)) return 'a bad asker';
  for (const k of ['payload-sha256', 'display-sha256', 'message-sha256']) if (k in v && !HEX64.test(v[k]!)) return `a bad ${k}`;
  for (const k of ['created', 'expires', 'signed']) if (k in v && !MS.test(v[k]!)) return `a bad ${k}`;
  if ('action' in v && !NAME_RE.test(v.action!)) return 'a bad action';
  if ('device' in v && !DEVICE_RE.test(v.device!)) return 'a bad device';
  return v;
}

const askOf = (v: Record<string, string>): Ask => ({ id: v.id!, kind: v.kind!, asker: v.asker!, created: Number(v.created), expires: Number(v.expires), payloadSha256: v['payload-sha256']!, displaySha256: v['display-sha256']! });

/** The asker's eight lines, or why they aren't. Canonical only: one text per ask, so nothing can hide in the bytes. */
export function parseAsk(text: string): Ask | string {
  const v = fields(text, ASK_KEYS);
  if (typeof v === 'string') return `the ask: ${v}`;
  const a = askOf(v);
  return askText(a) === text ? a : 'the ask is not in canonical form';
}

/** A whole statement (ask and answer), or why it isn't one. */
export function parseStatement(text: string): Statement | string {
  const v = fields(text, [...ASK_KEYS, ...ANSWER_KEYS]);
  if (typeof v === 'string') return v;
  const s: Statement = { ...askOf(v), action: v.action!, messageSha256: v['message-sha256']!, device: v.device!, signed: Number(v.signed) };
  return statementText(s) === text ? s : 'not in canonical form';
}

const URGENCIES = ['high', 'normal', 'low'];
const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);

/** `display` as a device may show it: well formed, actions with deny among them (deny never needs a signature). */
export function parseDisplay(v: unknown): Display | string {
  if (!isObj(v)) return 'display is an object';
  const { kind, asker, title, body, payload, urgency, actions } = v;
  if (typeof kind !== 'string' || !NAME_RE.test(kind)) return 'display.kind';
  if (typeof asker !== 'string' || !NAME_RE.test(asker)) return 'display.asker';
  if (typeof title !== 'string' || !title || cleanTitle(title) !== title) return 'display.title: one line, at most 200 characters';
  if (typeof body !== 'string' || Buffer.byteLength(body) > MAX_BODY) return 'display.body: text, at most 32 KiB';
  if (typeof payload !== 'string' || payload.length > MAX_PAYLOAD || !/^[\x20-\x7e\n]*$/.test(payload)) return 'display.payload: printable ASCII, at most 4 KiB';
  if (urgency !== undefined && !URGENCIES.includes(urgency as string)) return 'display.urgency: high, normal or low';
  if (!Array.isArray(actions) || !actions.length || actions.length > MAX_ACTIONS) return `display.actions: 1 to ${MAX_ACTIONS}`;
  const out: Action[] = [];
  for (const a of actions) {
    if (!isObj(a) || typeof a.id !== 'string' || !NAME_RE.test(a.id)) return 'an action has an id like approve';
    if (out.some((x) => x.id === a.id)) return `action ${a.id} twice`;
    if (a.needs !== 'signed' && a.needs !== 'any') return `action ${a.id}: needs is signed or any`;
    if (a.label !== undefined && (typeof a.label !== 'string' || a.label.length > 100 || /[\u0000-\u001f\u007f]/.test(a.label))) return `action ${a.id}: a label is one line, at most 100 characters`;
    out.push({ id: a.id, label: (a.label as string | undefined) || a.id, needs: a.needs });
  }
  const deny = out.find((a) => a.id === 'deny');
  if (!deny) return 'the actions include deny';
  if (deny.needs !== 'any') return 'deny never needs a signature';
  let image: DisplayImage | undefined;
  if (v.image !== undefined) {
    if (!isObj(v.image) || v.image.mime !== 'image/png' || typeof v.image.base64 !== 'string' || !v.image.base64 || v.image.base64.length > MAX_IMAGE_BASE64 || !/^[A-Za-z0-9+/=]+$/.test(v.image.base64)) {
      return 'display.image: { mime: "image/png", base64 } up to ~512 KiB';
    }
    image = { mime: 'image/png', base64: v.image.base64 };
  }
  return { kind, asker, title, body, payload, urgency: (urgency as Display['urgency'] | undefined) ?? 'normal', actions: out, ...(image ? { image } : {}) };
}

/**
 * The checks a device runs before it shows a request (and the manager before it sends one): the ask parses, is for
 * this id, its hashes are of the display's payload and title and body, its kind and asker are the display's, and it has
 * not expired. The ask and display, or why not.
 */
export function checkRequest(r: { id?: unknown; ask?: unknown; display?: unknown }, now = Date.now()): { ask: Ask; display: Display } | string {
  if (typeof r.ask !== 'string' || r.ask.length > 1000) return 'ask is the statement’s eight asker lines';
  const ask = parseAsk(r.ask);
  if (typeof ask === 'string') return ask;
  if (r.id !== undefined && r.id !== ask.id) return 'the ask is for another request';
  const display = parseDisplay(r.display);
  if (typeof display === 'string') return display;
  if (sha256hex(display.payload) !== ask.payloadSha256) return 'payload-sha256 is not the payload’s';
  if (displayHash(display.title, display.body) !== ask.displaySha256) return 'display-sha256 is not the title’s and body’s';
  if (display.kind !== ask.kind || display.asker !== ask.asker) return 'the ask’s kind and asker are not the display’s';
  if (ask.expires <= now) return 'it has expired';
  return { ask, display };
}

// ------------------------------------------------------------------ signatures

/** A DER ECDSA signature as WebCrypto's raw r‖s (64 bytes for P-256), or null when it isn't one. */
export function rawSignature(der: Uint8Array): Uint8Array | null {
  if (der.length < 8 || der[0] !== 0x30 || der[1] !== der.length - 2) return null;
  let i = 2;
  const int = (): Uint8Array | null => {
    if (der[i] !== 0x02) return null;
    const len = der[i + 1]!;
    if (len < 1 || len > 33 || i + 2 + len > der.length) return null;
    let v = der.subarray(i + 2, i + 2 + len);
    i += 2 + len;
    while (v.length > 32 && v[0] === 0) v = v.subarray(1);
    if (v.length > 32) return null;
    const out = new Uint8Array(32);
    out.set(v, 32 - v.length);
    return out;
  };
  const r = int();
  const s = int();
  if (!r || !s || i !== der.length) return null;
  const out = new Uint8Array(64);
  out.set(r);
  out.set(s, 32);
  return out;
}

/** A raw r‖s signature as DER (what devices send and trailers carry). */
export function derSignature(raw: Uint8Array): Uint8Array {
  const int = (b: Uint8Array) => {
    let v = b;
    while (v.length > 1 && v[0] === 0 && !(v[1]! & 0x80)) v = v.subarray(1);
    if (v[0]! & 0x80) v = Uint8Array.of(0, ...v);
    return Uint8Array.of(0x02, v.length, ...v);
  };
  const r = int(raw.subarray(0, 32));
  const s = int(raw.subarray(32, 64));
  return Uint8Array.of(0x30, r.length + s.length, ...r, ...s);
}

/** SHA-256 of an SPKI's bytes, the first 8 as colon-joined hex: the fingerprint a device shows. */
export const fingerprint = (spkiB64: string) => sha256hex(Buffer.from(spkiB64, 'base64')).slice(0, 16).match(/../g)!.join(':');

export async function importKey(spkiB64: string): Promise<CryptoKey> {
  return crypto.subtle.importKey('spki', Buffer.from(spkiB64, 'base64'), { name: 'ECDSA', namedCurve: 'P-256' }, false, ['verify']);
}

/** Whether `signature` (base64url DER) is the key's over `text`. */
export async function verifySignature(spkiB64: string, text: string, signature: string): Promise<boolean> {
  try {
    const raw = rawSignature(fromB64u(signature));
    if (!raw) return false;
    return await crypto.subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, await importKey(spkiB64), raw as BufferSource, new TextEncoder().encode(text) as BufferSource);
  } catch {
    return false;
  }
}

/** `text` signed with a P-256 private key: base64url DER, as devices send it. */
export async function signText(key: CryptoKey, text: string): Promise<string> {
  return b64u(derSignature(new Uint8Array(await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, key, new TextEncoder().encode(text) as BufferSource))));
}

/** What the identity key signs in the `keys` frame. */
export const keyStatement = (deviceId: string, kind: string, approval: string) => `${KEY_STATEMENT_V1}\n${deviceId}\n${kind}\n${approval}`;

// ------------------------------------------------------------------ payloads

const FORMAT_RE = /^dither-[a-z]+-v[0-9]+$/;

export interface Payload {
  format: string;
  fields: [string, string][];
}

export function payloadText(p: Payload): string {
  return lines([p.format, ...p.fields.map(([k, v]) => `${k} ${v}`)]);
}

export function parsePayload(text: string): Payload | string {
  if (!text) return 'empty payload';
  if (text.length > MAX_PAYLOAD) return `payload is over ${MAX_PAYLOAD} bytes`;
  if (!/^[\x20-\x7e\n]+$/.test(text)) return 'payload is not printable ASCII';
  if (!text.endsWith('\n')) return 'payload ends with a newline';
  const ls = text.slice(0, -1).split('\n');
  if (!FORMAT_RE.test(ls[0]!)) return 'payload starts with its format (e.g. dither-card-v1)';
  const fields: [string, string][] = [];
  for (let i = 1; i < ls.length; i++) {
    const line = ls[i]!;
    const sp = line.indexOf(' ');
    const k = sp > 0 ? line.slice(0, sp) : '';
    const v = sp > 0 ? line.slice(sp + 1) : '';
    if (!k || !NAME_RE.test(k) || !v) return `payload line ${i + 1} is not "key value"`;
    fields.push([k, v]);
  }
  return { format: ls[0]!, fields };
}

const one = (p: Payload, k: string) => p.fields.find(([x]) => x === k)?.[1] ?? null;

export type CardOp = 'create' | 'update' | 'pause' | 'resume' | 'close' | 'reveal';
export const CARD_OPS: readonly CardOp[] = ['create', 'update', 'pause', 'resume', 'close', 'reveal'];
export type CardType = 'SINGLE_USE' | 'MERCHANT_LOCKED' | 'UNLOCKED';
export const CARD_TYPES: readonly CardType[] = ['SINGLE_USE', 'MERCHANT_LOCKED', 'UNLOCKED'];
export type CardDuration = 'TRANSACTION' | 'MONTHLY' | 'ANNUALLY' | 'FOREVER';
export const CARD_DURATIONS: readonly CardDuration[] = ['TRANSACTION', 'MONTHLY', 'ANNUALLY', 'FOREVER'];

const CARD_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const CENTS_RE = /^(0|[1-9][0-9]{0,9})$/;
const MEMO_RE = /^[\x20-\x7e]{1,80}$/;

export interface CardPayload {
  account: string;
  op: CardOp;
  cardId?: string;
  memo?: string;
  type?: CardType;
  limitCents?: number;
  limitDuration?: CardDuration;
  funding?: string;
}

export function cardPayload(c: CardPayload): string {
  const fields: [string, string][] = [
    ['account', c.account],
    ['op', c.op],
  ];
  if (c.cardId !== undefined) fields.push(['card-id', c.cardId]);
  if (c.memo !== undefined) fields.push(['memo', c.memo]);
  if (c.type !== undefined) fields.push(['type', c.type]);
  if (c.limitCents !== undefined) fields.push(['limit-cents', String(c.limitCents)]);
  if (c.limitDuration !== undefined) fields.push(['limit-duration', c.limitDuration]);
  if (c.funding !== undefined) fields.push(['funding', c.funding]);
  return payloadText({ format: 'dither-card-v1', fields });
}

export function readCard(p: Payload): CardPayload | string {
  if (p.format !== 'dither-card-v1') return 'not a dither-card-v1 payload';
  const order = ['account', 'op', 'card-id', 'memo', 'type', 'limit-cents', 'limit-duration', 'funding'];
  const seen = new Set<string>();
  let lastIdx = -1;
  for (const [k] of p.fields) {
    const idx = order.indexOf(k);
    if (idx < 0) return `a card payload has unknown field ${k}`;
    if (seen.has(k)) return `a card payload repeats ${k}`;
    if (idx < lastIdx) return 'a card payload is not in canonical field order';
    seen.add(k);
    lastIdx = idx;
  }
  const account = one(p, 'account');
  const op = one(p, 'op') as CardOp | null;
  const cardId = one(p, 'card-id') ?? undefined;
  const memo = one(p, 'memo') ?? undefined;
  const type = (one(p, 'type') as CardType | null) ?? undefined;
  const limitRaw = one(p, 'limit-cents');
  const limitDuration = (one(p, 'limit-duration') as CardDuration | null) ?? undefined;
  const funding = one(p, 'funding') ?? undefined;
  if (!account || !CARD_ID_RE.test(account)) return 'a card payload needs a valid account id';
  if (!op || !CARD_OPS.includes(op)) return `a card op is one of ${CARD_OPS.join(', ')}`;
  if (op === 'create' && cardId !== undefined) return 'create may not carry a card-id';
  if (op !== 'create' && (!cardId || !CARD_ID_RE.test(cardId))) return `${op} needs a valid card-id`;
  if (cardId !== undefined && !CARD_ID_RE.test(cardId)) return 'a bad card-id';
  if (op === 'create' && !memo) return 'create needs a memo';
  if (memo !== undefined && (!MEMO_RE.test(memo) || memo.trim() !== memo)) return 'memo is 1-80 trimmed printable ASCII characters';
  if (op === 'create' && !type) return 'create needs a card type';
  if (type !== undefined && !CARD_TYPES.includes(type)) return `card type is one of ${CARD_TYPES.join(', ')}`;
  if ((limitRaw !== null) !== (limitDuration !== undefined)) return 'limit-cents and limit-duration go together';
  let limitCents: number | undefined;
  if (limitRaw !== null) {
    if (!CENTS_RE.test(limitRaw)) return 'limit-cents is a non-negative integer';
    limitCents = Number(limitRaw);
  }
  if (limitDuration !== undefined && !CARD_DURATIONS.includes(limitDuration)) return `limit-duration is one of ${CARD_DURATIONS.join(', ')}`;
  if (funding !== undefined && !CARD_ID_RE.test(funding)) return 'a bad funding id';
  const out: CardPayload = { account, op };
  if (cardId !== undefined) out.cardId = cardId;
  if (memo !== undefined) out.memo = memo;
  if (type !== undefined) out.type = type;
  if (limitCents !== undefined) out.limitCents = limitCents;
  if (limitDuration !== undefined) out.limitDuration = limitDuration;
  if (funding !== undefined) out.funding = funding;
  return out;
}

export function formatCardLimit(limitCents: number, duration: CardDuration): string {
  const dollars = `$${(limitCents / 100).toFixed(2)}`;
  const per: Record<CardDuration, string> = { TRANSACTION: 'per transaction', MONTHLY: 'monthly', ANNUALLY: 'yearly', FOREVER: 'total' };
  return `${dollars} ${per[duration]}`;
}

export interface ApprovalDevice {
  id: string;
  kind: string;
  name: string;
  approvalKey: string;
}

export interface SignedApproval {
  statement: string;
  payload: string;
  signature: string;
}

export type CardVerifyResult =
  | { ok: true; statement: Statement; card: CardPayload; device: ApprovalDevice }
  | { ok: false; error: string };

/**
 * Cryptographically verifies a signed `card` approval against paired approver devices and the exact operation being
 * performed. Callers are still responsible for single-use replay tracking on `result.statement.id`.
 */
export async function verifyCardApproval(
  signed: Partial<SignedApproval> | null | undefined,
  devices: readonly ApprovalDevice[],
  expected: CardPayload,
  now = Date.now(),
): Promise<CardVerifyResult> {
  if (!signed || typeof signed.statement !== 'string' || typeof signed.payload !== 'string' || typeof signed.signature !== 'string') {
    return { ok: false, error: 'a signed card approval (statement, payload, signature) is required' };
  }
  if (!signed.statement || !signed.payload || !signed.signature) {
    return { ok: false, error: 'a signed card approval (statement, payload, signature) is required' };
  }
  const s = parseStatement(signed.statement);
  if (typeof s === 'string') return { ok: false, error: `invalid approval statement: ${s}` };
  if (s.kind !== 'card') return { ok: false, error: `approval kind is "${s.kind}", expected "card"` };
  if (s.action !== 'approve') return { ok: false, error: `approval action is "${s.action}", expected "approve"` };
  if (s.expires <= now) return { ok: false, error: 'approval has expired' };
  if (s.signed > now + 60_000) return { ok: false, error: 'approval signed timestamp is in the future' };
  if (s.signed < s.created - 60_000) return { ok: false, error: 'approval signed timestamp precedes created timestamp' };
  const dev = devices.find((d) => d.id === s.device && typeof d.approvalKey === 'string' && d.approvalKey.length > 0);
  if (!dev) return { ok: false, error: `approving device ${s.device} is not paired or has no approval key` };
  if (dev.kind !== 'phone') return { ok: false, error: 'card operations require a phone signature' };
  if (!(await verifySignature(dev.approvalKey, signed.statement, signed.signature))) {
    return { ok: false, error: 'approval signature verification failed' };
  }
  if (sha256hex(signed.payload) !== s.payloadSha256) {
    return { ok: false, error: 'approval payload does not match statement payload-sha256' };
  }
  const parsedPayload = parsePayload(signed.payload);
  if (typeof parsedPayload === 'string') return { ok: false, error: `invalid card payload: ${parsedPayload}` };
  const card = readCard(parsedPayload);
  if (typeof card === 'string') return { ok: false, error: `invalid card payload: ${card}` };
  const expectedText = cardPayload(expected);
  if (signed.payload !== expectedText) {
    return { ok: false, error: 'signed approval payload does not match the requested card operation' };
  }
  return { ok: true, statement: s, card, device: dev };
}

// ------------------------------------------------------------------ capability leases (dither-lease-v1)

export const LEASE_TTL_MIN = 10;
export const LEASE_TTL_MAX = 86_400;
export const LEASE_MAX_USES = 1000;
export const LEASE_MAX_OPS = 32;

const APP_ID_RE = /^app_[A-Za-z0-9_-]{1,64}$/;
const IFACE_RE = /^[a-z][a-z0-9._-]{0,63}$/;
const OP_RE = /^[a-z][a-z0-9._-]{1,63}$/;
const POS_INT_RE = /^[1-9][0-9]{0,6}$/;
const URL_PREFIX_RE = /^https?:\/\/[\x21-\x7e]{1,256}$/;

export interface LeasePayload {
  app: string;
  account: string;
  interface: string;
  /** Distinct operation names sorted lexicographically. */
  ops: string[];
  ttlSec: number;
  maxUses?: number;
  urlPrefix?: string;
  maxCents?: number;
}

/** Canonicalizes a lease payload into `dither-lease-v1` lines (ops sorted & deduplicated). */
export function leasePayload(l: LeasePayload): string {
  const ops = [...new Set(l.ops)].sort();
  const fields: [string, string][] = [
    ['app', l.app],
    ['account', l.account],
    ['interface', l.interface],
    ['ops', ops.join(',')],
    ['ttl-sec', String(l.ttlSec)],
  ];
  if (l.maxUses !== undefined) fields.push(['max-uses', String(l.maxUses)]);
  if (l.urlPrefix !== undefined) fields.push(['url-prefix', l.urlPrefix]);
  if (l.maxCents !== undefined) fields.push(['max-cents', String(l.maxCents)]);
  return payloadText({ format: 'dither-lease-v1', fields });
}

export function readLease(p: Payload): LeasePayload | string {
  if (p.format !== 'dither-lease-v1') return 'not a dither-lease-v1 payload';
  const order = ['app', 'account', 'interface', 'ops', 'ttl-sec', 'max-uses', 'url-prefix', 'max-cents'];
  const seen = new Set<string>();
  let lastIdx = -1;
  for (const [k] of p.fields) {
    const idx = order.indexOf(k);
    if (idx < 0) return `a lease payload has unknown field ${k}`;
    if (seen.has(k)) return `a lease payload repeats ${k}`;
    if (idx < lastIdx) return 'a lease payload is not in canonical field order';
    seen.add(k);
    lastIdx = idx;
  }
  const app = one(p, 'app');
  const account = one(p, 'account');
  const iface = one(p, 'interface');
  const opsRaw = one(p, 'ops');
  const ttlRaw = one(p, 'ttl-sec');
  const maxUsesRaw = one(p, 'max-uses');
  const urlPrefix = one(p, 'url-prefix') ?? undefined;
  const maxCentsRaw = one(p, 'max-cents');

  if (!app || !APP_ID_RE.test(app)) return 'a lease payload needs a valid app id';
  if (!account || !CARD_ID_RE.test(account)) return 'a lease payload needs a valid account id';
  if (!iface || !IFACE_RE.test(iface)) return 'a lease payload needs a valid interface name';
  if (!opsRaw) return 'a lease payload needs at least one op';
  const ops = opsRaw.split(',');
  if (ops.length < 1 || ops.length > LEASE_MAX_OPS) return `a lease payload has 1 to ${LEASE_MAX_OPS} ops`;
  for (let i = 0; i < ops.length; i++) {
    const op = ops[i]!;
    if (!OP_RE.test(op)) return `bad op "${op}" in lease payload`;
    if (i > 0 && ops[i - 1]! >= op) return 'lease ops must be unique and sorted';
  }
  if (!ttlRaw || !POS_INT_RE.test(ttlRaw)) return 'ttl-sec must be a positive integer';
  const ttlSec = Number(ttlRaw);
  if (ttlSec < LEASE_TTL_MIN || ttlSec > LEASE_TTL_MAX) return `ttl-sec must be between ${LEASE_TTL_MIN} and ${LEASE_TTL_MAX}`;

  let maxUses: number | undefined;
  if (maxUsesRaw !== null) {
    if (!POS_INT_RE.test(maxUsesRaw)) return 'max-uses must be a positive integer';
    maxUses = Number(maxUsesRaw);
    if (maxUses < 1 || maxUses > LEASE_MAX_USES) return `max-uses must be between 1 and ${LEASE_MAX_USES}`;
  }
  if (urlPrefix !== undefined) {
    if (!URL_PREFIX_RE.test(urlPrefix)) return 'url-prefix must be an http(s) URL without whitespace';
    try {
      const u = new URL(urlPrefix);
      if (u.protocol !== 'http:' && u.protocol !== 'https:') return 'url-prefix must be http(s)';
    } catch {
      return 'url-prefix is not a valid URL';
    }
  }
  let maxCents: number | undefined;
  if (maxCentsRaw !== null) {
    if (!CENTS_RE.test(maxCentsRaw)) return 'max-cents must be a non-negative integer';
    maxCents = Number(maxCentsRaw);
  }
  const out: LeasePayload = { app, account, interface: iface, ops, ttlSec };
  if (maxUses !== undefined) out.maxUses = maxUses;
  if (urlPrefix !== undefined) out.urlPrefix = urlPrefix;
  if (maxCents !== undefined) out.maxCents = maxCents;
  return out;
}

export function formatLeaseTtl(ttlSec: number): string {
  if (ttlSec < 60) return `${ttlSec}s`;
  if (ttlSec % 3600 === 0) return `${ttlSec / 3600}h`;
  if (ttlSec % 60 === 0) return `${ttlSec / 60}m`;
  const m = Math.floor(ttlSec / 60);
  const s = ttlSec % 60;
  return `${m}m ${s}s`;
}

export type LeaseVerifyResult =
  | { ok: true; statement: Statement; lease: LeasePayload; device: ApprovalDevice; expiresAt: number }
  | { ok: false; error: string };

/**
 * Cryptographically verifies a phone-signed `lease` approval (`dither-lease-v1`) against paired approver devices.
 * Callers must also enforce single-use replay tracking on `result.statement.id`.
 */
export async function verifyLeaseApproval(
  signed: Partial<SignedApproval> | null | undefined,
  devices: readonly ApprovalDevice[],
  expected?: { app?: string; account?: string },
  now = Date.now(),
): Promise<LeaseVerifyResult> {
  if (!signed || typeof signed.statement !== 'string' || typeof signed.payload !== 'string' || typeof signed.signature !== 'string') {
    return { ok: false, error: 'a signed lease approval (statement, payload, signature) is required' };
  }
  if (!signed.statement || !signed.payload || !signed.signature) {
    return { ok: false, error: 'a signed lease approval (statement, payload, signature) is required' };
  }
  const s = parseStatement(signed.statement);
  if (typeof s === 'string') return { ok: false, error: `invalid approval statement: ${s}` };
  if (s.kind !== 'lease') return { ok: false, error: `approval kind is "${s.kind}", expected "lease"` };
  if (s.action !== 'approve') return { ok: false, error: `approval action is "${s.action}", expected "approve"` };
  if (s.expires <= now) return { ok: false, error: 'approval has expired' };
  if (s.signed > now + 60_000) return { ok: false, error: 'approval signed timestamp is in the future' };
  if (s.signed < s.created - 60_000) return { ok: false, error: 'approval signed timestamp precedes created timestamp' };
  const dev = devices.find((d) => d.id === s.device && typeof d.approvalKey === 'string' && d.approvalKey.length > 0);
  if (!dev) return { ok: false, error: `approving device ${s.device} is not paired or has no approval key` };
  if (!(await verifySignature(dev.approvalKey, signed.statement, signed.signature))) {
    return { ok: false, error: 'approval signature verification failed' };
  }
  if (sha256hex(signed.payload) !== s.payloadSha256) {
    return { ok: false, error: 'approval payload does not match statement payload-sha256' };
  }
  const parsedPayload = parsePayload(signed.payload);
  if (typeof parsedPayload === 'string') return { ok: false, error: `invalid lease payload: ${parsedPayload}` };
  const lease = readLease(parsedPayload);
  if (typeof lease === 'string') return { ok: false, error: `invalid lease payload: ${lease}` };
  if (leasePayload(lease) !== signed.payload) {
    return { ok: false, error: 'lease payload is not in canonical form' };
  }
  if (expected?.app && lease.app !== expected.app) {
    return { ok: false, error: `lease is for app ${lease.app}, not ${expected.app}` };
  }
  if (expected?.account && lease.account !== expected.account) {
    return { ok: false, error: `lease is for account ${lease.account}, not ${expected.account}` };
  }
  const expiresAt = Math.min(s.signed + lease.ttlSec * 1000, now + lease.ttlSec * 1000);
  if (expiresAt <= now) {
    return { ok: false, error: 'lease TTL has already elapsed since it was signed' };
  }
  return { ok: true, statement: s, lease, device: dev, expiresAt };
}

// ------------------------------------------------------------------ secret-blind card fill (dither-fillcard-v1)

const URL_FULL_RE = /^https?:\/\/[\x21-\x7e]{1,512}$/;
const LAST_FOUR_RE = /^([0-9]{4}|unknown)$/;
const BUTTON_RE = /^[\x20-\x7e]{1,120}$/;

export interface FillCardPayload {
  app: string;
  browserAccount: string;
  url: string;
  cardAccount: string;
  cardId: string;
  lastFour: string;
}

export function fillCardPayload(f: FillCardPayload): string {
  return payloadText({
    format: 'dither-fillcard-v1',
    fields: [
      ['app', f.app],
      ['browser-account', f.browserAccount],
      ['url', f.url],
      ['card-account', f.cardAccount],
      ['card-id', f.cardId],
      ['last-four', f.lastFour],
    ],
  });
}

export function readFillCard(p: Payload): FillCardPayload | string {
  if (p.format !== 'dither-fillcard-v1') return 'not a dither-fillcard-v1 payload';
  const order = ['app', 'browser-account', 'url', 'card-account', 'card-id', 'last-four'];
  if (p.fields.length !== order.length || p.fields.some(([k], i) => k !== order[i])) {
    return `a fillcard payload has exact fields: ${order.join(', ')}`;
  }
  const app = one(p, 'app')!;
  const browserAccount = one(p, 'browser-account')!;
  const url = one(p, 'url')!;
  const cardAccount = one(p, 'card-account')!;
  const cardId = one(p, 'card-id')!;
  const lastFour = one(p, 'last-four')!;
  if (!APP_ID_RE.test(app)) return 'fillcard needs a valid app id';
  if (!CARD_ID_RE.test(browserAccount)) return 'fillcard needs a valid browser-account id';
  if (!URL_FULL_RE.test(url)) return 'fillcard needs a valid http(s) url';
  if (!CARD_ID_RE.test(cardAccount)) return 'fillcard needs a valid card-account id';
  if (!CARD_ID_RE.test(cardId)) return 'fillcard needs a valid card-id';
  if (!LAST_FOUR_RE.test(lastFour)) return 'fillcard last-four must be 4 digits or unknown';
  return { app, browserAccount, url, cardAccount, cardId, lastFour };
}

export type FillCardVerifyResult =
  | { ok: true; statement: Statement; fill: FillCardPayload; device: ApprovalDevice }
  | { ok: false; error: string };

export async function verifyFillCardApproval(
  signed: Partial<SignedApproval> | null | undefined,
  devices: readonly ApprovalDevice[],
  expected: Partial<FillCardPayload>,
  now = Date.now(),
): Promise<FillCardVerifyResult> {
  if (!signed || typeof signed.statement !== 'string' || typeof signed.payload !== 'string' || typeof signed.signature !== 'string' || !signed.statement || !signed.payload || !signed.signature) {
    return { ok: false, error: 'a signed fillcard approval (statement, payload, signature) is required' };
  }
  const s = parseStatement(signed.statement);
  if (typeof s === 'string') return { ok: false, error: `invalid approval statement: ${s}` };
  if (s.kind !== 'fillcard') return { ok: false, error: `approval kind is "${s.kind}", expected "fillcard"` };
  if (s.action !== 'approve') return { ok: false, error: `approval action is "${s.action}", expected "approve"` };
  if (s.expires <= now) return { ok: false, error: 'approval has expired' };
  if (s.signed > now + 60_000) return { ok: false, error: 'approval signed timestamp is in the future' };
  if (s.signed < s.created - 60_000) return { ok: false, error: 'approval signed timestamp precedes created timestamp' };
  const dev = devices.find((d) => d.id === s.device && typeof d.approvalKey === 'string' && d.approvalKey.length > 0);
  if (!dev) return { ok: false, error: `approving device ${s.device} is not paired or has no approval key` };
  if (dev.kind !== 'phone') return { ok: false, error: 'card operations require a phone signature' };
  if (!(await verifySignature(dev.approvalKey, signed.statement, signed.signature))) {
    return { ok: false, error: 'approval signature verification failed' };
  }
  if (sha256hex(signed.payload) !== s.payloadSha256) {
    return { ok: false, error: 'approval payload does not match statement payload-sha256' };
  }
  const parsed = parsePayload(signed.payload);
  if (typeof parsed === 'string') return { ok: false, error: `invalid fillcard payload: ${parsed}` };
  const fill = readFillCard(parsed);
  if (typeof fill === 'string') return { ok: false, error: `invalid fillcard payload: ${fill}` };
  if (fillCardPayload(fill) !== signed.payload) return { ok: false, error: 'fillcard payload is not in canonical form' };
  if (expected.app && fill.app !== expected.app) return { ok: false, error: 'fillcard approval app does not match' };
  if (expected.browserAccount && fill.browserAccount !== expected.browserAccount) return { ok: false, error: 'fillcard approval browser-account does not match' };
  if (expected.url && fill.url !== expected.url) return { ok: false, error: 'fillcard approval url does not match' };
  if (expected.cardAccount && fill.cardAccount !== expected.cardAccount) return { ok: false, error: 'fillcard approval card-account does not match' };
  if (expected.cardId && fill.cardId !== expected.cardId) return { ok: false, error: 'fillcard approval card-id does not match' };
  if (expected.lastFour && fill.lastFour !== expected.lastFour) return { ok: false, error: 'fillcard approval last-four does not match' };
  return { ok: true, statement: s, fill, device: dev };
}

// ------------------------------------------------------------------ visual browser press (dither-press-v1)

export interface PressPayload {
  app: string;
  account: string;
  url: string;
  button: string;
  shotSha256: string;
}

export function pressPayload(p: PressPayload): string {
  return payloadText({
    format: 'dither-press-v1',
    fields: [
      ['app', p.app],
      ['account', p.account],
      ['url', p.url],
      ['button', p.button],
      ['shot-sha256', p.shotSha256],
    ],
  });
}

export function readPress(p: Payload): PressPayload | string {
  if (p.format !== 'dither-press-v1') return 'not a dither-press-v1 payload';
  const order = ['app', 'account', 'url', 'button', 'shot-sha256'];
  if (p.fields.length !== order.length || p.fields.some(([k], i) => k !== order[i])) {
    return `a press payload has exact fields: ${order.join(', ')}`;
  }
  const app = one(p, 'app')!;
  const account = one(p, 'account')!;
  const url = one(p, 'url')!;
  const button = one(p, 'button')!;
  const shotSha256 = one(p, 'shot-sha256')!;
  if (!APP_ID_RE.test(app)) return 'press needs a valid app id';
  if (!CARD_ID_RE.test(account)) return 'press needs a valid account id';
  if (!URL_FULL_RE.test(url)) return 'press needs a valid http(s) url';
  if (!BUTTON_RE.test(button) || button.trim() !== button) return 'press button must be 1-120 trimmed printable ASCII characters';
  if (!HEX64.test(shotSha256)) return 'press shot-sha256 must be 64 lowercase hex characters';
  return { app, account, url, button, shotSha256 };
}

export type PressVerifyResult =
  | { ok: true; statement: Statement; press: PressPayload; device: ApprovalDevice }
  | { ok: false; error: string };

export async function verifyPressApproval(
  signed: Partial<SignedApproval> | null | undefined,
  devices: readonly ApprovalDevice[],
  expected: PressPayload,
  now = Date.now(),
): Promise<PressVerifyResult> {
  if (!signed || typeof signed.statement !== 'string' || typeof signed.payload !== 'string' || typeof signed.signature !== 'string' || !signed.statement || !signed.payload || !signed.signature) {
    return { ok: false, error: 'a signed press approval (statement, payload, signature) is required' };
  }
  const s = parseStatement(signed.statement);
  if (typeof s === 'string') return { ok: false, error: `invalid approval statement: ${s}` };
  if (s.kind !== 'press') return { ok: false, error: `approval kind is "${s.kind}", expected "press"` };
  if (s.action !== 'approve') return { ok: false, error: `approval action is "${s.action}", expected "approve"` };
  if (s.expires <= now) return { ok: false, error: 'approval has expired' };
  if (s.signed > now + 60_000) return { ok: false, error: 'approval signed timestamp is in the future' };
  if (s.signed < s.created - 60_000) return { ok: false, error: 'approval signed timestamp precedes created timestamp' };
  const dev = devices.find((d) => d.id === s.device && typeof d.approvalKey === 'string' && d.approvalKey.length > 0);
  if (!dev) return { ok: false, error: `approving device ${s.device} is not paired or has no approval key` };
  if (!(await verifySignature(dev.approvalKey, signed.statement, signed.signature))) {
    return { ok: false, error: 'approval signature verification failed' };
  }
  if (sha256hex(signed.payload) !== s.payloadSha256) {
    return { ok: false, error: 'approval payload does not match statement payload-sha256' };
  }
  const parsed = parsePayload(signed.payload);
  if (typeof parsed === 'string') return { ok: false, error: `invalid press payload: ${parsed}` };
  const press = readPress(parsed);
  if (typeof press === 'string') return { ok: false, error: `invalid press payload: ${press}` };
  if (signed.payload !== pressPayload(expected)) {
    return { ok: false, error: 'signed approval payload does not match the requested button press' };
  }
  return { ok: true, statement: s, press, device: dev };
}

// ------------------------------------------------------------------ secret-blind email code fill (dither-fillcode-v1)

const MAIL_MSG_ID_RE = /^[\x21-\x7e]{1,256}$/;
const MAIL_SENDER_RE = /^[\x21-\x7e]{1,254}$/;

export interface FillEmailCodePayload {
  app: string;
  browserAccount: string;
  url: string;
  mailAccount: string;
  messageId: string;
  sender: string;
}

export function fillEmailCodePayload(f: FillEmailCodePayload): string {
  return payloadText({
    format: 'dither-fillcode-v1',
    fields: [
      ['app', f.app],
      ['browser-account', f.browserAccount],
      ['url', f.url],
      ['mail-account', f.mailAccount],
      ['message-id', f.messageId],
      ['sender', f.sender],
    ],
  });
}

export function readFillEmailCode(p: Payload): FillEmailCodePayload | string {
  if (p.format !== 'dither-fillcode-v1') return 'not a dither-fillcode-v1 payload';
  const order = ['app', 'browser-account', 'url', 'mail-account', 'message-id', 'sender'];
  if (p.fields.length !== order.length || p.fields.some(([k], i) => k !== order[i])) {
    return `a fillcode payload has exact fields: ${order.join(', ')}`;
  }
  const app = one(p, 'app')!;
  const browserAccount = one(p, 'browser-account')!;
  const url = one(p, 'url')!;
  const mailAccount = one(p, 'mail-account')!;
  const messageId = one(p, 'message-id')!;
  const sender = one(p, 'sender')!;
  if (!APP_ID_RE.test(app)) return 'fillcode needs a valid app id';
  if (!CARD_ID_RE.test(browserAccount)) return 'fillcode needs a valid browser-account id';
  if (!URL_FULL_RE.test(url)) return 'fillcode needs a valid http(s) url';
  if (!CARD_ID_RE.test(mailAccount)) return 'fillcode needs a valid mail-account id';
  if (!MAIL_MSG_ID_RE.test(messageId)) return 'fillcode needs a valid message-id';
  if (!MAIL_SENDER_RE.test(sender)) return 'fillcode needs a valid sender';
  return { app, browserAccount, url, mailAccount, messageId, sender };
}

export type FillEmailCodeVerifyResult =
  | { ok: true; statement: Statement; fill: FillEmailCodePayload; device: ApprovalDevice }
  | { ok: false; error: string };

export async function verifyFillEmailCodeApproval(
  signed: Partial<SignedApproval> | null | undefined,
  devices: readonly ApprovalDevice[],
  expected: Partial<FillEmailCodePayload>,
  now = Date.now(),
): Promise<FillEmailCodeVerifyResult> {
  if (!signed || typeof signed.statement !== 'string' || typeof signed.payload !== 'string' || typeof signed.signature !== 'string' || !signed.statement || !signed.payload || !signed.signature) {
    return { ok: false, error: 'a signed fillcode approval (statement, payload, signature) is required' };
  }
  const s = parseStatement(signed.statement);
  if (typeof s === 'string') return { ok: false, error: `invalid approval statement: ${s}` };
  // Sent under `policy` so paired Android approvers accept the canonical `dither-fillcode-v1` payload without requiring an app update.
  if (s.kind !== 'policy') return { ok: false, error: `approval kind is "${s.kind}", expected "policy"` };
  if (s.action !== 'approve') return { ok: false, error: `approval action is "${s.action}", expected "approve"` };
  if (s.expires <= now) return { ok: false, error: 'approval has expired' };
  if (s.signed > now + 60_000) return { ok: false, error: 'approval signed timestamp is in the future' };
  if (s.signed < s.created - 60_000) return { ok: false, error: 'approval signed timestamp precedes created timestamp' };
  const dev = devices.find((d) => d.id === s.device && typeof d.approvalKey === 'string' && d.approvalKey.length > 0);
  if (!dev) return { ok: false, error: `approving device ${s.device} is not paired or has no approval key` };
  if (dev.kind !== 'phone') return { ok: false, error: 'email verification code fills require a phone signature' };
  if (!(await verifySignature(dev.approvalKey, signed.statement, signed.signature))) {
    return { ok: false, error: 'approval signature verification failed' };
  }
  if (sha256hex(signed.payload) !== s.payloadSha256) {
    return { ok: false, error: 'approval payload does not match statement payload-sha256' };
  }
  const parsed = parsePayload(signed.payload);
  if (typeof parsed === 'string') return { ok: false, error: `invalid fillcode payload: ${parsed}` };
  const fill = readFillEmailCode(parsed);
  if (typeof fill === 'string') return { ok: false, error: `invalid fillcode payload: ${fill}` };
  if (fillEmailCodePayload(fill) !== signed.payload) return { ok: false, error: 'fillcode payload is not in canonical form' };
  if (expected.app && fill.app !== expected.app) return { ok: false, error: 'fillcode approval app does not match' };
  if (expected.browserAccount && fill.browserAccount !== expected.browserAccount) return { ok: false, error: 'fillcode approval browser-account does not match' };
  if (expected.url && fill.url !== expected.url) return { ok: false, error: 'fillcode approval url does not match' };
  if (expected.mailAccount && fill.mailAccount !== expected.mailAccount) return { ok: false, error: 'fillcode approval mail-account does not match' };
  if (expected.messageId && fill.messageId !== expected.messageId) return { ok: false, error: 'fillcode approval message-id does not match' };
  if (expected.sender && fill.sender !== expected.sender) return { ok: false, error: 'fillcode approval sender does not match' };
  return { ok: true, statement: s, fill, device: dev };
}
