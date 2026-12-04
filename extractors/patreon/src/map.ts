/**
 * Patreon's answers as the chat protocol's facts (docs/patreon.md "How it maps"). Pure: every function takes what the
 * page's hook sent and gives facts, so the tests can feed it invented answers (test/fixtures.ts).
 *
 * patreon.com's own API speaks JSON:API: `{ data, included, meta, links }`, each resource `{ id, type, attributes,
 * relationships }`, attribute and relationship names in snake_case (the page camelizes them; so does `docOf` here, so
 * both spellings read the same). Reads are tolerant on purpose: three of them (the notifications list, whether reading
 * it marks it seen, the /api/stream home call) are not yet seen on a signed-in account, so a missing field drops one
 * item and is counted, never the whole answer.
 *
 * Ids (the contract with dither-chat):
 *   - people `user:<id>` (Patreon's user id); Patreon itself `patreon`;
 *   - a creator `campaign:<id>` (a space);
 *   - a post its own id (digits), a comment `c-<id>`;
 *   - a chat its Stream cid (`dm_creator_to_fan:<campaign>-<user>`, `community_chat_lounge:<id>`), a thread under a
 *     chat message `<cid>|<parent message id>`, a message Stream's own id;
 *   - a notification `notif:<id>` in the conversation `feed`.
 */
import type * as P from '@dither-chat/protocol';
import { htmlPreview, htmlToMarkdown } from '@dither-chat/protocol/article';

export const SITE = 'https://www.patreon.com';
export const FEED_CONV = 'feed';
/** Patreon itself, as the author of a notification that names nobody we can tell. */
export const PATREON_ACTOR = 'patreon';
/** The Stream channel types this kind reads: direct messages with a creator, and a creator's community chats. */
export const DM_TYPE = 'dm_creator_to_fan';
export const LOUNGE_TYPE = 'community_chat_lounge';
export const CHAT_TYPES = [DM_TYPE, LOUNGE_TYPE] as const;

/** What was dropped and why, counted (shown in the status). */
export class Drops {
  readonly counts = new Map<string, number>();
  add(kind: string) {
    this.counts.set(kind, (this.counts.get(kind) ?? 0) + 1);
  }
  summary(max = 5): string | null {
    if (!this.counts.size) return null;
    return [...this.counts]
      .sort((a, b) => b[1] - a[1])
      .slice(0, max)
      .map(([k, v]) => `${k} ${v}`)
      .join(', ');
  }
}

export interface PtUser {
  /** Patreon's user id (digits). */
  id: string;
  name: string | null;
  photo: string | null;
  url: string | null;
  vanity: string | null;
  about: string | null;
}
export interface PtCampaign {
  id: string;
  name: string;
  url: string | null;
  avatar: string | null;
  summary: string | null;
  /** The creator's user id, where an answer said it. */
  creator: string | null;
  /** You pay (false), follow for free (true), or it was not said (null). */
  free: boolean | null;
}
export interface PtTier {
  id: string;
  title: string;
  cents: number | null;
  currency: string | null;
  description: string | null;
}

export interface Ctx {
  drops: Drops;
  testOrigin: string | null;
  users: Map<string, PtUser>;
  campaigns: Map<string, PtCampaign>;
  /** Post id → its campaign and address, as read. */
  posts: Map<string, { campaign: string | null; url: string }>;
  /** Comment id → the post it is on. */
  comments: Map<string, string>;
  /** The signed-in user's id (digits). */
  selfId: string | null;
}
export const newCtx = (drops = new Drops(), testOrigin: string | null = null): Ctx => ({ drops, testOrigin, users: new Map(), campaigns: new Map(), posts: new Map(), comments: new Map(), selfId: null });

const rec = (v: unknown): Record<string, any> | null => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, any>) : null);
const str = (v: unknown): string | null => (typeof v === 'string' && v.trim() ? v : null);
const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : typeof v === 'string' && /^-?\d+(\.\d+)?$/.test(v) ? Number(v) : null);

const ID = /^\d{1,20}$/;
export const isId = (v: unknown): v is string => typeof v === 'string' && ID.test(v);
const STREAM_ID = /^[\w@.!-]{1,128}$/;
export const isStreamId = (v: unknown): v is string => typeof v === 'string' && STREAM_ID.test(v);
const MSG_ID = /^[\w-]{1,128}$/;
export const isMessageId = (v: unknown): v is string => typeof v === 'string' && MSG_ID.test(v);

export const userNativeId = (id: string) => `user:${id}`;
export const campaignSpace = (id: string) => `campaign:${id}`;
export const commentKey = (id: string) => `c-${id}`;
export const notifId = (id: string) => `notif:${id}`;
export const postUrl = (id: string) => `${SITE}/posts/${id}`;
export const userUrl = (id: string) => `${SITE}/user?u=${id}`;

/** ms epoch from an ISO time or a number of ms or s. */
export function ptTime(v: unknown): number | null {
  if (typeof v === 'number' && Number.isFinite(v) && v > 0) return v < 1e12 ? v * 1000 : v;
  if (typeof v === 'string' && v) {
    const t = Date.parse(v);
    return Number.isFinite(t) ? t : null;
  }
  return null;
}

/** snake_case or kebab-case → camelCase, as the page's own client does to every key. */
export const camel = (k: string) => k.replace(/[_-]([a-z0-9])/g, (_m, c: string) => c.toUpperCase());
function camelKeys(v: unknown, depth = 0): any {
  if (depth > 12 || v === null || typeof v !== 'object') return v;
  if (Array.isArray(v)) return v.map((x) => camelKeys(x, depth + 1));
  const out: Record<string, unknown> = {};
  for (const [k, x] of Object.entries(v as Record<string, unknown>)) out[camel(k)] = camelKeys(x, depth + 1);
  return out;
}

// ------------------------------------------------------------------ JSON:API
export interface Res {
  id: string;
  type: string;
  a: Record<string, any>;
  r: Record<string, unknown>;
}
/** A JSON:API answer, indexed: its primary data, everything included by type and id, meta and links. */
export class Doc {
  readonly data: Res[];
  readonly single: boolean;
  private readonly index = new Map<string, Res>();
  constructor(
    raw: Record<string, any>,
    readonly meta: Record<string, any>,
    readonly links: Record<string, any>,
  ) {
    const res = (x: unknown): Res | null => {
      const o = rec(x);
      if (!o || (typeof o.id !== 'string' && typeof o.id !== 'number') || typeof o.type !== 'string') return null;
      return { id: String(o.id), type: o.type, a: camelKeys(rec(o.attributes) ?? {}), r: camelKeys(rec(o.relationships) ?? {}) };
    };
    this.single = !Array.isArray(raw.data);
    this.data = (Array.isArray(raw.data) ? raw.data : raw.data ? [raw.data] : []).map(res).filter((x: Res | null): x is Res => !!x);
    for (const x of [...this.data, ...(Array.isArray(raw.included) ? raw.included.map(res).filter(Boolean) : [])] as Res[]) {
      const k = `${x.type}:${x.id}`;
      if (!this.index.has(k)) this.index.set(k, x);
    }
  }
  get(ref: unknown): Res | null {
    const o = rec(ref);
    if (!o || (typeof o.id !== 'string' && typeof o.id !== 'number')) return null;
    return this.index.get(`${o.type}:${o.id}`) ?? null;
  }
  /** The linkage of one relationship: its `{ id, type }` refs. */
  refs(x: Res, name: string): { id: string; type: string }[] {
    const d = rec(x.r[name])?.data;
    const list = Array.isArray(d) ? d : d ? [d] : [];
    return list.map(rec).filter((o): o is Record<string, any> => !!o && (typeof o.id === 'string' || typeof o.id === 'number')).map((o) => ({ id: String(o.id), type: String(o.type ?? '') }));
  }
  /** The first resource a relationship points to, when it was included. */
  one(x: Res, name: string): Res | null {
    const r = this.refs(x, name)[0];
    return r ? this.get(r) : null;
  }
  many(x: Res, name: string): Res[] {
    return this.refs(x, name)
      .map((r) => this.get(r))
      .filter((y): y is Res => !!y);
  }
  /** The id a relationship points to, included or not. */
  refId(x: Res, name: string): string | null {
    return this.refs(x, name)[0]?.id ?? null;
  }
  /** The next page's cursor: meta.pagination.cursors.next, else `page[cursor]` in links.next. */
  nextCursor(): string | null {
    const c = str(this.meta?.pagination?.cursors?.next);
    if (c) return c;
    const next = str(this.links?.next);
    if (!next) return null;
    try {
      return str(new URL(next, SITE).searchParams.get('page[cursor]'));
    } catch {
      return null;
    }
  }
}
/** An answer as a Doc, or null when it is not JSON:API. */
export function docOf(v: unknown): Doc | null {
  const o = rec(v);
  if (!o || !('data' in o)) return null;
  return new Doc(o, rec(o.meta) ? camelKeys(o.meta) : {}, rec(o.links) ?? {});
}

// ------------------------------------------------------------------ pictures
const MEDIA_HOSTS = /(^|\.)patreonusercontent\.com$|^c\d+\.patreon\.com$|^(www\.)?patreon\.com$|^[\w-]+\.stream-io-cdn\.com$|^stream-io-cdn\.com$/;
/** A picture or file address Patreon shows (its CDNs, Stream's for chat pictures), http(s) only; the fake's in tests. */
export function mediaUrl(v: unknown, testOrigin: string | null): string | null {
  const s = str(v);
  if (!s) return null;
  if (testOrigin && s.startsWith(`${testOrigin}/`)) return s;
  try {
    const u = new URL(s);
    return u.protocol === 'https:' && MEDIA_HOSTS.test(u.hostname) ? u.href : null;
  } catch {
    return null;
  }
}
/** A link a card or a notification may open: https on patreon.com or anywhere for an embed's own page. */
function httpUrl(v: unknown): string | null {
  const s = str(v);
  if (!s) return null;
  try {
    const u = new URL(s, SITE);
    return u.protocol === 'https:' || u.protocol === 'http:' ? u.href : null;
  } catch {
    return null;
  }
}
/** The largest picture of an `image_urls`-like map, by Patreon's names. */
function pickImage(urls: unknown, ctx: Ctx): string | null {
  const o = rec(urls);
  if (!o) return mediaUrl(urls, ctx.testOrigin);
  for (const k of ['original', 'default', 'large', 'url', 'defaultLarge', 'thumbnailLarge', 'thumbnail', 'thumb', 'small', 'default_small', 'defaultSmall']) {
    const u = mediaUrl(o[k], ctx.testOrigin);
    if (u) return u;
  }
  return null;
}

// --------------------------------------------------------------------- people
export function userOf(x: Res | null, ctx: Ctx): PtUser | null {
  if (!x || !isId(x.id)) return null;
  const a = x.a;
  const was = ctx.users.get(x.id);
  const name = str(a.fullName) ?? str([a.firstName, a.lastName].filter(Boolean).join(' ')) ?? str(a.name);
  const u: PtUser = {
    id: x.id,
    name: name?.slice(0, 200) ?? was?.name ?? null,
    photo: mediaUrl(a.imageUrl, ctx.testOrigin) ?? mediaUrl(a.thumbUrl, ctx.testOrigin) ?? was?.photo ?? null,
    url: httpUrl(a.url) ?? was?.url ?? null,
    vanity: str(a.vanity)?.slice(0, 100) ?? was?.vanity ?? null,
    about: str(a.about)?.slice(0, 4000) ?? was?.about ?? null,
  };
  ctx.users.set(x.id, u);
  return u;
}
export function identityFact(u: PtUser, selfId: string | null): P.IdentityFact {
  return {
    nativeId: userNativeId(u.id),
    ...(u.vanity ? { handle: u.vanity } : {}),
    ...(u.name ? { displayName: u.name } : {}),
    ...(u.photo ? { avatarUrl: u.photo } : {}),
    ...(u.id === selfId ? { isSelf: true } : {}),
  };
}
export const patreonIdentity = (): P.IdentityFact => ({ nativeId: PATREON_ACTOR, displayName: 'Patreon' });

export function campaignOf(x: Res | null, doc: Doc, ctx: Ctx): PtCampaign | null {
  if (!x || !isId(x.id)) return null;
  const a = x.a;
  const was = ctx.campaigns.get(x.id);
  const creatorRes = doc.one(x, 'creator') ?? doc.one(x, 'user');
  const creator = userOf(creatorRes, ctx)?.id ?? (isId(doc.refId(x, 'creator')) ? doc.refId(x, 'creator') : null) ?? was?.creator ?? null;
  const c: PtCampaign = {
    id: x.id,
    name: (str(a.name) ?? str(a.creationName) ?? was?.name ?? `Creator ${x.id}`).slice(0, 200),
    url: httpUrl(a.url) ?? (str(a.vanity) ? `${SITE}/${encodeURIComponent(a.vanity)}` : null) ?? was?.url ?? null,
    avatar: pickImage(a.avatarPhotoImageUrls, ctx) ?? mediaUrl(a.avatarPhotoUrl, ctx.testOrigin) ?? was?.avatar ?? null,
    summary: str(a.summary) ?? was?.summary ?? null,
    creator,
    free: was?.free ?? null,
  };
  ctx.campaigns.set(x.id, c);
  return c;
}
export function spaceFact(c: PtCampaign): P.SpaceFact {
  return { nativeId: campaignSpace(c.id), kind: 'community', name: c.name, ...(c.summary ? { topic: htmlPreview(c.summary, 300) } : {}), ...(c.avatar ? { iconUrl: c.avatar } : {}) };
}

/** `GET /api/current_user`: who is signed in. */
export function parseSelf(v: unknown, ctx: Ctx): PtUser | null {
  const doc = docOf(v);
  const x = doc?.data[0];
  if (!x || x.type !== 'user') return null;
  const u = userOf(x, ctx);
  if (u) ctx.selfId = u.id;
  return u;
}

/**
 * Your memberships (`current_user` with `active_memberships.campaign`): one space per creator, paid or free. Lapsed
 * ones are not in the answer and are not made spaces.
 */
export function parseMemberships(v: unknown, ctx: Ctx): PtCampaign[] {
  const doc = docOf(v);
  const me = doc?.data[0];
  if (!doc || !me) return [];
  if (me.type === 'user') userOf(me, ctx);
  const out: PtCampaign[] = [];
  const seen = new Set<string>();
  for (const m of doc.many(me, 'activeMemberships').concat(doc.many(me, 'memberships'))) {
    const c = campaignOf(doc.one(m, 'campaign'), doc, ctx);
    if (!c) {
      ctx.drops.add('membership without a campaign');
      continue;
    }
    if (seen.has(c.id)) continue;
    seen.add(c.id);
    const status = str(m.a.patronStatus);
    if (status === 'former_patron' || status === 'declined_patron') continue;
    c.free = m.a.isFreeMember === true ? true : m.a.isFreeMember === false ? false : null;
    out.push(c);
  }
  return out;
}

export function tiersOf(doc: Doc, x: Res): PtTier[] {
  return doc
    .many(x, 'rewards')
    .filter((r) => isId(r.id) && (num(r.a.amountCents) ?? 0) > 0)
    .map((r) => ({ id: r.id, title: (str(r.a.title) ?? str(r.a.name) ?? 'Tier').slice(0, 120), cents: num(r.a.amountCents), currency: str(r.a.currency), description: r.a.description ? htmlPreview(String(r.a.description), 300) : null }));
}

/** `GET /api/user/<id>`: a person. */
export function parseUser(v: unknown, ctx: Ctx): PtUser | null {
  const doc = docOf(v);
  const x = doc?.data[0];
  return x && x.type === 'user' ? userOf(x, ctx) : null;
}
/** `GET /api/campaigns/<id>?include=creator,rewards`: a creator's page and its tiers. */
export function parseCampaign(v: unknown, ctx: Ctx): { campaign: PtCampaign; tiers: PtTier[] } | null {
  const doc = docOf(v);
  const x = doc?.data[0];
  if (!doc || !x || x.type !== 'campaign') return null;
  const campaign = campaignOf(x, doc, ctx);
  return campaign ? { campaign, tiers: tiersOf(doc, x) } : null;
}

const money = (cents: number, currency: string | null) => {
  const v = (cents / 100).toFixed(cents % 100 ? 2 : 0);
  return currency && currency !== 'USD' ? `${v} ${currency}` : `$${v}`;
};
/** What the network says about someone: name, picture, about; a creator's page and tiers as text. */
export function personAbout(u: PtUser, creatorOf?: { campaign: PtCampaign; tiers: PtTier[] } | null): P.PersonAbout {
  const c = creatorOf?.campaign;
  // A creator's page and tiers go in the bio as text (the contract: PersonAbout has no field for tiers).
  const tiers = creatorOf?.tiers.length ? `Tiers: ${creatorOf.tiers.map((t) => `${t.title}${t.cents !== null ? ` (${money(t.cents, t.currency)} a month)` : ''}`).join(', ')}.` : null;
  const bio = [u.about ? htmlPreview(u.about, 2000) : null, c?.summary && c.summary !== u.about ? htmlPreview(c.summary, 2000) : null, tiers].filter((x): x is string => !!x && !!x.trim()).join('\n\n') || null;
  const links: P.PersonAbout['links'] = [{ label: 'Patreon', value: u.vanity ?? u.name ?? u.id, url: u.url ?? userUrl(u.id) }];
  if (c?.url && c.url !== u.url) links.push({ label: 'Creator page', value: c.name, url: c.url });
  const facts: NonNullable<P.PersonAbout['facts']> = [];
  if (c) facts.push({ label: 'Creates', value: c.name });
  for (const t of creatorOf?.tiers ?? []) facts.push({ label: 'Tier', value: `${t.title}${t.cents !== null ? `: ${money(t.cents, t.currency)} a month` : ''}` });
  return {
    ...(u.name ? { displayName: u.name } : {}),
    ...(u.vanity ? { handle: u.vanity } : {}),
    ...(u.photo ? { avatar: u.photo } : {}),
    ...(bio ? { bio } : {}),
    links,
    ...(facts.length ? { facts } : {}),
  };
}

// ---------------------------------------------------------------------- posts
/** The post's author: its user relationship, else its campaign's creator. */
function authorOf(x: Res, doc: Doc, campaign: PtCampaign | null, ctx: Ctx): string | null {
  const u = userOf(doc.one(x, 'user'), ctx) ?? userOf(doc.one(x, 'authors'), ctx);
  if (u) return userNativeId(u.id);
  const ref = doc.refId(x, 'user');
  if (isId(ref)) return userNativeId(ref);
  return campaign?.creator ? userNativeId(campaign.creator) : null;
}

/** Why a post is locked to you, in words like Patreon's, with the least a month that unlocks it. */
export function lockOf(x: Res, doc: Doc, url: string, campaign: PtCampaign | null): P.PostLock | undefined {
  const a = x.a;
  if (a.currentUserCanView !== false) return undefined;
  const tiers = doc
    .many(x, 'accessRules')
    .map((r) => ({ rule: r, tier: doc.one(r, 'tier') }))
    .map(({ rule, tier }) => ({ title: str(tier?.a.title), cents: num(tier?.a.amountCents) ?? num(rule.a.amountCents), currency: str(tier?.a.currency) ?? str(rule.a.currency), type: str(rule.a.accessRuleType) }));
  const paid = tiers.filter((t) => (t.cents ?? 0) > 0).sort((p, q) => (p.cents ?? 0) - (q.cents ?? 0));
  const least = num(a.minCentsPledgedToView) ?? paid[0]?.cents ?? null;
  const currency = paid[0]?.currency ?? null;
  const named = paid.find((t) => t.title);
  const reason = named?.title
    ? `Join ${named.title} to unlock`
    : least && least > 0
      ? `For members at ${money(least, currency)} a month or more`
      : tiers.some((t) => t.type === 'patrons') || a.isPaid === true
        ? 'For paid members'
        : `For members of ${campaign?.name ?? 'this creator'}`;
  return { reason, ...(least && least > 0 ? { minAmount: least } : {}), ...(least && least > 0 && currency ? { currency } : {}), url };
}

function mediaRes(m: Res, ctx: Ctx): { url: string; width?: number; height?: number; name: string | null; mime: string | null; bytes: number | null; durationMs: number | null; download: string | null } | null {
  const a = m.a;
  const url = pickImage(a.imageUrls, ctx) ?? mediaUrl(a.downloadUrl, ctx.testOrigin) ?? mediaUrl(a.url, ctx.testOrigin);
  if (!url) return null;
  const dims = rec(rec(a.metadata)?.dimensions);
  return {
    url,
    ...(num(dims?.w) ? { width: num(dims!.w)! } : {}),
    ...(num(dims?.h) ? { height: num(dims!.h)! } : {}),
    name: str(a.fileName)?.slice(0, 200) ?? null,
    mime: str(a.mimetype) ?? str(a.mimeType) ?? null,
    bytes: num(a.sizeBytes),
    durationMs: num(rec(a.metadata)?.duration) !== null ? Math.round(num(rec(a.metadata)!.duration)! * 1000) : null,
    download: mediaUrl(a.downloadUrl, ctx.testOrigin),
  };
}

/** A post's poll, where Patreon's fits PollFact: the question, its choices with their counts, and your vote. */
function pollOf(x: Res, doc: Doc): P.PollFact | undefined {
  const p = doc.one(x, 'poll');
  if (!p) return undefined;
  const choices = doc.many(p, 'choices').sort((c, d) => (num(c.a.position) ?? 0) - (num(d.a.position) ?? 0));
  if (!choices.length) return undefined;
  const counts: Record<string, number> = {};
  for (const c of choices) if (num(c.a.numResponses) !== null) counts[c.id] = num(c.a.numResponses)!;
  const mine = doc
    .many(p, 'currentUserResponses')
    .map((r) => doc.refId(r, 'choice'))
    .filter((id): id is string => !!id);
  const closes = ptTime(p.a.closesAt);
  return {
    question: (str(p.a.questionText) ?? str(p.a.question) ?? '').slice(0, 500),
    options: choices.map((c) => ({ id: c.id, text: (str(c.a.textContent) ?? str(c.a.text) ?? '').slice(0, 200) })),
    ...(p.a.questionType === 'multiple' || p.a.isMultipleChoice === true ? { multi: true } : {}),
    ...(closes ? { expires: closes } : {}),
    ...(closes && closes < Date.now() ? { ended: true } : {}),
    ...(Object.keys(counts).length ? { counts } : {}),
    ...(num(p.a.numResponses) !== null ? { voters: num(p.a.numResponses)! } : {}),
    ...(mine.length ? { mine } : {}),
  };
}

export interface PostOpts {
  /** The whole body as `article` (a post's thread only). */
  article?: boolean;
}
/** One `post` resource as a PostFact. */
export function postFact(x: Res, doc: Doc, ctx: Ctx, o: PostOpts = {}): P.PostFact | null {
  if (x.type !== 'post' || !isId(x.id)) return null;
  const a = x.a;
  const ts = ptTime(a.publishedAt) ?? ptTime(a.createdAt);
  if (ts === null) {
    ctx.drops.add('post without a time');
    return null;
  }
  const campaign = campaignOf(doc.one(x, 'campaign'), doc, ctx) ?? ((id) => (isId(id) ? (ctx.campaigns.get(id) ?? null) : null))(doc.refId(x, 'campaign'));
  const url = httpUrl(a.url) ?? postUrl(x.id);
  ctx.posts.set(x.id, { campaign: campaign?.id ?? doc.refId(x, 'campaign'), url });
  const author = authorOf(x, doc, campaign, ctx);
  const locked = lockOf(x, doc, url, campaign);
  const html = locked ? null : str(a.content);
  const teaser = str(a.teaserText);
  const text = locked ? (teaser ?? '') : html ? htmlPreview(html, 600) : (teaser ?? '');

  const media: P.PostMedia[] = [];
  const files: P.PostFile[] = [];
  const seen = new Set<string>();
  for (const m of [...doc.many(x, 'images'), ...doc.many(x, 'media')]) {
    if (seen.has(m.id)) continue;
    seen.add(m.id);
    const got = mediaRes(m, ctx);
    if (!got) continue;
    const kind = got.mime?.startsWith('image/') || !got.mime ? 'image' : null;
    if (kind) media.push({ kind, url: got.url, ...(got.width ? { width: got.width } : {}), ...(got.height ? { height: got.height } : {}) });
  }
  const cover = mediaUrl(rec(a.image)?.largeUrl, ctx.testOrigin) ?? mediaUrl(rec(a.image)?.url, ctx.testOrigin) ?? mediaUrl(rec(a.thumbnail)?.url, ctx.testOrigin);
  const postType = str(a.postType) ?? '';
  const pf = rec(a.postFile);
  if (/video/.test(postType) && cover) {
    // Patreon's own video plays from Mux as HLS, which a <video> does not play by itself: the poster opens the post.
    const play = mediaUrl(pf?.url, ctx.testOrigin);
    media.unshift({ kind: 'video', url: cover, ...(play && /\.mp4(\?|$)/.test(play) ? { play: { url: play, mime: 'video/mp4' } } : {}), ...(num(pf?.duration) ? { durationMs: Math.round(num(pf!.duration)! * 1000) } : {}) });
  } else if (!media.length && cover && !locked) {
    media.push({ kind: 'image', url: cover });
  }
  for (const m of [...doc.many(x, 'attachmentsMedia'), ...doc.many(x, 'audio')]) {
    if (seen.has(m.id)) continue;
    seen.add(m.id);
    const got = mediaRes(m, ctx);
    const url = got?.download ?? got?.url;
    if (!got || !url) continue;
    files.push({ name: got.name ?? 'File', url, ...(got.mime ? { mime: got.mime } : {}), ...(got.bytes ? { bytes: got.bytes } : {}), ...(got.durationMs ? { durationMs: got.durationMs } : {}) });
  }
  if (/audio/.test(postType) && pf && !files.length) {
    const u = mediaUrl(pf.url, ctx.testOrigin);
    if (u) files.push({ name: str(pf.name)?.slice(0, 200) ?? 'Audio', url: u, ...(num(pf.duration) ? { durationMs: Math.round(num(pf.duration)! * 1000) } : {}) });
  }
  const embed = rec(a.embed);
  const embedUrl = httpUrl(embed?.url);
  const card: P.PostCard | undefined = embedUrl
    ? { url: embedUrl, ...(str(embed!.subject) ? { title: embed!.subject.slice(0, 300) } : {}), ...(str(embed!.description) ? { description: embed!.description.slice(0, 500) } : {}), ...(str(embed!.provider) ? { site: embed!.provider.slice(0, 100) } : {}), ...(/video|youtube|vimeo/i.test(`${postType} ${embed!.provider ?? ''}`) ? { kind: 'player' as const } : {}) }
    : undefined;
  const poll = pollOf(x, doc);
  const article = o.article && html ? htmlToMarkdown(html) : undefined;
  return {
    id: x.id,
    url,
    ts,
    ...(author ? { author } : {}),
    text,
    ...(str(a.title) ? { title: a.title.slice(0, 500) } : {}),
    ...(campaign ? { place: { id: campaignSpace(campaign.id), name: campaign.name, ...(campaign.url ? { url: campaign.url } : {}) } } : {}),
    counts: { ...(num(a.likeCount) !== null ? { likes: num(a.likeCount)! } : {}), ...(num(a.commentCount) !== null ? { replies: num(a.commentCount)! } : {}) },
    ...(typeof a.currentUserHasLiked === 'boolean' ? { viewer: { liked: a.currentUserHasLiked } } : {}),
    ...(media.length ? { media } : {}),
    ...(files.length ? { files } : {}),
    ...(card && !poll ? { card } : {}),
    ...(poll ? { poll } : {}),
    ...(locked ? { locked } : {}),
    ...(ptTime(a.editedAt) && ptTime(a.editedAt)! > ts + 60_000 ? { edited: true } : {}),
    ...(article ? { article } : {}),
  };
}

/** `GET /api/stream?filter[is_following]=true`: the Following timeline, a page, and its next cursor. */
export function parseStream(v: unknown, ctx: Ctx): P.HomePage {
  const doc = docOf(v);
  if (!doc) throw new Error('Patreon gave no posts');
  const items: P.HomeItem[] = [];
  for (const x of doc.data) {
    const post = postFact(x, doc, ctx);
    if (post) items.push({ post });
    else if (x.type !== 'post') ctx.drops.add(`stream item ${x.type.slice(0, 30)}`);
  }
  return { items, more: doc.nextCursor(), top: null };
}

/** `GET /api/posts/<id>`: the post, whole. */
export function parsePostPage(v: unknown, ctx: Ctx): P.PostFact | null {
  const doc = docOf(v);
  const x = doc?.data[0];
  return doc && x ? postFact(x, doc, ctx, { article: true }) : null;
}

// ------------------------------------------------------------------- comments
/** A `comment` resource as a post under `postId`. */
export function commentFact(c: Res, doc: Doc, postId: string, ctx: Ctx): P.PostFact | null {
  if (!isId(c.id)) return null;
  const a = c.a;
  const ts = ptTime(a.created) ?? ptTime(a.createdAt);
  ctx.comments.set(c.id, postId);
  const commenter = userOf(doc.one(c, 'commenter'), ctx);
  const author = commenter ? userNativeId(commenter.id) : isId(doc.refId(c, 'commenter')) ? userNativeId(doc.refId(c, 'commenter')!) : null;
  const parent = doc.refId(c, 'parent');
  const url = ctx.posts.get(postId)?.url ?? postUrl(postId);
  const gone = !!a.deletedAt || (str(a.visibilityState) !== null && a.visibilityState !== 'visible');
  const pics = doc
    .many(c, 'media')
    .map((m) => mediaRes(m, ctx))
    .filter((m): m is NonNullable<ReturnType<typeof mediaRes>> => !!m)
    .map((m) => ({ kind: 'image' as const, url: m.url, ...(m.width ? { width: m.width } : {}), ...(m.height ? { height: m.height } : {}) }));
  return {
    id: commentKey(c.id),
    url,
    ts: ts ?? 0,
    ...(author ? { author } : {}),
    text: gone ? '' : (str(a.body) ?? '').slice(0, 20_000),
    replyTo: { id: isId(parent) && parent !== c.id ? commentKey(parent) : postId },
    root: postId,
    counts: { ...(num(a.voteSum) !== null ? { likes: num(a.voteSum)! } : {}), ...(num(a.replyCount) !== null ? { replies: num(a.replyCount)! } : {}) },
    ...(a.currentUserVote !== undefined && a.currentUserVote !== null ? { viewer: { liked: Number(a.currentUserVote) > 0 } } : {}),
    ...(pics.length && !gone ? { media: pics } : {}),
    ...(gone ? { unavailable: a.deletedAt ? 'This comment was deleted.' : 'This comment is hidden.' } : {}),
  };
}

/** A `conversation-item` (a comment and the replies loaded with it): the comment and what it loaded, as one chain. */
function itemChain(item: Res, doc: Doc, postId: string, ctx: Ctx): { chain: P.PostFact[]; more: { item: string; cursor: string | null } | null } | null {
  const unavailable = doc.one(item, 'conversationUnavailableComment');
  const cc = doc.one(item, 'conversationComment');
  const comment = cc ? doc.one(cc, 'comment') : null;
  let head: P.PostFact | null = null;
  if (comment) head = commentFact(comment, doc, postId, ctx);
  else if (unavailable && isId(str(unavailable.a.commentId) ?? unavailable.id)) {
    const id = str(unavailable.a.commentId) ?? unavailable.id;
    head = { id: commentKey(id), url: ctx.posts.get(postId)?.url ?? postUrl(postId), ts: 0, text: '', replyTo: { id: postId }, root: postId, unavailable: unavailable.a.unavailableReason === 'deleted' ? 'This comment was deleted.' : 'This comment is not available.' };
  }
  if (!head) {
    ctx.drops.add(`conversation item ${String(item.a.itemType ?? '?').slice(0, 30)}`);
    return null;
  }
  const chain = [head];
  for (const r of doc.many(item, 'loadedReplies')) {
    const rc = doc.one(r, 'conversationComment');
    const c = rc ? doc.one(rc, 'comment') : null;
    const p = c ? commentFact(c, doc, postId, ctx) : null;
    if (p) chain.push(p);
  }
  const rp = rec(item.a.replyPagination);
  const total = num(rp?.totalReplyCount) ?? 0;
  const more = total > chain.length - 1 ? { item: item.id, cursor: str(rp?.nextCursor) } : null;
  return { chain, more };
}

/** `GET /api/posts/<id>/conversations`: the comments, each with the replies Patreon loaded under it. */
export function parseConversations(v: unknown, postId: string, ctx: Ctx): { chains: P.PostFact[][]; more: string | null; moreReplies: { item: string; cursor: string | null }[] } {
  const doc = docOf(v);
  if (!doc) throw new Error('Patreon gave no comments');
  const chains: P.PostFact[][] = [];
  const moreReplies: { item: string; cursor: string | null }[] = [];
  for (const item of doc.data) {
    if (item.type === 'comment') {
      const p = commentFact(item, doc, postId, ctx);
      if (p) chains.push([p]);
      continue;
    }
    const got = itemChain(item, doc, postId, ctx);
    if (!got) continue;
    chains.push(got.chain);
    if (got.more) moreReplies.push(got.more);
  }
  return { chains, more: doc.nextCursor(), moreReplies };
}

/** `GET /api/posts/<id>/conversations/<item>`: more replies under one comment. */
export function parseReplies(v: unknown, postId: string, ctx: Ctx): P.PostFact[] {
  const doc = docOf(v);
  if (!doc) return [];
  const out: P.PostFact[] = [];
  for (const x of doc.data) {
    const cc = x.type === 'comment' ? x : (doc.one(doc.one(x, 'conversationComment') ?? x, 'comment') ?? null);
    const p = cc ? commentFact(cc, doc, postId, ctx) : null;
    if (p) out.push(p);
  }
  return out;
}

/** `POST /api/comments`' answer: the comment as made. */
export function parseCreated(v: unknown, postId: string, parent: string | null, ctx: Ctx): P.PostFact | null {
  const doc = docOf(v);
  const x = doc?.data[0];
  if (!doc || !x || !isId(x.id)) return null;
  const p = commentFact(x, doc, postId, ctx);
  if (!p) return null;
  const now = Date.now();
  return { ...p, ts: p.ts || now, author: p.author ?? (ctx.selfId ? userNativeId(ctx.selfId) : undefined), ...(parent ? { replyTo: { id: commentKey(parent) } } : {}) };
}

/** A post or comment key: a post id, or `c-<comment id>`. */
export function parseKey(key: unknown): { on: 'post'; id: string } | { on: 'comment'; id: string } | null {
  if (typeof key !== 'string') return null;
  if (ID.test(key)) return { on: 'post', id: key };
  if (key.startsWith('c-') && ID.test(key.slice(2))) return { on: 'comment', id: key.slice(2) };
  return null;
}

// -------------------------------------------------------------- notifications
export interface FeedEntry {
  nativeId: string;
  actor: string;
  ts: number;
  body: string;
  type: 'reply' | 'like' | 'other';
  url?: string;
  /** Your comment it is about (like, reply), or the creator's new post (other), when the answer included it. */
  post?: P.PostFact;
  /** Their answer to your comment (reply), when the answer included it. */
  theirs?: P.PostFact;
}
const POST_IN_URL = /\/posts\/(?:[^/?#]*-)?(\d{1,20})(?:[/?#]|$)/;
const REPLY_INTENTS = /comment_reply|reply/;
const LIKE_INTENTS = /(^|_)like$|_like_|comment_like|creator_like|member_like/;

/** Plain words from a notification body (Patreon's may carry markup or **bold** names). */
const plain = (s: string) => htmlPreview(s, 2000).replace(/\*\*/g, '');

/**
 * The bell's list (`GET /api/notifications`, unconfirmed): one feed entry per notification, in Patreon's own words.
 * Read as Patreon's notification items are drawn (`notif` resources: title, body, target_url, profile_image_url,
 * subjects, intent_type, created/updated time), tolerant of the names it may really use.
 */
export function parseNotifications(v: unknown, ctx: Ctx): { entries: FeedEntry[]; more: string | null } {
  const doc = docOf(v);
  if (!doc) throw new Error('Patreon gave no notifications');
  const entries: FeedEntry[] = [];
  for (const x of doc.data) {
    const a = x.a;
    const ts = ptTime(a.createdAt) ?? ptTime(a.created) ?? ptTime(a.updatedAt) ?? ptTime(a.timestamp);
    if (!/^[\w:.-]{1,120}$/.test(x.id) || ts === null) {
      ctx.drops.add('notification without id or time');
      continue;
    }
    const title = str(a.title) ? plain(a.title) : null;
    const body = str(a.body) ? plain(a.body) : (str(a.text) ? plain(a.text) : null);
    const words = [title, body].filter((w): w is string => !!w && !!w.trim());
    if (!words.length) {
      ctx.drops.add(`notification ${String(a.intentType ?? x.type).slice(0, 30)} without words`);
      continue;
    }
    // Whoever it is about: a subject whose profile link names their user id.
    let actor = PATREON_ACTOR;
    for (const s of Array.isArray(a.subjects) ? a.subjects : []) {
      const o = rec(s);
      const link = str(o?.profileUrl);
      const id = link ? (/[?&]u=(\d{1,20})/.exec(link)?.[1] ?? null) : null;
      if (!id) continue;
      const was = ctx.users.get(id);
      ctx.users.set(id, { id, name: str(o!.name)?.slice(0, 200) ?? was?.name ?? null, photo: mediaUrl(o!.profileImageUrl, ctx.testOrigin) ?? was?.photo ?? null, url: httpUrl(link) ?? was?.url ?? null, vanity: was?.vanity ?? null, about: was?.about ?? null });
      actor = userNativeId(id);
      break;
    }
    const intent = String(a.intentType ?? a.intentClassName ?? a.type ?? '').toLowerCase();
    const type = REPLY_INTENTS.test(intent) ? 'reply' : LIKE_INTENTS.test(intent) ? 'like' : 'other';
    const url = httpUrl(a.targetUrl) ?? httpUrl(a.deepLinkUrl) ?? undefined;
    // The comments or post it is about, where the answer includes them (the likely item shape names none: then the
    // entry is Patreon's sentence alone). Yours is the one you wrote; theirs, on a reply, the other.
    const related = Object.keys(x.r).flatMap((k) => doc.many(x, k));
    const onPost = POST_IN_URL.exec(url ?? '')?.[1] ?? null;
    const self = ctx.selfId ? userNativeId(ctx.selfId) : null;
    let post: P.PostFact | undefined;
    let theirs: P.PostFact | undefined;
    if (type !== 'other') {
      const said = related
        .filter((r) => r.type === 'comment')
        .map((c) => {
          const pid = [doc.refId(c, 'post'), onPost].find(isId);
          return pid ? commentFact(c, doc, pid, ctx) : null;
        })
        .filter((p): p is P.PostFact => !!p);
      post = said.find((p) => p.author === self) ?? (type === 'like' && said.length === 1 ? said[0] : undefined);
      theirs = type === 'reply' ? said.find((p) => p !== post && p.author !== self) : undefined;
    } else {
      const p = related.find((r) => r.type === 'post');
      post = p ? (postFact(p, doc, ctx) ?? undefined) : undefined;
    }
    entries.push({ nativeId: notifId(x.id), actor, ts, body: words.join(': ').slice(0, 2000), type, ...(url ? { url } : {}), ...(post ? { post } : {}), ...(theirs ? { theirs } : {}) });
  }
  return { entries, more: doc.nextCursor() };
}
export function feedMessage(e: FeedEntry): P.MessageFact {
  const feed: P.FeedItem = { type: e.type, text: e.body, ...(e.url ? { url: e.url } : {}), ...(e.post ? { post: e.post } : {}), ...(e.theirs ? { theirs: e.theirs } : {}) };
  return { nativeId: e.nativeId, conversation: FEED_CONV, author: e.actor, ts: e.ts, kind: e.type === 'reply' ? 'text' : 'system', body: e.body, ...(e.type === 'reply' ? { mentionsSelf: true } : {}), extra: { feed } };
}
export const feedConversation = (): P.ConversationFact => ({ nativeId: FEED_CONV, shape: 'channel', variant: 'feed', name: 'Notifications' });

/** `GET /api/badges`: the bell's count (`member:<you>:notif-feed`), or null when it is not there. */
export function bellCount(v: unknown, selfId: string | null): number | null {
  const doc = docOf(v);
  if (!doc) return null;
  for (const x of doc.data) {
    if (!/notif-feed$/.test(x.id)) continue;
    if (selfId && !x.id.includes(`:${selfId}:`)) continue;
    return num(x.a.badgeValue) ?? num(x.a.value) ?? num(x.a.count);
  }
  return null;
}

// ------------------------------------------------------------------ Stream chat
/** A chat's native id is its Stream cid; a thread under a message is `<cid>|<message id>`. */
export function parseConv(nativeId: unknown): { type: string; id: string; cid: string; parent: string | null } | null {
  if (typeof nativeId !== 'string') return null;
  const [cid, parent, extra] = nativeId.split('|');
  if (extra !== undefined || !cid) return null;
  const i = cid.indexOf(':');
  const type = cid.slice(0, i);
  const id = cid.slice(i + 1);
  if (i < 0 || !(CHAT_TYPES as readonly string[]).includes(type) || !/^[\w!@.-]{1,128}$/.test(id)) return null;
  if (parent !== undefined && !isMessageId(parent)) return null;
  return { type, id, cid, parent: parent ?? null };
}
export const threadConv = (cid: string, parent: string) => `${cid}|${parent}`;

/**
 * A Stream user as a person. A patron's Stream id is their Patreon user id; a creator writing as their campaign is
 * `campaign-<id>`, filed as the campaign's creator when an answer named them, else as the campaign itself.
 */
export function streamPerson(v: unknown, ctx: Ctx): string | null {
  const u = rec(v);
  const sid = u?.id;
  if (!isStreamId(sid)) return null;
  const name = str(u!.name)?.slice(0, 200) ?? null;
  const photo = mediaUrl(u!.image, ctx.testOrigin);
  if (isId(sid)) {
    const was = ctx.users.get(sid);
    // A profile read from Patreon wins over what Stream has.
    ctx.users.set(sid, { id: sid, name: was?.name ?? name, photo: was?.photo ?? photo, url: was?.url ?? null, vanity: was?.vanity ?? null, about: was?.about ?? null });
    return userNativeId(sid);
  }
  const m = /^campaign-(\d{1,20})$/.exec(sid);
  if (m) {
    const c = ctx.campaigns.get(m[1]!);
    if (c?.creator) return userNativeId(c.creator);
    return campaignSpace(m[1]!);
  }
  return null;
}
/** The identity fact for an id streamPerson gave: a person, or a campaign speaking for itself. */
export function streamIdentity(id: string, ctx: Ctx): P.IdentityFact | null {
  if (id.startsWith('user:')) {
    const u = ctx.users.get(id.slice(5));
    return u ? identityFact(u, ctx.selfId) : { nativeId: id };
  }
  if (id.startsWith('campaign:')) {
    const c = ctx.campaigns.get(id.slice(9));
    return { nativeId: id, ...(c ? { displayName: c.name } : {}), ...(c?.avatar ? { avatarUrl: c.avatar } : {}) };
  }
  return null;
}

/** One Stream message, in its chat or, for a reply in a thread (`parent_id`), in that thread's conversation. */
export function streamMessage(v: unknown, cid: string, ctx: Ctx): P.MessageFact | null {
  const m = rec(v);
  if (!m || !isMessageId(m.id)) return null;
  if (m.type === 'deleted' || m.deleted_at) return null;
  const author = streamPerson(m.user, ctx);
  const ts = ptTime(m.created_at);
  if (!author || ts === null) {
    ctx.drops.add('chat message without author or time');
    return null;
  }
  const atts: P.AttachmentFact[] = [];
  for (const a of Array.isArray(m.attachments) ? m.attachments : []) {
    const x = rec(a);
    const url = mediaUrl(x?.image_url, ctx.testOrigin) ?? mediaUrl(x?.asset_url, ctx.testOrigin) ?? mediaUrl(x?.thumb_url, ctx.testOrigin);
    if (!x || !url) continue;
    const kind: P.AttachmentKind = x.type === 'video' ? 'video' : x.type === 'audio' ? 'audio' : x.type === 'image' || x.image_url ? 'image' : 'file';
    atts.push({ kind, url, ...(str(x.mime_type) ? { mime: x.mime_type } : {}), ...(str(x.title) ? { name: x.title.slice(0, 200) } : {}), ...(num(x.original_width) ? { width: num(x.original_width)! } : {}), ...(num(x.original_height) ? { height: num(x.original_height)! } : {}) });
  }
  const byType = new Map<string, { authors: string[]; at: Record<string, number> }>();
  for (const r of Array.isArray(m.latest_reactions) ? m.latest_reactions : []) {
    const x = rec(r);
    if (!x || typeof x.type !== 'string' || !x.type || x.type.length > 32) continue;
    const who = streamPerson(x.user ?? { id: x.user_id }, ctx);
    if (!who) continue;
    const e = byType.get(x.type) ?? { authors: [], at: {} };
    if (!e.authors.includes(who)) e.authors.push(who);
    const t = ptTime(x.created_at);
    if (t) e.at[who] = t;
    byType.set(x.type, e);
  }
  const reactions: P.ReactionFact[] = [...byType].map(([key, e]) => ({ key, authors: e.authors, ...(Object.keys(e.at).length ? { at: e.at } : {}) }));
  const body = str(m.text) ?? '';
  const edited = ptTime(m.message_text_updated_at);
  const parent = isMessageId(m.parent_id) ? m.parent_id : null;
  const replies = num(m.reply_count) ?? 0;
  return {
    nativeId: m.id,
    conversation: parent ? threadConv(cid, parent) : cid,
    author,
    ts,
    ...(edited && edited > ts ? { editedTs: edited } : {}),
    kind: m.type === 'system' ? 'system' : !body && atts.length ? 'media' : 'text',
    body: body.slice(0, 10_000),
    ...(isMessageId(m.quoted_message_id) ? { replyTo: m.quoted_message_id } : {}),
    ...(!parent && replies > 0 ? { threadRoot: threadConv(cid, m.id) } : {}),
    ...(atts.length ? { attachments: atts } : {}),
    ...(reactions.length ? { reactions } : {}),
  };
}

/** Which reaction each person has on one message, as Stream listed them: for keeping one each (Patreon's enforce_unique). */
export function reactionsByPerson(v: unknown, ctx: Ctx): Map<string, string> {
  const out = new Map<string, string>();
  for (const r of Array.isArray(rec(v)?.latest_reactions) ? rec(v)!.latest_reactions : []) {
    const who = streamPerson(rec(r)?.user ?? { id: rec(r)?.user_id }, ctx);
    if (who && typeof r.type === 'string') out.set(who, r.type);
  }
  return out;
}

/**
 * A Stream channel (as `/channels` or a channel's query gives it): a direct chat with a creator (shape direct, the
 * creator and you), or a creator's community chat (shape channel, in the creator's space). Its threads are the
 * messages that have replies.
 */
export function streamChannel(v: unknown, ctx: Ctx): { conv: P.ConversationFact; messages: P.MessageFact[]; threads: P.ConversationFact[]; raw: Record<string, any>[] } | null {
  const r = rec(v);
  const ch = rec(r?.channel);
  const type = str(ch?.type);
  const id = str(ch?.id);
  if (!r || !ch || !type || !id) return null;
  const cid = `${type}:${id}`;
  if (!parseConv(cid)) {
    ctx.drops.add(`chat of type ${type.slice(0, 30)}`);
    return null;
  }
  const campaignId = [ch.campaign_id, type === DM_TYPE ? id.split('-')[0] : null].map((x) => (typeof x === 'number' ? String(x) : x)).find(isId) ?? null;
  const campaign = campaignId ? (ctx.campaigns.get(campaignId) ?? null) : null;
  const members = (Array.isArray(r.members) ? r.members : []).map((m: any) => streamPerson(m?.user ?? { id: m?.user_id }, ctx)).filter((x: string | null): x is string => !!x);
  const pic = mediaUrl(ch.image, ctx.testOrigin) ?? mediaUrl(ch.display_image, ctx.testOrigin);
  const lastAt = ptTime(ch.last_message_at);
  let conv: P.ConversationFact;
  if (type === DM_TYPE) {
    const creator = campaign?.creator ? userNativeId(campaign.creator) : (members.find((m: string) => m !== (ctx.selfId ? userNativeId(ctx.selfId) : '')) ?? (campaignId ? campaignSpace(campaignId) : null));
    const self = ctx.selfId ? userNativeId(ctx.selfId) : null;
    conv = { nativeId: cid, shape: 'direct', participants: [...new Set([creator, self].filter((x): x is string => !!x))], ...(lastAt ? { lastMessageAt: lastAt } : {}) };
  } else {
    const name = (str(ch.name) ?? str(ch.display_name) ?? 'Chat').slice(0, 200);
    conv = { nativeId: cid, shape: 'channel', variant: 'text', name, ...(pic ? { avatarUrl: pic } : {}), ...(campaignId ? { spaces: [{ nativeId: campaignSpace(campaignId) }] } : {}), ...(lastAt ? { lastMessageAt: lastAt } : {}) };
  }
  const raw = (Array.isArray(r.messages) ? r.messages : []).filter((m: unknown) => rec(m));
  const messages = raw.map((m: unknown) => streamMessage(m, cid, ctx)).filter((m: P.MessageFact | null): m is P.MessageFact => !!m);
  const threads = messages.filter((m) => m.threadRoot).map((m) => threadFact(conv, m));
  return { conv, messages, threads, raw };
}

/** The thread under a chat message: a conversation of its own, named after the message's first words. */
export function threadFact(parent: P.ConversationFact, root: Pick<P.MessageFact, 'nativeId' | 'body'>): P.ConversationFact {
  const words = root.body.replace(/\s+/g, ' ').trim().slice(0, 80);
  return { nativeId: threadConv(parent.nativeId, root.nativeId), shape: 'thread', variant: 'text', name: words || 'Thread', parentConversation: parent.nativeId, ...(parent.spaces ? { spaces: parent.spaces } : {}) };
}

/**
 * An answer's shape for the log (config `logShapes`): its field names and the types of their values, never a value.
 * Keys that look like ids (long, or with digits among letters) are written <id>; an array shows its first item's
 * shape and its length.
 */
export function shapeOf(v: unknown, depth = 0): unknown {
  if (v === null) return 'null';
  if (Array.isArray(v)) return v.length ? [shapeOf(v[0], depth + 1), `×${v.length}`] : [];
  if (typeof v !== 'object') return typeof v;
  if (depth > 8) return 'object';
  const out: Record<string, unknown> = {};
  let ids = 0;
  for (const [k, x] of Object.entries(v as Record<string, unknown>)) {
    const idLike = !/^[A-Za-z_$][\w$-]{0,40}$/.test(k) || (k.length >= 12 && /\d/.test(k) && /[A-Za-z]/.test(k));
    if (idLike) {
      if (!ids++) out['<id>'] = shapeOf(x, depth + 1);
      continue;
    }
    // A JSON:API resource's type names what it is, not anyone's data: kept, so the log says which resources came.
    out[k] = k === 'type' && typeof x === 'string' && /^[a-z][\w-]{0,40}$/.test(x) ? `type ${x}` : shapeOf(x, depth + 1);
  }
  if (ids > 1) out['<id>'] = [out['<id>'], `×${ids}`];
  return out;
}
