/**
 * X's notifications and posts, from the GraphQL answers the page's own endpoints give (hook.js "the feed"), checked
 * here and mapped to chat facts (packages/chat-protocol feed.ts, docs/x.md "Notifications and profiles"). Pure: no I/O.
 *
 * What it reads (X's URT timelines, 2025-2026):
 *   - the notifications timeline: `instructions[]` (TimelineAddEntries, TimelineReplaceEntry, TimelinePinEntry), entries
 *     whose item is a `TimelineNotification` (id, timestamp_ms, notification_icon, rich_message.text, notification_url,
 *     template.from_users[] and template.target_objects[]) or a `TimelineTweet` (replies, mentions and quotes), and
 *     `TimelineTimelineCursor` entries (Top, Bottom);
 *   - users in both layouts: 2025's (`core.name/screen_name/created_at`, `avatar.image_url`, `location.location`,
 *     `relationship_perspectives`) and the older one (all of it in `legacy`), and the flat one the page's user lookup
 *     normalizes to (`id_str`, `screen_name`, `profile_image_url_https`, `following`, `followed_by`);
 *   - posts (`Tweet`, or `TweetWithVisibilityResults` around one in `tweet`): `legacy.full_text` with its links expanded,
 *     a long post's `note_tweet`, reposts, quotes, replies, counts, media;
 *   - a profile's Posts tab (UserTweets): its pinned post (TimelinePinEntry) and posts, threads (modules) included;
 *   - a post's page (TweetDetail, `threaded_conversation_with_injections_v2`): `tweet-<id>` items (what it answers,
 *     then the post), `conversationthread-<id>` modules (a reply and the answers under it), cursors as items (Bottom,
 *     ShowMoreThreads, ShowMoreThreadsPrompt; ShowMore inside a module), promoted and "Discover more" entries (left
 *     out), and on a page of more replies `TimelineAddToModule` (moduleEntryId, moduleItems);
 *   - what the account did to a post: `legacy.favorited` and `legacy.retweeted` on every post (PostFact.viewer);
 *   - a post just made: sendTweet's normalized answer (`{ entities: { tweets: { <id>: flat post } }, result: <id> }`) and
 *     the post read back alone (TweetResultByRestId: `{ result: Tweet }`);
 *   - who liked or reposted a post (Favoriters, Retweeters): `TimelineUser` items (`user_results.result`) and cursors;
 *   - a home timeline (HomeTimeline: For you; HomeLatestTimeline: Following, `home.home_timeline_urt`): `tweet-<id>`
 *     items with their `socialContext` (TimelineGeneralContext: contextType, text, landingUrl; TimelineTopicContext:
 *     topic.name), `home-conversation-<id>` modules, ads, who to follow and other modules (left out), Top and Bottom.
 *
 * Anything without what the mapping needs is dropped and counted by kind and reason (`feed.no-time 2`), as the DMs are.
 */
import type * as P from '@dither-chat/protocol';
import { identityFact, idTime } from './map.ts';
import type { ReplyControl } from './raw.ts';
import { type Drops, mediaUrl } from './validate.ts';

/** The feed conversation's native id: one per X account, so two accounts' feeds never meet on the hub. */
export const feedConvId = (selfId: string | null) => (selfId ? `feed:${selfId}` : 'feed');
/** The author of a notification no person sent (X's own: "Your post was seen 1,000 times"). */
export const X_ACTOR = 'x';
/** A person's profile is announced (personAbout) at most this often. */
export const ABOUT_EVERY_MS = 24 * 3600_000;
/** A fresh account reads back at most this far, and this many pages. */
export const FIRST_READ_MS = 7 * 24 * 3600_000;
export const FIRST_READ_PAGES = 2;
/** At most this many posts in a profile. */
export const PROFILE_POSTS = 20;

export interface XUser {
  id: string;
  handle: string | null;
  name: string | null;
  avatar: string | null;
  bio: string | null;
  location: string | null;
  website: { url: string; display: string } | null;
  createdAt: number | null;
  followers: number | null;
  following: number | null;
  posts: number | null;
  /** They follow you. */
  followsYou: boolean | null;
  /** You follow them. */
  followedByMe: boolean | null;
  /** X's check mark, in its words: 'Verified', 'Verified organization', 'Government'. */
  verified?: string;
  /** Their posts are protected: following asks first. */
  protected?: boolean;
  /** You blocked them; you asked to follow them and they have not answered. */
  blocking?: boolean;
  requested?: boolean;
  banner?: string;
  /** A label X put on the account ("Parody account", an organization they belong to). */
  label?: string;
}

/** One message of the feed conversation: what one person did. */
export interface FeedEntry {
  nativeId: string;
  type: P.FeedItemType;
  /** A user id, or X_ACTOR. */
  actor: string;
  ts: number;
  kind: 'system' | 'text';
  body: string;
  item: P.FeedItem;
}

export interface FeedPage {
  entries: FeedEntry[];
  /** Everyone named: actors and every post's author. */
  users: Map<string, XUser>;
  top: string | null;
  bottom: string | null;
  /** The oldest entry's time (paging back stops at FIRST_READ_MS). */
  oldest: number | null;
}

// ------------------------------------------------------------------ helpers
const isObj = (v: unknown): v is Record<string, any> => !!v && typeof v === 'object' && !Array.isArray(v);
const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const str = (v: unknown, max = 50_000): string | null => (typeof v === 'string' ? v.slice(0, max) : null);
const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.floor(v) : typeof v === 'string' && /^\d{1,15}$/.test(v) ? Number(v) : null);
const bool = (v: unknown): boolean | null => (typeof v === 'boolean' ? v : null);
/** X's ids are digits. */
const XID = /^\d{1,25}$/;
const xid = (v: unknown): string | null => (typeof v === 'string' && XID.test(v) ? v : null);
const HANDLE = /^\w{1,50}$/;
/** A notification's id: letters, digits, '-' and '_'. */
const NID = /^[\w-]{1,120}$/;
/** Times between 2006 and a day from now. */
const okTime = (ms: number | null): number | null => (ms !== null && ms > 1_136_073_600_000 && ms < Date.now() + 86_400_000 ? ms : null);
const MONTHS: Record<string, number> = { Jan: 0, Feb: 1, Mar: 2, Apr: 3, May: 4, Jun: 5, Jul: 6, Aug: 7, Sep: 8, Oct: 9, Nov: 10, Dec: 11 };
/** X's dates: "Wed Oct 10 20:19:24 +0000 2018" (or an ISO string, or ms). */
export function xDate(v: unknown): number | null {
  if (typeof v === 'number') return okTime(Math.round(v));
  if (typeof v !== 'string') return null;
  if (/^\d{12,14}$/.test(v)) return okTime(Number(v));
  const m = /^\w{3} (\w{3}) (\d{1,2}) (\d{2}):(\d{2}):(\d{2}) ([+-])(\d{2})(\d{2}) (\d{4})$/.exec(v);
  if (m) {
    const mon = MONTHS[m[1]!];
    if (mon === undefined) return null;
    const off = (m[6] === '-' ? -1 : 1) * (Number(m[7]) * 60 + Number(m[8])) * 60_000;
    return okTime(Date.UTC(Number(m[9]), mon, Number(m[2]), Number(m[3]), Number(m[4]), Number(m[5])) - off);
  }
  const t = Date.parse(v);
  return Number.isFinite(t) ? okTime(t) : null;
}
const reason = (s: string) => s.replace(/[^\w-]/g, '').slice(0, 40) || 'unknown';
const unescape = (s: string) => s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
/** A link we may hand on: http(s) only. */
const link = (v: unknown): string | null => {
  if (typeof v !== 'string' || v.length > 2000) return null;
  try {
    const u = new URL(v);
    return u.protocol === 'https:' || u.protocol === 'http:' ? v : null;
  } catch {
    return null;
  }
};
/** A place on X: an x.com or twitter.com https URL, or a path on x.com. */
function xUrl(v: unknown): string | null {
  if (typeof v !== 'string' || v.length > 2000) return null;
  if (/^\/[^/]/.test(v)) return `https://x.com${v}`;
  try {
    const u = new URL(v);
    return u.protocol === 'https:' && /(^|\.)(x\.com|twitter\.com)$/.test(u.hostname) ? v : null;
  } catch {
    return null;
  }
}
/** Text with X's t.co links put back as what they stand for. */
function expand(text: string, urls: unknown): string {
  let out = text;
  for (const u of arr(urls)) {
    if (!isObj(u) || typeof u.url !== 'string' || !u.url) continue;
    const to = link(u.expanded_url) ?? u.url;
    out = out.split(u.url).join(to);
  }
  return out;
}

// -------------------------------------------------------------------- users
/** A user in any of X's layouts (see the top), or null (counted). */
export function parseUser(v: unknown, drops: Drops, testOrigin?: string | null): XUser | null {
  if (!isObj(v)) return drops.add('user', 'not-object'), null;
  if (typeof v.__typename === 'string' && v.__typename !== 'User') return drops.add('user', reason(v.__typename)), null;
  const core = isObj(v.core) ? v.core : {};
  const legacy = isObj(v.legacy) ? v.legacy : {};
  const id = xid(v.rest_id) ?? xid(v.id_str) ?? xid(legacy.id_str);
  if (!id) return drops.add('user', 'bad-id'), null;
  const handleRaw = str(core.screen_name) ?? str(legacy.screen_name) ?? str(v.screen_name);
  if (handleRaw !== null && !HANDLE.test(handleRaw)) return drops.add('user', 'bad-handle'), null;
  const ents = isObj(legacy.entities) ? legacy.entities : isObj(v.entities) ? v.entities : {};
  const bioRaw = str(legacy.description, 2000) ?? str(v.description, 2000) ?? (isObj(v.profile_bio) ? str(v.profile_bio.description, 2000) : null);
  const site = arr(isObj(ents.url) ? ents.url.urls : null).find((u) => isObj(u) && link(u.expanded_url)) as Record<string, any> | undefined;
  const loc = isObj(v.location) ? str(v.location.location, 200) : (str(legacy.location, 200) ?? str(v.location, 200));
  const rp = isObj(v.relationship_perspectives) ? v.relationship_perspectives : {};
  // The check mark: a business's (gold), a government's (grey), or a subscriber's (blue).
  const vt = str((isObj(v.verification) ? v.verification.verified_type : null) ?? legacy.verified_type ?? v.verified_type, 40);
  const verified = vt === 'Business' ? 'Verified organization' : vt === 'Government' ? 'Government' : (bool(v.is_blue_verified) ?? bool(legacy.verified) ?? bool(v.verified)) ? 'Verified' : null;
  const priv = isObj(v.privacy) ? bool(v.privacy.protected) : (bool(legacy.protected) ?? bool(v.protected));
  const blocking = bool(rp.blocking) ?? bool(legacy.blocking) ?? bool(v.blocking);
  const requested = bool(legacy.follow_request_sent) ?? bool(v.follow_request_sent);
  const banner = mediaUrl(legacy.profile_banner_url ?? v.profile_banner_url, testOrigin);
  const lab = isObj(v.affiliates_highlighted_label) && isObj(v.affiliates_highlighted_label.label) ? v.affiliates_highlighted_label.label : null;
  const parody = str(v.parody_commentary_fan_label, 40);
  const label = (lab ? str(lab.description, 100) : null) || (parody && parody !== 'None' ? `${parody} account` : null);
  return {
    ...(verified ? { verified } : {}),
    ...(priv ? { protected: true } : {}),
    ...(blocking ? { blocking: true } : {}),
    ...(requested ? { requested: true } : {}),
    ...(banner && /^https:/.test(banner) ? { banner } : {}),
    ...(label ? { label } : {}),
    id,
    handle: handleRaw,
    name: str(core.name, 200) ?? str(legacy.name, 200) ?? str(v.name, 200),
    avatar: mediaUrl(isObj(v.avatar) ? v.avatar.image_url : (legacy.profile_image_url_https ?? v.profile_image_url_https), testOrigin),
    bio: bioRaw ? unescape(expand(bioRaw, isObj(ents.description) ? ents.description.urls : null)) : null,
    location: loc || null,
    website: site ? { url: site.expanded_url, display: str(site.display_url, 200) ?? site.expanded_url } : null,
    createdAt: xDate(core.created_at ?? legacy.created_at ?? v.created_at),
    followers: num(legacy.followers_count ?? v.followers_count),
    following: num(legacy.friends_count ?? v.friends_count),
    posts: num(legacy.statuses_count ?? v.statuses_count),
    followsYou: bool(rp.followed_by) ?? bool(legacy.followed_by) ?? bool(v.followed_by),
    followedByMe: bool(rp.following) ?? bool(legacy.following) ?? bool(v.following),
  };
}

/** The user a profile lookup gave: the page's normalized `{entities: {users}, result}`, `{user: {result}}`, or one user. */
export function parseProfileUser(v: unknown, drops: Drops, testOrigin?: string | null): XUser | null {
  if (!isObj(v)) return drops.add('profile', 'not-object'), null;
  if (isObj(v.entities) && isObj(v.entities.users) && typeof v.result === 'string') return parseUser(v.entities.users[v.result], drops, testOrigin);
  if (isObj(v.user) && isObj(v.user.result)) return parseUser(v.user.result, drops, testOrigin);
  if (isObj(v.data)) return parseProfileUser(v.data, drops, testOrigin);
  if (isObj(v.result)) return parseUser(v.result, drops, testOrigin);
  return parseUser(v, drops, testOrigin);
}

export function userIdentity(u: XUser, selfId: string | null): P.IdentityFact {
  return identityFact({ id: u.id, screenName: u.handle, displayName: u.name, avatarUrl: u.avatar }, selfId);
}

/** What X shows of someone: bio, counts, follows, links, location. Never posts here (those only answer `profile`). */
export function personAbout(u: XUser): P.PersonAbout {
  const links: NonNullable<P.PersonAbout['links']> = [];
  if (u.handle) links.push({ label: 'X', value: `@${u.handle}`, url: `https://x.com/${u.handle}` });
  if (u.website) links.push({ label: 'Website', value: u.website.display, url: u.website.url });
  const counts: NonNullable<P.PersonAbout['counts']> = {
    ...(u.followers !== null ? { followers: u.followers } : {}),
    ...(u.following !== null ? { following: u.following } : {}),
    ...(u.posts !== null ? { posts: u.posts } : {}),
  };
  return {
    ...(u.name ? { displayName: u.name } : {}),
    ...(u.handle ? { handle: u.handle } : {}),
    ...(u.avatar && /^https:/.test(u.avatar) ? { avatar: u.avatar } : {}),
    ...(u.bio ? { bio: u.bio } : {}),
    ...(u.createdAt ? { createdAt: u.createdAt } : {}),
    ...(u.banner ? { banner: u.banner } : {}),
    // How you stand with them, where X said: blocked, following, asked to follow (a protected account), or neither.
    ...(u.blocking ? { relationship: 'blocked' as const } : u.followedByMe ? { relationship: 'following' as const } : u.requested ? { relationship: 'requested' as const } : u.followedByMe === false ? { relationship: 'stranger' as const } : {}),
    ...(u.verified ? { badges: [{ name: u.verified }] } : {}),
    ...(u.followsYou !== null ? { followsYou: u.followsYou } : {}),
    ...(Object.keys(counts).length ? { counts } : {}),
    ...(links.length ? { links } : {}),
    ...(u.location || u.protected || u.label ? { facts: [...(u.location ? [{ label: 'Location', value: u.location }] : []), ...(u.label ? [{ label: 'Label', value: u.label }] : []), ...(u.protected ? [{ label: 'Posts', value: 'Protected: only approved followers see them' }] : [])] } : {}),
  };
}

// -------------------------------------------------------------------- posts
const MEDIA_KIND: Record<string, P.PostMedia['kind']> = { photo: 'image', video: 'video', animated_gif: 'gif' };

interface PostCtx {
  users: Map<string, XUser>;
  drops: Drops;
  testOrigin?: string | null;
}

export { idTime };

/**
 * A post X will not show, as the line X draws in its place: a `TweetTombstone` (its `tombstone.text.text`, less the
 * "Learn more" link's words) or a `TweetUnavailable`. `id` comes from whoever pointed at it (a quote's
 * quoted_status_id_str, a thread entry's id), since the tombstone itself names nothing.
 */
export function unavailablePost(v: unknown, id: string | null): P.PostFact | null {
  if (!id || !isObj(v) || (v.__typename !== 'TweetTombstone' && v.__typename !== 'TweetUnavailable')) return null;
  const t = isObj(v.tombstone) ? v.tombstone : null;
  const raw = t ? (isObj(t.text) ? str(t.text.text, 400) : str(t.text, 400)) : null;
  const words = (raw ?? '').replace(/\s*Learn more\.?\s*$/i, '').trim() || 'This post is unavailable.';
  return { id, url: `https://x.com/i/web/status/${id}`, ts: idTime(id), text: '', unavailable: unescape(words) };
}

/** A card's binding values by key, from GraphQL's list (`[{ key, value }]`) or the older keyed object. */
function bindings(v: unknown): Record<string, Record<string, any>> {
  const out: Record<string, Record<string, any>> = {};
  if (Array.isArray(v)) {
    for (const b of v.slice(0, 200)) if (isObj(b) && typeof b.key === 'string' && isObj(b.value)) out[b.key] = b.value;
  } else if (isObj(v)) for (const k of Object.keys(v).slice(0, 200)) if (isObj(v[k])) out[k] = v[k];
  return out;
}

/** X's poll cards: poll2choice_text_only … poll4choice_text_only, poll2choice_image …, poll2choice_video …. */
const POLL_CARD = /^poll(\d)choice_/;

/**
 * A post's card (`card.legacy`: name, binding_values): a poll (PollFact, the choices numbered from 1 as X numbers
 * them), or a link's preview (PostCard). `urls` are the post's own links, which say where the card's t.co link goes.
 */
export function parseCard(card: unknown, urls: unknown, ctx: PostCtx): { card?: P.PostCard; poll?: P.PollFact; link?: string } {
  const c = isObj(card) ? (isObj(card.legacy) ? card.legacy : card) : null;
  if (!c) return {};
  const full = str(c.name, 120) ?? '';
  const name = full.replace(/^\d+:/, '');
  const b = bindings(c.binding_values);
  const s = (k: string, max = 2000) => (b[k] ? str(b[k]!.string_value, max) : null);
  const img = (...keys: string[]) => {
    for (const k of keys) {
      const u = b[k] && isObj(b[k]!.image_value) ? mediaUrl(b[k]!.image_value.url, ctx.testOrigin) : null;
      if (u && /^https:/.test(u)) return u;
    }
    return null;
  };
  const poll = POLL_CARD.exec(name);
  if (poll) {
    const options: P.PollOptionFact[] = [];
    const counts: Record<string, number> = {};
    for (let i = 1; i <= Math.min(Number(poll[1]), 4); i++) {
      const label = s(`choice${i}_label`, 200);
      if (label === null) continue;
      options.push({ id: String(i), text: unescape(label) });
      const n = num(s(`choice${i}_count`, 20));
      if (n !== null) counts[String(i)] = n;
    }
    if (options.length < 2) return ctx.drops.add('card', 'poll-no-choices'), {};
    const end = s('end_datetime_utc', 40);
    const expires = end ? Date.parse(end) : NaN;
    const final = b.counts_are_final ? bool(b.counts_are_final.boolean_value) : null;
    const mine = s('selected_choice', 4);
    const voters = Object.values(counts).reduce((a, n) => a + n, 0);
    return {
      poll: {
        question: '',
        options,
        ...(Number.isFinite(expires) ? { expires } : {}),
        ...(final || (Number.isFinite(expires) && expires <= Date.now()) ? { ended: true } : {}),
        ...(Object.keys(counts).length ? { counts, voters } : {}),
        ...(mine && options.some((o) => o.id === mine) ? { mine: [mine] } : {}),
      },
    };
  }
  // Where the card goes: its own link is a t.co one, which the post's links expand.
  const short = s('card_url') ?? str(c.url, 2000);
  const expanded = arr(urls).find((u) => isObj(u) && u.url === short && link(u.expanded_url)) as Record<string, any> | undefined;
  let url = expanded ? (expanded.expanded_url as string) : null;
  let title = s('title', 300);
  let description = s('description', 600);
  let site = s('vanity_url', 100) ?? s('domain', 100);
  let image = img('photo_image_full_size_original', 'summary_photo_image_original', 'thumbnail_image_original', 'player_image_original', 'photo_image_full_size_large', 'summary_photo_image_large', 'thumbnail_image_large', 'player_image_large', 'thumbnail_image', 'player_image');
  let size: P.PostCard['size'] = name === 'summary' ? 'small' : 'large';
  let kind: P.PostCard['kind'];
  if (name === 'player') kind = 'player';
  else if (name === 'audiospace') {
    // A Space: its id, opened on X.
    const id = s('id', 40);
    if (!id || !/^\w{1,40}$/.test(id)) return ctx.drops.add('card', 'space-no-id'), {};
    url = `https://x.com/i/spaces/${id}`;
    title = title ?? 'Space';
    site = 'X Spaces';
    kind = 'audio';
    size = 'small';
  } else if (name === 'broadcast' || name === 'periscope_broadcast') {
    url = xUrl(s('broadcast_url')) ?? link(s('url')) ?? url;
    title = s('broadcast_title', 300) ?? title ?? 'Broadcast';
    image = img('broadcast_thumbnail_original', 'broadcast_thumbnail_large', 'broadcast_thumbnail') ?? image;
    site = 'X Live';
    kind = 'live';
  } else if (name === 'app' || name === 'promo_app' || /_app$/.test(name)) {
    kind = 'app';
    title = title ?? s('app_name', 200);
    size = 'small';
  } else if (name === 'unified_card') {
    // One JSON string: components (details, media), destinations (a browser's url), media entities.
    let u: unknown = null;
    try {
      u = JSON.parse(s('unified_card', 60_000) ?? 'null');
    } catch {}
    if (!isObj(u)) return ctx.drops.add('card', 'unified-unreadable'), {};
    const comps = isObj(u.component_objects) ? Object.values(u.component_objects) : [];
    const details = comps.find((x) => isObj(x) && x.type === 'details' && isObj(x.data)) as Record<string, any> | undefined;
    const mediaC = comps.find((x) => isObj(x) && (x.type === 'media' || x.type === 'swipeable_media') && isObj(x.data)) as Record<string, any> | undefined;
    const dests = isObj(u.destination_objects) ? Object.values(u.destination_objects) : [];
    const dest = dests.find((x) => isObj(x) && isObj(x.data) && isObj(x.data.url_data) && link(x.data.url_data.url)) as Record<string, any> | undefined;
    if (details) {
      title = isObj(details.data.title) ? str(details.data.title.content, 300) : null;
      site = isObj(details.data.subtitle) ? str(details.data.subtitle.content, 100) : null;
    }
    if (dest) {
      url = dest.data.url_data.url;
      site = site ?? str(dest.data.url_data.vanity, 100);
    }
    const mid = mediaC ? str(mediaC.data.id ?? (isObj(arr(mediaC.data.media_list)[0]) ? (arr(mediaC.data.media_list)[0] as any).id : null), 40) : null;
    const ent = mid && isObj(u.media_entities) && isObj(u.media_entities[mid]) ? u.media_entities[mid] : null;
    const pic = ent ? mediaUrl(ent.media_url_https, ctx.testOrigin) : null;
    image = pic && /^https:/.test(pic) ? pic : null;
    if (/app/.test(String(u.type))) kind = 'app';
  }
  url = url ?? link(short);
  if (!url) return ctx.drops.add('card', `no-url-${reason(name)}`), {};
  if (!title && !image && !description) return ctx.drops.add('card', `empty-${reason(name)}`), {};
  return {
    link: url,
    card: {
      url,
      ...(title ? { title: unescape(title) } : {}),
      ...(description ? { description: unescape(description) } : {}),
      ...(site ? { site } : {}),
      ...(image ? { image, size } : {}),
      ...(kind ? { kind } : {}),
    },
  };
}

const MD_ESC = /([\\`*_{}\[\]<>#])/g;
const mdText = (t: string) => t.replace(MD_ESC, '\\$1');
const mdUrl = (u: string) => u.replace(/\(/g, '%28').replace(/\)/g, '%29').replace(/\s/g, '%20');

/**
 * An X Article's body as Markdown, from its editor state (Draft.js: `blocks` with a type, style ranges and entity
 * ranges; `entityMap` of links, pictures, embedded posts, dividers and Markdown code). Offsets count UTF-16 units, as
 * a JS string does. Pictures come from the article's `media_entities` by id. Empty when there is nothing to read.
 */
export function articleMarkdown(article: Record<string, any>, ctx: PostCtx): string {
  const cs = isObj(article.content_state) ? article.content_state : null;
  if (!cs || !Array.isArray(cs.blocks)) return '';
  const ents = new Map<string, Record<string, any>>();
  if (Array.isArray(cs.entityMap)) {
    for (const e of cs.entityMap.slice(0, 2000)) if (isObj(e) && isObj(e.value)) ents.set(String(e.key), e.value);
  } else if (isObj(cs.entityMap)) for (const k of Object.keys(cs.entityMap).slice(0, 2000)) if (isObj(cs.entityMap[k])) ents.set(k, cs.entityMap[k]);
  const pics = new Map<string, string>();
  for (const m of arr(article.media_entities).slice(0, 500)) {
    if (!isObj(m) || !isObj(m.media_info)) continue;
    const u = mediaUrl(m.media_info.original_img_url, ctx.testOrigin);
    if (u && /^https:/.test(u)) pics.set(String(m.media_id), u);
  }
  const inline = (blk: Record<string, any>): string => {
    const text = str(blk.text, 20_000) ?? '';
    // Cut at every range's edge; each piece then has one set of styles and at most one link.
    const cuts = new Set<number>([0, text.length]);
    const styles = arr(blk.inlineStyleRanges).filter((r): r is Record<string, any> => isObj(r) && num(r.offset) !== null && num(r.length) !== null).slice(0, 500);
    const links = arr(blk.entityRanges)
      .filter((r): r is Record<string, any> => isObj(r) && num(r.offset) !== null && num(r.length) !== null)
      .slice(0, 500)
      .map((r) => ({ r, e: ents.get(String(r.key)) }))
      .filter((x) => x.e && String(x.e.type).toUpperCase() === 'LINK' && isObj(x.e.data) && link(x.e.data.url));
    for (const r of [...styles, ...links.map((l) => l.r)]) {
      cuts.add(Math.min(r.offset, text.length));
      cuts.add(Math.min(r.offset + r.length, text.length));
    }
    const at = [...cuts].sort((x, y) => x - y);
    let out = '';
    for (let i = 0; i + 1 < at.length; i++) {
      const from = at[i]!;
      const to = at[i + 1]!;
      const piece = text.slice(from, to);
      if (!piece) continue;
      const has = (st: string) => styles.some((r) => String(r.style).toLowerCase() === st && r.offset <= from && r.offset + r.length >= to);
      const l = links.find((x) => x.r.offset <= from && x.r.offset + x.r.length >= to);
      // Emphasis marks hug the words: spaces at the edges stay outside them.
      const m = /^(\s*)([\s\S]*?)(\s*)$/.exec(piece)!;
      let core = mdText(m[2]!);
      if (core) {
        if (has('bold')) core = `**${core}**`;
        if (has('italic')) core = `*${core}*`;
        if (has('strikethrough')) core = `~~${core}~~`;
        if (l) core = `[${core}](${mdUrl(l.e!.data.url)})`;
      }
      out += m[1]! + core + m[3]!;
    }
    return out;
  };
  const out: string[] = [];
  let n = 0;
  let prev = '';
  for (const blk of cs.blocks.slice(0, 5000)) {
    if (!isObj(blk)) continue;
    const type = String(blk.type);
    if (type !== 'ordered-list-item') n = 0;
    let line: string;
    if (type === 'atomic') {
      const range = arr(blk.entityRanges).find((r) => isObj(r)) as Record<string, any> | undefined;
      const e = range ? ents.get(String(range.key)) : undefined;
      const et = e ? String(e.type).toUpperCase() : '';
      const data = e && isObj(e.data) ? e.data : {};
      if (et === 'MEDIA') {
        const ids = arr(data.mediaItems).map((m) => (isObj(m) ? String(m.mediaId ?? m.media_id ?? '') : ''));
        const cap = mdText(str(data.caption, 300) ?? '').replace(/\n/g, ' ');
        line = ids.map((id) => pics.get(id)).filter(Boolean).map((u) => `![${cap}](${mdUrl(u!)})`).join('\n\n');
      } else if (et === 'DIVIDER') line = '---';
      else if (et === 'TWEET' && xid(data.tweetId)) line = `<https://x.com/i/web/status/${data.tweetId}>`;
      else if (et === 'MARKDOWN' && typeof data.markdown === 'string') line = data.markdown.slice(0, 50_000);
      else if (et === 'LINK' && link(data.url)) line = `<${mdUrl(data.url)}>`;
      else continue;
      if (!line) continue;
    } else if (type === 'code-block') line = '```\n' + (str(blk.text, 20_000) ?? '') + '\n```';
    else {
      const t = inline(blk);
      if (type === 'header-one') line = `# ${t}`;
      else if (type === 'header-two') line = `## ${t}`;
      else if (type === 'header-three') line = `### ${t}`;
      else if (type === 'blockquote') line = `> ${t}`;
      else if (type === 'unordered-list-item') line = `- ${t}`;
      else if (type === 'ordered-list-item') line = `${++n}. ${t}`;
      else line = t;
      if (!t.trim() && type !== 'unstyled') continue;
    }
    const list = type === 'unordered-list-item' || type === 'ordered-list-item';
    // List items and quote lines of one run stay together; everything else is a paragraph of its own.
    out.push((out.length ? (list && prev === type) || (type === 'blockquote' && prev === type) ? '\n' : '\n\n' : '') + line);
    prev = type;
  }
  return out.join('').replace(/\n{3,}/g, '\n\n').trim().slice(0, 200_000);
}

/** X's "who can reply" as it comes back on a post (`conversation_control.policy`). */
const REPLY_POLICY: Record<string, P.ReplyGate> = { community: 'following', byinvitation: 'mentioned', verified: 'verified' };

/** A post (Tweet, or TweetWithVisibilityResults around one), with its author noted in ctx.users; or null (counted). */
export function parsePost(v: unknown, ctx: PostCtx, depth = 0): P.PostFact | null {
  if (!isObj(v)) return ctx.drops.add('post', 'not-object'), null;
  if (v.__typename === 'TweetWithVisibilityResults' && isObj(v.tweet)) return parsePost({ __typename: 'Tweet', ...v.tweet }, ctx, depth);
  if (typeof v.__typename === 'string' && v.__typename !== 'Tweet') return ctx.drops.add('post', reason(v.__typename)), null;
  const legacy = isObj(v.legacy) ? v.legacy : null;
  if (!legacy) return ctx.drops.add('post', 'no-legacy'), null;
  const id = xid(v.rest_id) ?? xid(legacy.id_str);
  if (!id) return ctx.drops.add('post', 'bad-id'), null;
  const ts = xDate(legacy.created_at);
  if (ts === null) return ctx.drops.add('post', 'no-time'), null;
  const authorUser = isObj(v.core) && isObj(v.core.user_results) && v.core.user_results.result ? parseUser(v.core.user_results.result, ctx.drops, ctx.testOrigin) : null;
  if (authorUser) ctx.users.set(authorUser.id, { ...ctx.users.get(authorUser.id), ...authorUser });
  const author = authorUser?.id ?? xid(legacy.user_id_str);
  const handle = authorUser?.handle ?? null;

  const media: P.PostMedia[] = [];
  const mediaList = arr(isObj(legacy.extended_entities) ? legacy.extended_entities.media : isObj(legacy.entities) ? legacy.entities.media : null);
  for (const m of mediaList.slice(0, 10)) {
    if (!isObj(m)) continue;
    const url = mediaUrl(m.media_url_https, ctx.testOrigin);
    if (!url || !/^https:/.test(url)) {
      ctx.drops.add('media', 'bad-url');
      continue;
    }
    const info = isObj(m.original_info) ? m.original_info : {};
    const alt = str(m.ext_alt_text, 2000);
    const durationMs = isObj(m.video_info) ? num(m.video_info.duration_millis) : null;
    const kind = MEDIA_KIND[String(m.type)] ?? 'image';
    const play = kind === 'image' ? null : playFile(m.video_info, ctx);
    // What its author (or X) marked it as: X covers these whatever the reader's settings.
    const w = isObj(m.sensitive_media_warning) ? m.sensitive_media_warning : null;
    const warning = w ? (w.graphic_violence ? 'Graphic violence' : w.adult_content ? 'Adult content' : w.other ? 'Sensitive content' : null) : null;
    media.push({ kind, url, ...(num(info.width) ? { width: num(info.width)! } : {}), ...(num(info.height) ? { height: num(info.height)! } : {}), ...(alt ? { alt } : {}), ...(durationMs ? { durationMs } : {}), ...(play ? { play } : {}), ...(warning ? { warning } : {}) });
  }

  const repostRaw = isObj(legacy.retweeted_status_result) ? legacy.retweeted_status_result.result : null;
  const repostOf = repostRaw && depth < 2 ? parsePost(repostRaw, ctx, depth + 1) : null;
  const quoteRaw = isObj(v.quoted_status_result) ? v.quoted_status_result.result : null;
  // A quoted post X will not show is still a quote: the line X draws in its place.
  const quoteOf = quoteRaw && depth < 2 ? (unavailablePost(quoteRaw, xid(legacy.quoted_status_id_str)) ?? parsePost(quoteRaw, ctx, depth + 1)) : null;
  const urlsOf = isObj(legacy.entities) ? legacy.entities.urls : null;
  const noteRaw = isObj(v.note_tweet) && isObj(v.note_tweet.note_tweet_results) ? v.note_tweet.note_tweet_results.result : null;
  const carded = repostOf ? {} : parseCard(v.card, [...arr(urlsOf), ...arr(isObj(noteRaw) && isObj(noteRaw.entity_set) ? noteRaw.entity_set.urls : null)], ctx);
  // An article: its title, its preview as the words, its cover as the picture; the whole body where X sent it.
  const art = !repostOf && isObj(v.article) && isObj(v.article.article_results) && isObj(v.article.article_results.result) ? v.article.article_results.result : null;
  const artTitle = art ? str(art.title, 300) : null;
  const artId = art ? xid(art.rest_id) : null;

  let text = '';
  if (!repostOf) {
    const note = isObj(v.note_tweet) && isObj(v.note_tweet.note_tweet_results) ? v.note_tweet.note_tweet_results.result : null;
    if (isObj(note) && typeof note.text === 'string') text = expand(note.text, isObj(note.entity_set) ? note.entity_set.urls : null);
    else {
      let full = str(legacy.full_text) ?? str(legacy.text) ?? '';
      // A reply's leading @names are not shown (display_text_range starts after them).
      const range = arr(legacy.display_text_range);
      const start = num(range[0]);
      if (start && start > 0) full = Array.from(full).slice(start).join('');
      full = expand(full, isObj(legacy.entities) ? legacy.entities.urls : null);
      // The link X appends for media is the media itself.
      for (const m of mediaList) if (isObj(m) && typeof m.url === 'string' && m.url) full = full.split(m.url).join('');
      // So is the link to a quoted post.
      if (quoteOf && isObj(legacy.quoted_status_permalink) && typeof legacy.quoted_status_permalink.url === 'string') full = full.split(legacy.quoted_status_permalink.url).join('');
      text = full;
    }
    text = unescape(text).trim();
    // The link a card previews is the card: X leaves it out of the words when it ends them.
    if (carded.link && text.endsWith(carded.link)) text = text.slice(0, -carded.link.length).trim();
    if (art && artTitle) {
      // The words of an article's post are only its own link.
      if (/^https?:\/\/\S+$/.test(text)) text = '';
      const preview = str(art.preview_text, 2000);
      if (!text && preview) text = unescape(preview).trim();
      const cover = isObj(art.cover_media) && isObj(art.cover_media.media_info) ? art.cover_media.media_info : null;
      const coverUrl = cover ? mediaUrl(cover.original_img_url, ctx.testOrigin) : null;
      if (!media.length && coverUrl && /^https:/.test(coverUrl)) media.push({ kind: 'image', url: coverUrl, ...(num(cover!.original_img_width) ? { width: num(cover!.original_img_width)! } : {}), ...(num(cover!.original_img_height) ? { height: num(cover!.original_img_height)! } : {}) });
    }
  }
  const article = art && artTitle ? articleMarkdown(art, ctx) : '';
  const note = isObj(v.birdwatch_pivot) && isObj(v.birdwatch_pivot.subtitle) ? str(v.birdwatch_pivot.subtitle.text, 4000) : null;
  const noteUrl = note ? xUrl(v.birdwatch_pivot.destinationUrl) : null;
  const ec = isObj(v.edit_control) ? v.edit_control : null;
  const edited = !!ec && ((xid(ec.initial_tweet_id) !== null && ec.initial_tweet_id !== id) || (arr(ec.edit_tweet_ids).length > 1 && arr(ec.edit_tweet_ids)[0] !== id));
  const comm = isObj(v.community_results) && isObj(v.community_results.result) ? v.community_results.result : null;
  const commId = comm ? (xid(comm.id_str) ?? xid(comm.rest_id)) : null;
  const commName = comm ? str(comm.name, 200) : null;
  const cc = isObj(legacy.conversation_control) ? legacy.conversation_control : isObj(v.conversation_control) ? v.conversation_control : null;
  const gate = cc ? REPLY_POLICY[String(cc.policy).toLowerCase().replace(/[^a-z]/g, '')] : undefined;

  const replyId = xid(legacy.in_reply_to_status_id_str);
  const root = xid(legacy.conversation_id_str);
  const replyAuthor = xid(legacy.in_reply_to_user_id_str);
  const views = isObj(v.views) ? num(v.views.count) : null;
  const liked = bool(legacy.favorited);
  const reposted = bool(legacy.retweeted);
  const bookmarked = bool(legacy.bookmarked);
  // The language X says it is in ('und' when it cannot tell; 'qme' media only, 'qht' hashtags only).
  const lang = typeof legacy.lang === 'string' && /^[a-z]{2,3}(-[A-Za-z0-9]{2,8})?$/.test(legacy.lang) ? legacy.lang : null;
  const counts: NonNullable<P.PostFact['counts']> = {
    ...(num(legacy.reply_count) !== null ? { replies: num(legacy.reply_count)! } : {}),
    ...(num(legacy.retweet_count) !== null ? { reposts: num(legacy.retweet_count)! } : {}),
    ...(num(legacy.favorite_count) !== null ? { likes: num(legacy.favorite_count)! } : {}),
    ...(num(legacy.quote_count) !== null ? { quotes: num(legacy.quote_count)! } : {}),
    ...(views !== null ? { views } : {}),
    ...(num(legacy.bookmark_count) ? { bookmarks: num(legacy.bookmark_count)! } : {}),
  };
  return {
    id,
    url: handle ? `https://x.com/${handle}/status/${id}` : `https://x.com/i/web/status/${id}`,
    ts,
    ...(author ? { author } : {}),
    text,
    ...(replyId ? { replyTo: { id: replyId, ...(replyAuthor ? { author: replyAuthor } : {}) } } : {}),
    ...(repostOf ? { repostOf } : {}),
    ...(quoteOf ? { quoteOf } : {}),
    ...(Object.keys(counts).length ? { counts } : {}),
    ...(media.length ? { media } : {}),
    ...(root ? { root } : {}),
    // A bookmark is said only when there is one: every post would carry `bookmarked: false` otherwise.
    ...(liked !== null || reposted !== null || bookmarked ? { viewer: { ...(liked !== null ? { liked } : {}), ...(reposted !== null ? { reposted } : {}), ...(bookmarked ? { bookmarked } : {}) } } : {}),
    ...(lang ? { lang } : {}),
    ...(art && artTitle ? { title: unescape(artTitle) } : {}),
    ...(article ? { article } : {}),
    ...(commId && commName ? { place: { id: commId, name: commName, url: `https://x.com/i/communities/${commId}` } } : {}),
    ...(gate ? { replies: gate } : {}),
    ...(carded.poll ? { poll: carded.poll } : carded.card ? { card: carded.card } : {}),
    ...(note ? { note: { text: unescape(note), ...(noteUrl ? { url: noteUrl } : {}) } } : {}),
    ...(edited ? { edited: true } : {}),
    // An article opens as an article.
    ...(art && artTitle && artId && !article ? { card: { url: `https://x.com/i/article/${artId}`, title: unescape(artTitle), site: 'X Article' } } : {}),
  };
}

/** A <video> can play these by itself; X's other variant is an HLS playlist (application/x-mpegURL), which most cannot. */
const PLAY_MIME = new Set(['video/mp4', 'video/webm']);
/** Enough for a phone or a column of a page (X's 720p files run about 2 Mbit/s); above it only when nothing else is. */
const PLAY_BITRATE = 2_500_000;
/** The file to play from a media's `video_info.variants`: the best one at or under PLAY_BITRATE, else the smallest. */
function playFile(info: unknown, ctx: PostCtx): P.PostMedia['play'] | null {
  if (!isObj(info)) return null;
  const files = arr(info.variants)
    .filter((x): x is Record<string, any> => isObj(x) && PLAY_MIME.has(String(x.content_type)))
    .map((x) => ({ url: mediaUrl(x.url, ctx.testOrigin), mime: String(x.content_type), rate: num(x.bitrate) ?? 0 }))
    .filter((x) => x.url && /^https:/.test(x.url));
  if (!files.length) return null;
  files.sort((x, y) => y.rate - x.rate);
  const pick = files.find((x) => x.rate <= PLAY_BITRATE) ?? files[files.length - 1]!;
  // Its size is in its path: …/vid/avc1/1280x720/….
  const dim = /\/(\d{2,5})x(\d{2,5})\//.exec(pick.url!);
  return { url: pick.url!, mime: pick.mime, ...(dim ? { width: Number(dim[1]), height: Number(dim[2]) } : {}) };
}

// ---------------------------------------------------------------- timelines
interface Entry {
  entryId: string;
  content: Record<string, any>;
  /** The entry's sort index (on the notifications timeline, its time in ms). */
  sortIndex?: string;
}
/** A cursor: as an entry's content, or an item's itemContent (as on a post's page and inside modules). */
function cursorOf(content: Record<string, any>): { type: string; value: string | null } | null {
  const c = content.entryType === 'TimelineTimelineCursor' || content.__typename === 'TimelineTimelineCursor' || content.itemType === 'TimelineTimelineCursor' ? content : isObj(content.itemContent) && (content.itemContent.__typename === 'TimelineTimelineCursor' || content.itemContent.itemType === 'TimelineTimelineCursor') ? content.itemContent : null;
  if (!c) return null;
  return { type: typeof c.cursorType === 'string' ? c.cursorType : '', value: typeof c.value === 'string' && c.value.length <= 2000 ? c.value : null };
}
interface Timeline {
  entries: Entry[];
  pinned: Entry[];
  top: string | null;
  bottom: string | null;
  /** Every other entry-level cursor by its type (ShowMoreThreads, ShowMoreThreadsPrompt, …). */
  cursors: Record<string, string>;
  /** What TimelineAddToModule instructions add to a module already shown (a page of a thread's more replies). */
  added: Entry[];
}
/** The entries of a URT timeline, in order, from the instructions that add them; and its cursors. */
function entriesOf(timeline: unknown, drops: Drops, kind: string): Timeline {
  const out: Timeline = { entries: [], pinned: [], top: null, bottom: null, cursors: {}, added: [] };
  const t = isObj(timeline) && isObj(timeline.timeline) && !Array.isArray(timeline.instructions) ? timeline.timeline : timeline;
  if (!isObj(t) || !Array.isArray(t.instructions)) {
    drops.add(kind, 'no-instructions');
    return out;
  }
  const take = (e: unknown, into: Entry[]) => {
    if (!isObj(e) || !isObj(e.content)) return drops.add(kind, 'bad-entry');
    const content = e.content;
    const c = cursorOf(content);
    if (c) {
      if (c.value && c.type === 'Top') out.top = c.value;
      else if (c.value && c.type === 'Bottom') out.bottom = c.value;
      else if (c.value && /^\w{1,40}$/.test(c.type) && !(c.type in out.cursors)) out.cursors[c.type] = c.value;
      return;
    }
    into.push({ entryId: typeof e.entryId === 'string' ? e.entryId : '', content, ...(typeof e.sortIndex === 'string' && e.sortIndex.length <= 40 ? { sortIndex: e.sortIndex } : {}) });
  };
  for (const ins of t.instructions.slice(0, 50)) {
    if (!isObj(ins)) continue;
    if (ins.type === 'TimelineAddEntries' || Array.isArray(ins.entries)) for (const e of arr(ins.entries).slice(0, 500)) take(e, out.entries);
    else if (ins.type === 'TimelinePinEntry') take(ins.entry, out.pinned);
    else if (ins.type === 'TimelineReplaceEntry') take(ins.entry, out.entries);
    else if (ins.type === 'TimelineAddToModule' && Array.isArray(ins.moduleItems)) {
      // The items as a module's: `{ entryId, item: { itemContent, clientEventInfo } }` each.
      out.added.push({ entryId: typeof ins.moduleEntryId === 'string' ? ins.moduleEntryId : '', content: { entryType: 'TimelineTimelineModule', items: ins.moduleItems.slice(0, 500) } });
    }
  }
  return out;
}
/**
 * The item contents of an entry: one for an item, each of a module's. Cursors inside a module (a thread's "Show
 * replies", ShowMore) are no item: they are left out (`cursors` counts them).
 */
function itemsOf(e: Entry, cursors?: { n: number }): { item: Record<string, any>; element: string }[] {
  const c = e.content;
  const element = isObj(c.clientEventInfo) && typeof c.clientEventInfo.element === 'string' ? c.clientEventInfo.element : '';
  if (isObj(c.itemContent)) return cursorOf(c) ? [] : [{ item: c.itemContent, element }];
  const out: { item: Record<string, any>; element: string }[] = [];
  for (const it of arr(c.items).slice(0, 50)) {
    const inner = isObj(it) && isObj(it.item) ? it.item : null;
    if (!inner || !isObj(inner.itemContent)) continue;
    if (cursorOf(inner)) {
      if (cursors) cursors.n++;
      continue;
    }
    out.push({ item: inner.itemContent, element: isObj(inner.clientEventInfo) && typeof inner.clientEventInfo.element === 'string' ? inner.clientEventInfo.element : element });
  }
  return out;
}

const SHORT: Partial<Record<P.FeedItemType, [mine: string, other: string]>> = {
  like: ['liked your post', 'liked a post you were mentioned in'],
  repost: ['reposted your post', 'reposted a post you were mentioned in'],
};
const ICON_TYPE: Record<string, P.FeedItemType> = { heart_icon: 'like', retweet_icon: 'repost', person_icon: 'follow' };

/**
 * One page of the notifications timeline as feed messages, one per actor (feed.ts): likes and reposts per post and
 * person, follows per person, replies, mentions and quotes per post, anything else in X's words per person (or X).
 */
export function parseNotifications(timeline: unknown, selfId: string | null, drops: Drops, testOrigin?: string | null): FeedPage {
  const users = new Map<string, XUser>();
  const ctx: PostCtx = { users, drops, testOrigin };
  const { entries, pinned, top, bottom } = entriesOf(timeline, drops, 'feed');
  const out: FeedEntry[] = [];
  const seen = new Set<string>();
  const add = (e: FeedEntry) => {
    if (seen.has(e.nativeId)) return;
    seen.add(e.nativeId);
    out.push(e);
  };
  for (const entry of [...pinned, ...entries]) {
    for (const { item, element } of itemsOf(entry)) {
      if (item.__typename === 'TimelineNotification' || item.itemType === 'TimelineNotification') notification(item, selfId, ctx, add, entry.sortIndex);
      else if (item.__typename === 'TimelineTweet' || item.itemType === 'TimelineTweet') tweetItem(item, element, selfId, ctx, add);
      else drops.add('feed', `item-${reason(String(item.__typename ?? item.itemType ?? 'none'))}`);
    }
  }
  const times = out.map((e) => e.ts);
  return { entries: out, users, top, bottom, oldest: times.length ? Math.min(...times) : null };
}

/**
 * A notification's time: `timestamp_ms` as a number, a string of digits or a date string, else its entry's sort index
 * when that reads as a time in ms (as it does on X's notifications timeline).
 */
export function notificationTime(v: unknown, sortIndex?: string): number | null {
  const n = typeof v === 'number' && Number.isFinite(v) ? v : typeof v === 'string' && /^\d{9,17}$/.test(v) ? Number(v) : null;
  // Milliseconds as X documents it; seconds or microseconds read as the same moment.
  const ms = n === null ? null : n < 1e11 ? n * 1000 : n >= 1e14 ? Math.floor(n / 1000) : Math.floor(n);
  const direct = okTime(ms) ?? (typeof v === 'string' && v.length <= 40 && /^\d{4}-\d\d-\d\d/.test(v) ? okTime(Date.parse(v)) : null);
  if (direct !== null) return direct;
  return sortIndex && /^\d{13}$/.test(sortIndex) ? okTime(Number(sortIndex)) : null;
}
/** What a timestamp was like, for the drop counts: its type and form, never its value. */
const timeForm = (v: unknown): string =>
  v === undefined ? 'missing' : v === null ? 'null' : typeof v === 'string' ? (/^\d+$/.test(v) ? `digits${v.length}` : `string${Math.min(v.length, 40)}`) : typeof v === 'number' ? (Number.isFinite(v) ? `number${String(Math.trunc(Math.abs(v))).length}` : 'number-nan') : typeof v;

function notification(n: Record<string, any>, selfId: string | null, ctx: PostCtx, add: (e: FeedEntry) => void, sortIndex?: string) {
  const { drops } = ctx;
  const nid = typeof n.id === 'string' && NID.test(n.id) ? n.id : null;
  if (!nid) return drops.add('notification', 'bad-id');
  const ts = notificationTime(n.timestamp_ms, sortIndex);
  if (ts === null) return drops.add('notification', `no-time-${timeForm(n.timestamp_ms)}`);
  const tpl = isObj(n.template) ? n.template : {};
  const actors: XUser[] = [];
  for (const ref of arr(tpl.from_users).slice(0, 100)) {
    const r = isObj(ref) && isObj(ref.user_results) ? ref.user_results.result : null;
    const u = r ? parseUser(r, drops, ctx.testOrigin) : (drops.add('notification', 'bad-user'), null);
    if (!u) continue;
    ctx.users.set(u.id, { ...ctx.users.get(u.id), ...u });
    actors.push(u);
  }
  const posts: P.PostFact[] = [];
  for (const ref of arr(tpl.target_objects).slice(0, 20)) {
    const r = isObj(ref) && isObj(ref.tweet_results) ? ref.tweet_results.result : null;
    if (!r) continue; // a user or list target: nothing to show of it
    const p = parsePost(r, ctx);
    if (p) posts.push(p);
  }
  const text = isObj(n.rich_message) ? str(n.rich_message.text, 1000) : null;
  const url = isObj(n.notification_url) ? (xUrl(n.notification_url.url) ?? undefined) : undefined;
  let type: P.FeedItemType = ICON_TYPE[String(n.notification_icon)] ?? 'other';
  if ((type === 'like' || type === 'repost') && (!posts.length || !actors.length)) type = 'other';
  if (type === 'follow' && !actors.length) type = 'other';

  if (type === 'like' || type === 'repost') {
    for (const post of posts)
      for (const u of actors) {
        const [mine, other] = SHORT[type]!;
        add({ nativeId: `${type}:${post.id}:${u.id}`, type, actor: u.id, ts, kind: 'system', body: !post.author || post.author === selfId ? mine : other, item: { type, post, url: url ?? post.url } });
      }
    return;
  }
  if (type === 'follow') {
    for (const u of actors) add({ nativeId: `follow:${u.id}`, type, actor: u.id, ts, kind: 'system', body: 'followed you', item: { type, url: u.handle ? `https://x.com/${u.handle}` : (url ?? undefined) } });
    return;
  }
  if (!text) return drops.add('notification', 'no-text');
  const item: P.FeedItem = { type: 'other', text, ...(posts[0] ? { post: posts[0] } : {}), ...(url ? { url } : {}) };
  if (!actors.length) add({ nativeId: `other:${nid}:-`, type: 'other', actor: X_ACTOR, ts, kind: 'system', body: text, item });
  for (const u of actors) add({ nativeId: `other:${nid}:${u.id}`, type: 'other', actor: u.id, ts, kind: 'system', body: text, item });
}

function tweetItem(item: Record<string, any>, element: string, selfId: string | null, ctx: PostCtx, add: (e: FeedEntry) => void) {
  const r = isObj(item.tweet_results) ? item.tweet_results.result : null;
  if (!r) return ctx.drops.add('feed', 'no-tweet');
  if (isObj(item.promotedMetadata)) return ctx.drops.add('feed', 'promoted');
  const theirs = parsePost(r, ctx);
  if (!theirs) return;
  if (!theirs.author) return ctx.drops.add('feed', 'no-author');
  // X names the kind in the entry's client event (user_replied_to_your_tweet, user_quoted_your_tweet, user_mentioned_you);
  // else the post says it.
  let type: P.FeedItemType;
  if (/quote/i.test(element)) type = 'quote';
  else if (/repl/i.test(element)) type = 'reply';
  else if (/mention/i.test(element)) type = 'mention';
  else if (theirs.quoteOf && (!selfId || theirs.quoteOf.author === selfId)) type = 'quote';
  else if (theirs.replyTo && selfId && theirs.replyTo.author === selfId) type = 'reply';
  else type = 'mention';
  const post = type === 'quote' ? theirs.quoteOf : undefined;
  add({
    nativeId: `${type}:${theirs.id}`,
    type,
    actor: theirs.author,
    ts: theirs.ts,
    kind: 'text',
    body: theirs.text,
    item: { type, theirs, ...(post ? { post } : {}), url: theirs.url },
  });
}

/** The feed messages as chat facts. */
export function feedMessage(e: FeedEntry, selfId: string | null): P.MessageFact {
  return {
    nativeId: e.nativeId,
    conversation: feedConvId(selfId),
    author: e.actor,
    ts: e.ts,
    kind: e.kind,
    body: e.body,
    ...(e.type === 'reply' || e.type === 'mention' ? { mentionsSelf: true } : {}),
    extra: { feed: e.item },
  };
}

export function feedConversation(selfId: string | null): P.ConversationFact {
  return { nativeId: feedConvId(selfId), shape: 'channel', variant: 'feed', name: 'Notifications' };
}

export function xActorIdentity(): P.IdentityFact {
  return { nativeId: X_ACTOR, displayName: 'X' };
}

// ----------------------------------------------------------------- profiles
/** A profile's Posts tab: the pinned post first (`pinned`), then the posts newest first, at most PROFILE_POSTS. */
export function parseUserTweets(timeline: unknown, drops: Drops, testOrigin?: string | null): { posts: P.PostFact[]; users: Map<string, XUser> } {
  const users = new Map<string, XUser>();
  const ctx: PostCtx = { users, drops, testOrigin };
  let t = timeline;
  // The page's own call gives the timeline; a raw answer has it under data.user.result.timeline(_v2).timeline.
  if (isObj(t) && isObj(t.data)) t = t.data;
  if (isObj(t) && isObj(t.user) && isObj(t.user.result)) {
    const res = t.user.result;
    t = isObj(res.timeline) ? res.timeline.timeline : isObj(res.timeline_v2) ? res.timeline_v2.timeline : null;
  }
  const { entries, pinned } = entriesOf(t, drops, 'posts');
  const out: P.PostFact[] = [];
  const ids = new Set<string>();
  const take = (e: Entry, isPinned: boolean) => {
    if (/^promoted-/.test(e.entryId)) return;
    for (const { item } of itemsOf(e)) {
      if (item.__typename !== 'TimelineTweet' && item.itemType !== 'TimelineTweet') continue;
      if (isObj(item.promotedMetadata)) continue;
      const r = isObj(item.tweet_results) ? item.tweet_results.result : null;
      const p = r ? parsePost(r, ctx) : (drops.add('posts', 'no-tweet'), null);
      if (!p || ids.has(p.id)) continue;
      ids.add(p.id);
      out.push(isPinned ? { ...p, pinned: true } : p);
    }
  };
  for (const e of pinned) take(e, true);
  const rest: P.PostFact[] = [];
  const before = out.length;
  for (const e of entries) take(e, false);
  rest.push(...out.splice(before));
  rest.sort((a, b) => b.ts - a.ts);
  return { posts: [...out, ...rest].slice(0, PROFILE_POSTS), users };
}

// ------------------------------------------------------------------ threads
/** At most this many reply chains, and posts in one chain, from one page of a post's thread. */
export const THREAD_CHAINS = 100;
export const CHAIN_POSTS = 20;
const isTweetItem = (item: Record<string, any>) => item.__typename === 'TimelineTweet' || item.itemType === 'TimelineTweet';
/** Entries that are no part of the conversation: ads, and "Discover more" (posts X picked, not replies). */
const AWAY = /^(promoted-|tweetdetailrelatedtweets-|who-to-follow-|label-|pivot-)/;

/**
 * A post's page (TweetDetail) as the thread it shows (feed.ts PostThread): the posts before `focalId` (the
 * `tweet-<id>` items above it) are what it answers, oldest first; each conversation module after it is one reply
 * chain, in X's order, the focal post's author continuing first. On a page of more replies (`paged`: a cursor was
 * given) the focal post may be absent and every chain is a reply; without one, a page without it is an error. Posts
 * that are gone (tombstones, unavailable) keep their place above the focal post as X's line for them (`unavailable`); in a reply chain they are dropped and counted.
 */
export function parseTweetDetail(timeline: unknown, focalId: string, drops: Drops, testOrigin?: string | null, paged = false): { thread: P.PostThread; users: Map<string, XUser> } {
  const users = new Map<string, XUser>();
  const ctx: PostCtx = { users, drops, testOrigin };
  let t = timeline;
  // The page's call gives the timeline; a raw answer has it under data.threaded_conversation_with_injections_v2.
  if (isObj(t) && isObj(t.data)) t = t.data;
  if (isObj(t) && isObj(t.threaded_conversation_with_injections_v2)) t = t.threaded_conversation_with_injections_v2;
  const tl = entriesOf(t, drops, 'thread');
  const ids = new Set<string>();
  const inner = { n: 0 };
  /** The posts of an entry, each once. */
  const postsOf = (e: Entry): P.PostFact[] => {
    const out: P.PostFact[] = [];
    // A post of its own entry (`tweet-<id>`: what the focal post answers) that X will not show keeps its place, as
    // the line X draws there; inside a reply chain it is left out.
    const eid = /^tweet-(\d{1,25})$/.exec(e.entryId)?.[1] ?? null;
    for (const { item } of itemsOf(e, inner)) {
      if (isObj(item.promotedMetadata)) continue;
      if (item.itemType === 'TimelineTombstone' || item.__typename === 'TimelineTombstone') {
        const info = isObj(item.tombstoneInfo) ? item.tombstoneInfo : null;
        const gone = eid && !ids.has(eid) ? unavailablePost({ __typename: 'TweetTombstone', tombstone: { text: info ? (isObj(info.richText) ? info.richText : info.text) : null } }, eid) : null;
        if (gone) {
          ids.add(gone.id);
          out.push(gone);
        } else drops.add('thread', 'tombstone');
        continue;
      }
      if (!isTweetItem(item)) {
        drops.add('thread', `item-${reason(String(item.__typename ?? item.itemType ?? 'none'))}`);
        continue;
      }
      const r = isObj(item.tweet_results) ? item.tweet_results.result : null;
      const p = r ? ((eid && !ids.has(eid) ? unavailablePost(r, eid) : null) ?? parsePost(r, ctx)) : (drops.add('thread', 'no-tweet'), null);
      if (!p || ids.has(p.id)) continue;
      ids.add(p.id);
      out.push(p);
    }
    return out;
  };
  const isModule = (e: Entry) => e.content.entryType === 'TimelineTimelineModule' || e.content.__typename === 'TimelineTimelineModule' || Array.isArray(e.content.items);

  const kept = [...tl.pinned, ...tl.entries].filter((e) => !AWAY.test(e.entryId) && !isObj(e.content.promotedMetadata));
  const parsed = kept.map((e) => ({ module: isModule(e), posts: postsOf(e) }));
  const focalAt = parsed.findIndex((x) => !x.module && x.posts.some((p) => p.id === focalId));
  const focal = focalAt >= 0 ? parsed[focalAt]!.posts.find((p) => p.id === focalId) : undefined;
  if (!focal && !paged) throw new Error('X did not give this post');
  // The post asked for is one X will not show: its line is the answer, as an error (there is no thread to draw).
  if (focal?.unavailable && !paged) throw new Error(`X did not give this post: ${focal.unavailable}`);
  const ancestors: P.PostFact[] = [];
  const replies: P.PostFact[][] = [];
  parsed.forEach((x, i) => {
    if (!x.posts.length || i === focalAt) return;
    if (!x.module && focalAt >= 0 && i < focalAt) ancestors.push(...x.posts);
    else replies.push(x.posts.slice(0, CHAIN_POSTS));
  });
  for (const e of tl.added) {
    const chain = postsOf(e);
    if (chain.length) replies.push(chain.slice(0, CHAIN_POSTS));
  }
  // The focal post's author going on with their own thread first, as X shows it (X sends it first too).
  const own = (c: P.PostFact[]) => !!focal?.author && c[0]!.author === focal.author && c[0]!.replyTo?.id === focal.id;
  const ordered = [...replies.filter(own), ...replies.filter((c) => !own(c))].slice(0, THREAD_CHAINS);
  const more = tl.bottom ?? tl.cursors.ShowMoreThreads ?? tl.cursors.ShowMoreThreadsPrompt ?? null;
  return { thread: { ...(focal ? { focal } : {}), ancestors, replies: ordered, more }, users };
}

// -------------------------------------------------------- answering on X
/**
 * The post `publish` made, from what the page answered (raw.ts PublishReply): the post read back alone when that
 * worked, else sendTweet's own normalized post (flat: the post's legacy fields at the top, its author as an id), else
 * the least that is known (its id, your text, now). Never null: once X made the post, the answer is that post.
 */
export function parsePublished(reply: unknown, text: string, self: { id: string | null; handle: string | null }, drops: Drops, testOrigin?: string | null): { post: P.PostFact; users: Map<string, XUser> } | null {
  const users = new Map<string, XUser>();
  const ctx: PostCtx = { users, drops, testOrigin };
  if (!isObj(reply)) return null;
  const id = xid(reply.id);
  if (!id) return null;
  const withUrl = (p: P.PostFact): P.PostFact => (p.url.includes('/i/web/') && self.handle && (!p.author || p.author === self.id) ? { ...p, url: `https://x.com/${self.handle}/status/${id}` } : p);
  const back = isObj(reply.tweet) ? reply.tweet.result : null;
  const read = back ? parsePost(back, ctx) : null;
  if (read && read.id === id) return { post: withUrl(read), users };
  if (back) drops.add('published', read ? 'other-post' : 'unread');
  const made = isObj(reply.created) && isObj(reply.created.entities) && isObj(reply.created.entities.tweets) ? reply.created.entities.tweets[id] : null;
  if (isObj(made)) {
    const legacy = { ...made, user_id_str: xid(made.user_id_str) ?? xid(made.user) ?? undefined };
    const p = parsePost({ __typename: 'Tweet', rest_id: id, legacy }, ctx);
    if (p) return { post: withUrl(p), users };
  }
  drops.add('published', 'bare');
  return { post: withUrl({ id, url: `https://x.com/i/web/status/${id}`, ts: Date.now(), ...(self.id ? { author: self.id } : {}), text }), users };
}

/** Who may reply, as the composer's own option names it (`conversation_control`); everyone is no option at all. */
export const REPLY_CONTROL: Record<string, ReplyControl | null> = { everyone: null, following: 'my_network', mentioned: 'by_invitation', verified: 'verified' };
/**
 * What X's composer takes on one post (its uploader and help pages): up to 4 pictures, or one GIF, or one video, of
 * these types. The uploader shrinks a picture over 5 MB itself and refuses a GIF over 15 MB; the bytes cross to the
 * page in one message, so all of a post's files together stay under 40 MB here (X allows longer videos).
 */
export const POST_MEDIA = {
  images: 4,
  types: { 'image/png': 'image', 'image/jpeg': 'image', 'image/webp': 'image', 'image/gif': 'gif', 'video/mp4': 'video', 'video/quicktime': 'video' } as Record<string, 'image' | 'gif' | 'video'>,
  gifBytes: 15 * 1024 * 1024,
  totalBytes: 40 * 1024 * 1024,
};
/** Why X would not take these files on one post, or null. */
/** X's polls: 2 to 4 choices of at most 25 characters, open from 5 minutes to 7 days, with words and nothing else. */
export const POST_POLL = { min: 2, max: 4, chars: 25, minMinutes: 5, maxMinutes: 7 * 24 * 60 } as const;
/** Why X would not take this poll, in a sentence; null when it would. */
export function postPollProblem(poll: unknown, hasMedia: boolean, quoting: boolean, text: string): string | null {
  const p = poll as { options?: unknown; minutes?: unknown } | null;
  if (!p || !Array.isArray(p.options) || !p.options.every((o) => typeof o === 'string')) return 'not a poll';
  const options = (p.options as string[]).map((o) => o.trim());
  if (options.length < POST_POLL.min || options.length > POST_POLL.max) return `A poll on X has ${POST_POLL.min} to ${POST_POLL.max} choices.`;
  if (options.some((o) => !o)) return 'Every choice of a poll needs words.';
  if (options.some((o) => Array.from(o).length > POST_POLL.chars)) return `A choice on X is at most ${POST_POLL.chars} characters.`;
  if (typeof p.minutes !== 'number' || !Number.isInteger(p.minutes) || p.minutes < POST_POLL.minMinutes || p.minutes > POST_POLL.maxMinutes) return 'A poll on X runs from 5 minutes to 7 days.';
  if (hasMedia) return 'A poll on X goes without pictures or video.';
  if (quoting) return 'A poll on X cannot quote a post.';
  if (!text.trim()) return 'A poll needs a question.';
  return null;
}

export function postMediaProblem(files: { name: string; mime: string; size: number }[]): string | null {
  if (!files.length) return null;
  const kinds = files.map((f) => POST_MEDIA.types[String(f.mime).toLowerCase()]);
  const bad = files.find((_, i) => !kinds[i]);
  if (bad) return `X takes pictures (PNG, JPEG, WebP), a GIF or a video (MP4, MOV) on a post, not ${bad.mime || 'that file'}`;
  const images = kinds.filter((k) => k === 'image').length;
  if (images !== files.length) {
    if (files.length > 1) return 'X takes up to 4 pictures, or one GIF, or one video on a post';
  } else if (images > POST_MEDIA.images) return `X takes at most ${POST_MEDIA.images} pictures on a post`;
  if (kinds[0] === 'gif' && files[0]!.size > POST_MEDIA.gifBytes) return 'X takes a GIF of at most 15 MB';
  const total = files.reduce((n, f) => n + (Number(f.size) || 0), 0);
  if (total > POST_MEDIA.totalBytes) return 'too big to post from here: at most 40 MB of pictures or video on one post';
  return null;
}

/**
 * Who liked or reposted a post, one page (the Favoriters or Retweeters timeline): the people in X's order (ranked:
 * the page asks with `enableRanking`), with their followers, whether you follow them and they you, and a check mark
 * (blue or legacy); `more` the Bottom cursor. A page with nobody on it ends the list (`more` null): X gives a Bottom
 * cursor even on its last, empty page, and an empty timeline for a post that is not yours (only its author sees likes).
 */
export function parseReactors(timeline: unknown, drops: Drops, testOrigin?: string | null): { page: P.ReactorsPage; users: Map<string, XUser> } {
  const users = new Map<string, XUser>();
  let t = timeline;
  if (isObj(t) && isObj(t.data)) t = t.data;
  for (const k of ['favoriters_timeline', 'retweeters_timeline']) if (isObj(t) && isObj(t[k])) t = t[k].timeline;
  const tl = entriesOf(t, drops, 'reactors');
  const who: P.ReactorsPage['who'] = [];
  for (const e of [...tl.pinned, ...tl.entries]) {
    for (const { item } of itemsOf(e)) {
      if (item.itemType !== 'TimelineUser' && item.__typename !== 'TimelineUser') {
        drops.add('reactors', `item-${reason(String(item.__typename ?? item.itemType ?? 'none'))}`);
        continue;
      }
      const raw = isObj(item.user_results) ? item.user_results.result : null;
      const u = raw ? parseUser(raw, drops, testOrigin) : (drops.add('reactors', 'no-user'), null);
      if (!u || users.has(u.id)) continue;
      users.set(u.id, u);
      const r = raw as Record<string, any>;
      const verified = r.is_blue_verified === true || (isObj(r.verification) && r.verification.verified === true) || (isObj(r.legacy) && r.legacy.verified === true);
      who.push({
        id: u.id,
        ...(u.followers !== null ? { followers: u.followers } : {}),
        ...(u.followedByMe !== null ? { following: u.followedByMe } : {}),
        ...(u.followsYou !== null ? { followsYou: u.followsYou } : {}),
        ...(verified ? { verified: true } : {}),
      });
    }
  }
  return { page: { who, more: who.length ? tl.bottom : null }, users };
}

/**
 * One page of a user-list timeline (`FollowersYouKnow`, `Following`, `Followers`): `TimelineUser` items and a Bottom
 * cursor. X often returns a `0|...` Bottom cursor on its last page (and a Bottom cursor even on an empty last page);
 * either ends the walk (`more: null`).
 */
export function parseFollows(timeline: unknown, drops: Drops, testOrigin?: string | null): { users: XUser[]; more: string | null } {
  let t = timeline;
  if (isObj(t) && isObj(t.data)) t = t.data;
  if (isObj(t) && isObj(t.user) && isObj(t.user.result)) t = t.user.result;
  if (isObj(t) && isObj(t.timeline)) t = t.timeline;
  if (isObj(t) && isObj(t.timeline)) t = t.timeline;
  const tl = entriesOf(t, drops, 'follows');
  const seen = new Set<string>();
  const users: XUser[] = [];
  for (const e of [...tl.pinned, ...tl.entries]) {
    for (const { item } of itemsOf(e)) {
      if (item.itemType !== 'TimelineUser' && item.__typename !== 'TimelineUser') {
        drops.add('follows', `item-${reason(String(item.__typename ?? item.itemType ?? 'none'))}`);
        continue;
      }
      const raw = isObj(item.user_results) ? item.user_results.result : null;
      const u = raw ? parseUser(raw, drops, testOrigin) : (drops.add('follows', 'no-user'), null);
      if (!u || seen.has(u.id)) continue;
      seen.add(u.id);
      users.push(u);
    }
  }
  const more = users.length && tl.bottom && !/^0\|/.test(tl.bottom) ? tl.bottom : null;
  return { users, more };
}

// ------------------------------------------------------------ home timelines
/** At most this many posts above one in a home conversation, and items in a page. */
export const HOME_ABOVE = 10;
export const HOME_ITEMS = 100;
/** How many posts a home read asks for by default, and at most. */
export const HOME_COUNT = 20;
export const HOME_COUNT_MAX = 40;
/** X's social-context kinds (`contextType`) as a HomeReason's kind; any other is 'other'. */
const CONTEXT_KIND: Record<string, NonNullable<P.HomeReason['kind']>> = { Like: 'like', Follow: 'follow', Conversation: 'reply', Pin: 'pinned', Community: 'community', Topic: 'topic' };
/** Paths on x.com that are no person's profile. */
const NOT_PEOPLE = new Set(['home', 'i', 'search', 'explore', 'settings', 'messages', 'notifications', 'intent', 'share', 'hashtag', 'login', 'signup', 'tos', 'privacy', 'compose']);

/**
 * The one person a social context's link names: X's deep link `twitter://user?id=<id>` (or `?screen_name=`), or a
 * profile on x.com; a handle only when this page knows whose it is. Null when it names a list, a topic, a community or
 * nobody.
 */
function reasonWho(landing: unknown, users: Map<string, XUser>): string | null {
  const url = isObj(landing) ? str(landing.url, 2000) : null;
  if (!url) return null;
  const byId = /^twitter:\/\/user\?(?:[^#]*&)?(?:id|user_id)=(\d{1,25})(?:&|$)/.exec(url);
  if (byId) return byId[1]!;
  let handle = /^twitter:\/\/user\?(?:[^#]*&)?screen_name=(\w{1,50})(?:&|$)/.exec(url)?.[1] ?? null;
  if (!handle) {
    const place = xUrl(url);
    const path = place ? /^https:\/\/(?:[\w-]+\.)?(?:x|twitter)\.com\/(\w{1,50})\/?(?:[?#].*)?$/.exec(place) : null;
    if (path && !NOT_PEOPLE.has(path[1]!.toLowerCase())) handle = path[1]!;
  }
  if (!handle) return null;
  const h = handle.toLowerCase();
  for (const u of users.values()) if (u.handle?.toLowerCase() === h) return u.id;
  return null;
}

/** A post's social-context line (`socialContext` on its item): X's words, what kind of line it is, whom it names. */
function homeReason(sc: unknown, users: Map<string, XUser>, drops: Drops): P.HomeReason | undefined {
  if (!isObj(sc)) return undefined;
  if (sc.type === 'TimelineTopicContext' || (isObj(sc.topic) && sc.type !== 'TimelineGeneralContext')) {
    const name = isObj(sc.topic) ? str(sc.topic.name, 200) : null;
    return name ? { text: name, kind: 'topic' } : (drops.add('home', 'reason-no-text'), undefined);
  }
  const text = str(sc.text, 300)?.trim();
  if (!text) return drops.add('home', 'reason-no-text'), undefined;
  const kind = CONTEXT_KIND[String(sc.contextType)] ?? 'other';
  const who = kind === 'topic' || kind === 'community' ? null : reasonWho(sc.landingUrl, users);
  return { text, kind, ...(who ? { who } : {}) };
}

/**
 * One page of a home timeline (HomeTimeline: For you; HomeLatestTimeline: Following) as X shows it: each `tweet-<id>`
 * entry an item, a `home-conversation-<id>` module one item whose post is its last and `above` the ones before it
 * (oldest first), reposts as the reposter's post with `repostOf`, the social-context line as `reason`. Ads
 * (`promoted-…`, `promotedMetadata`), who to follow, topics, prompts and every other module or item that is not a post
 * are left out and counted (`home.promoted`, `home.module-who-to-follow`, `home.item-TimelineMessagePrompt`), and so are
 * posts that are gone (`home.tombstone`). `more` is the Bottom cursor (null on a page of nothing but cursors: the end),
 * `top` the Top one. `named`: the people the
 * reasons name (each needs an identity before the page goes to the hub; `users` has those this page knows).
 */
export function parseHome(timeline: unknown, drops: Drops, testOrigin?: string | null): { page: P.HomePage; users: Map<string, XUser>; named: string[] } {
  const users = new Map<string, XUser>();
  const ctx: PostCtx = { users, drops, testOrigin };
  let t = timeline;
  // The page's call gives the timeline; a raw answer has it under data.home.home_timeline_urt.
  if (isObj(t) && isObj(t.data)) t = t.data;
  if (isObj(t) && isObj(t.home)) t = t.home;
  if (isObj(t) && isObj(t.home_timeline_urt)) t = t.home_timeline_urt;
  const tl = entriesOf(t, drops, 'home');
  const ids = new Set<string>();
  /** A post item's post, or null (counted): ads, tombstones and anything that is not a post. */
  const postOf = (item: Record<string, any>): P.PostFact | null => {
    if (isObj(item.promotedMetadata)) return drops.add('home', 'promoted'), null;
    if (item.itemType === 'TimelineTombstone' || item.__typename === 'TimelineTombstone') return drops.add('home', 'tombstone'), null;
    if (!isTweetItem(item)) return drops.add('home', `item-${reason(String(item.__typename ?? item.itemType ?? 'none'))}`), null;
    const r = isObj(item.tweet_results) ? item.tweet_results.result : null;
    if (!r) return drops.add('home', 'no-tweet'), null;
    if (isObj(r) && r.__typename === 'TweetTombstone') return drops.add('home', 'tombstone'), null;
    return parsePost(r, ctx);
  };
  const isModule = (e: Entry) => e.content.entryType === 'TimelineTimelineModule' || e.content.__typename === 'TimelineTimelineModule' || Array.isArray(e.content.items);
  /** The kind of entry an id names, for the drop counts: `who-to-follow-1234` is who-to-follow. */
  const prefix = (id: string) => reason(id.replace(/-[\w]*\d[\w-]*$/, '')) || 'none';
  const pending: { item: P.HomeItem; sc: unknown }[] = [];
  for (const e of [...tl.pinned, ...tl.entries]) {
    if (/^promoted-/.test(e.entryId) || isObj(e.content.promotedMetadata) || (isObj(e.content.itemContent) && isObj(e.content.itemContent.promotedMetadata))) {
      drops.add('home', 'promoted');
      continue;
    }
    if (isModule(e)) {
      if (!/^home-conversation-/.test(e.entryId) && e.content.displayType !== 'VerticalConversation') {
        drops.add('home', `module-${prefix(e.entryId)}`);
        continue;
      }
      const posts: P.PostFact[] = [];
      let sc: unknown;
      for (const { item } of itemsOf(e)) {
        const p = postOf(item);
        if (!p || ids.has(p.id)) continue;
        posts.push(p);
        // The line X shows over the conversation: the latest one among its posts.
        if (isObj(item.socialContext)) sc = item.socialContext;
      }
      if (!posts.length) continue;
      for (const p of posts) ids.add(p.id);
      const post = posts.at(-1)!;
      const above = posts.slice(0, -1).slice(-HOME_ABOVE);
      pending.push({ item: { post, ...(above.length ? { above } : {}) }, sc: sc ?? e.content.socialContext });
      continue;
    }
    if (!isObj(e.content.itemContent)) {
      if (!cursorOf(e.content)) drops.add('home', `entry-${prefix(e.entryId)}`);
      continue;
    }
    const item = e.content.itemContent;
    const post = postOf(item);
    if (!post || ids.has(post.id)) continue;
    ids.add(post.id);
    pending.push({ item: { post }, sc: item.socialContext ?? e.content.socialContext });
  }
  // The reasons last: a person a line names may be an author further down the page.
  const named = new Set<string>();
  const items = pending.slice(0, HOME_ITEMS).map(({ item, sc }) => {
    const r = homeReason(sc, users, drops);
    if (r?.who) named.add(r.who);
    return r ? { ...item, reason: r } : item;
  });
  // A page with nothing but cursors is the end (X still gives a Bottom cursor); one whose entries were all left out
  // (ads, who to follow) is not.
  const more = tl.entries.length || tl.pinned.length ? tl.bottom : null;
  return { page: { items, more, top: tl.top }, users, named: [...named] };
}

// ------------------------------------------------------------ your likes
/** How many posts a likes read asks for by default, and at most. */
export const LIKES_COUNT = 20;
export const LIKES_COUNT_MAX = 100;
/**
 * One page of the account's Likes tab (Likes, `user.result.timeline.timeline`), newest like first: each `tweet-<id>`
 * entry a liked post. X gives no time for a like: the entries' sort indexes are the read's own time with a counter
 * (docs/x.md "Your likes"), so no item has `likedAt`. Ads and anything that is not a post are left out and counted
 * (`likes.promoted`, `likes.item-…`), so are posts that are gone (`likes.tombstone`). `more` is the Bottom cursor (null on a page of nothing but cursors: the
 * end), `top` the Top one.
 */
export function parseLikes(timeline: unknown, drops: Drops, testOrigin?: string | null): { page: P.LikesPage; users: Map<string, XUser> } {
  const users = new Map<string, XUser>();
  const ctx: PostCtx = { users, drops, testOrigin };
  let t = timeline;
  // The page's own call gives the timeline; a raw answer has it under data.user.result.timeline.timeline.
  if (isObj(t) && isObj(t.data)) t = t.data;
  if (isObj(t) && isObj(t.user) && isObj(t.user.result)) {
    const res = t.user.result;
    t = isObj(res.timeline) ? res.timeline.timeline : isObj(res.timeline_v2) ? res.timeline_v2.timeline : null;
  }
  const tl = entriesOf(t, drops, 'likes');
  const ids = new Set<string>();
  const items: P.LikedPost[] = [];
  for (const e of tl.entries) {
    if (/^promoted-/.test(e.entryId) || isObj(e.content.promotedMetadata)) {
      drops.add('likes', 'promoted');
      continue;
    }
    for (const { item } of itemsOf(e)) {
      if (isObj(item.promotedMetadata)) {
        drops.add('likes', 'promoted');
        continue;
      }
      if (item.itemType === 'TimelineTombstone' || item.__typename === 'TimelineTombstone') {
        drops.add('likes', 'tombstone');
        continue;
      }
      if (!isTweetItem(item)) {
        drops.add('likes', `item-${reason(String(item.__typename ?? item.itemType ?? 'none'))}`);
        continue;
      }
      const r = isObj(item.tweet_results) ? item.tweet_results.result : null;
      if (!r) {
        drops.add('likes', 'no-tweet');
        continue;
      }
      if (isObj(r) && r.__typename === 'TweetTombstone') {
        drops.add('likes', 'tombstone');
        continue;
      }
      const post = parsePost(r, ctx);
      if (!post || ids.has(post.id)) continue;
      ids.add(post.id);
      items.push({ post });
    }
  }
  const more = tl.entries.length ? tl.bottom : null;
  return { page: { items, more, top: tl.top }, users };
}

// ------------------------------------------------------------ what was said
/** What x-state.json keeps of the feed: cursors and ids only. */
export interface FeedKept {
  /** The newest page's Top cursor: the next read asks only for what is newer. */
  top?: string;
  /** The newest notification time announced (ms). */
  newestMs?: number;
  /** Message ids announced lately (an aggregated like comes again with each new liker). */
  ids?: string[];
  /** Native user ids of mutuals (you follow them and they follow you), from syncFollowing. */
  mutuals?: string[];
  /** Native user ids you follow, from the last complete syncFollowing pass. */
  following?: string[];
  /** ms epoch when the last complete syncFollowing pass finished. */
  followingAt?: number;
}
const KEEP_IDS = 2000;
const KEEP_FOLLOWS = 10_000;
/** A message is live (it may notify) only when newer than what was announced and this fresh. */
export const LIVE_MS = 15 * 60_000;

/**
 * What the feed has told the hub, so each page gives only what is new: the conversation once, identities when they
 * change, a person's profile at most once a day (kept in memory only), and messages, live only when newer than the
 * newest announced, under 15 minutes old and not announced before.
 */
export class FeedTracker {
  top: string | null;
  newestMs: number;
  readonly ids: Set<string>;
  mutuals: string[];
  following: string[];
  followingAt: number | null;
  private readonly people = new Map<string, string>();
  private readonly aboutAt = new Map<string, number>();
  private convSent = false;
  /** Counts for the status: messages and profiles announced since the start. */
  items = 0;
  abouts = 0;

  constructor(kept: FeedKept = {}) {
    this.top = typeof kept.top === 'string' && kept.top ? kept.top : null;
    this.newestMs = typeof kept.newestMs === 'number' && Number.isFinite(kept.newestMs) ? kept.newestMs : 0;
    this.ids = new Set((Array.isArray(kept.ids) ? kept.ids : []).filter((x): x is string => typeof x === 'string').slice(-KEEP_IDS));
    const cleanIds = (xs: unknown) => [...new Set((Array.isArray(xs) ? xs : []).filter((x): x is string => typeof x === 'string' && XID.test(x)))].slice(0, KEEP_FOLLOWS);
    this.mutuals = cleanIds(kept.mutuals);
    this.following = cleanIds(kept.following);
    this.followingAt = typeof kept.followingAt === 'number' && Number.isFinite(kept.followingAt) && kept.followingAt > 0 ? kept.followingAt : null;
  }

  /** A fresh account: nothing read yet. */
  get fresh(): boolean {
    return !this.top && !this.newestMs;
  }

  /** Everything is announced again (resync, or the hub reconnected). */
  forget() {
    this.people.clear();
    this.aboutAt.clear();
    this.convSent = false;
  }

  conversation(selfId: string | null): P.AdapterEvent[] {
    if (this.convSent) return [];
    this.convSent = true;
    return [{ t: 'conversation', conversation: feedConversation(selfId) }];
  }

  identities(users: Iterable<XUser>, selfId: string | null): P.AdapterEvent[] {
    const out: P.AdapterEvent[] = [];
    for (const u of users) {
      const fact = userIdentity(u, selfId);
      const fp = JSON.stringify(fact);
      if (this.people.get(u.id) === fp) continue;
      this.people.set(u.id, fp);
      out.push({ t: 'identity', identity: fact });
    }
    return out;
  }

  /**
   * Bare identities (`{ nativeId }`) for people known here only by id (a home reason's "Ann Lee liked" links to her id
   * alone), unless announced already: the hub keeps what it knows of them and fills in the rest when they are seen.
   */
  stubs(ids: Iterable<string>, selfId: string | null): P.AdapterEvent[] {
    const out: P.AdapterEvent[] = [];
    for (const id of ids) {
      if (this.people.has(id) || id === selfId || !XID.test(id)) continue;
      this.people.set(id, 'stub');
      out.push({ t: 'identity', identity: { nativeId: id } });
    }
    return out;
  }

  /** One page's events, in the order the hub needs them: the conversation, people, profiles, then messages oldest first. */
  page(p: FeedPage, opts: { selfId: string | null; now: number; backfill: boolean; /** A page further back: its Top cursor is not the newest. */ older?: boolean }): P.AdapterEvent[] {
    const out: P.AdapterEvent[] = [...this.conversation(opts.selfId), ...this.identities(p.users.values(), opts.selfId)];
    if (p.entries.some((e) => e.actor === X_ACTOR) && !this.people.has(X_ACTOR)) {
      this.people.set(X_ACTOR, 'x');
      out.push({ t: 'identity', identity: xActorIdentity() });
    }
    const actors = new Set(p.entries.map((e) => e.actor));
    for (const id of actors) {
      const u = p.users.get(id);
      if (!u || id === opts.selfId) continue;
      if (opts.now - (this.aboutAt.get(id) ?? 0) < ABOUT_EVERY_MS) continue;
      this.aboutAt.set(id, opts.now);
      this.abouts++;
      out.push({ t: 'personAbout', who: id, about: personAbout(u), ts: opts.now });
    }
    const before = this.newestMs;
    for (const e of [...p.entries].sort((a, b) => a.ts - b.ts)) {
      const live = !opts.backfill && e.ts > before && opts.now - e.ts < LIVE_MS && !this.ids.has(e.nativeId);
      this.ids.delete(e.nativeId);
      this.ids.add(e.nativeId);
      this.items++;
      out.push({ t: 'message', message: feedMessage(e, opts.selfId), live });
      if (e.ts > this.newestMs) this.newestMs = e.ts;
    }
    while (this.ids.size > KEEP_IDS) this.ids.delete(this.ids.values().next().value!);
    if (p.top && !opts.older) this.top = p.top;
    return out;
  }

  /** The full following list as a `relationships` event, once a complete syncFollowing pass has run. */
  relationshipsEvent(): P.AdapterEvent[] {
    if (this.followingAt === null) return [];
    return [{ t: 'relationships', list: this.following.map((identity) => ({ identity, relationship: 'following' as const })) }];
  }

  /**
   * Apply a `syncFollowing` pass: emit identities and profiles for every followed account, update cached mutuals
   * (`followsYou === true`), and — only when the walk reached the end cleanly (`complete`) — replace the authoritative
   * following list and emit a `relationships` event so the hub drops anyone unfollowed since.
   */
  updateFollows(list: XUser[], opts: { selfId: string | null; now: number; complete: boolean }): { events: P.AdapterEvent[]; following: number; mutuals: number } {
    const seen = new Set<string>();
    const valid: XUser[] = [];
    for (const u of list) {
      if (u.id === opts.selfId || seen.has(u.id)) continue;
      seen.add(u.id);
      // Every entry from our own Following timeline is someone we follow, even if X omits `following` on a row.
      valid.push(u.followedByMe === null ? { ...u, followedByMe: true } : u);
    }
    const out: P.AdapterEvent[] = [...this.identities(valid, opts.selfId)];
    for (const u of valid) {
      this.aboutAt.set(u.id, opts.now);
      this.abouts++;
      out.push({ t: 'personAbout', who: u.id, about: personAbout(u), ts: opts.now });
    }
    const mutualIds = valid.filter((u) => u.followsYou === true).map((u) => u.id);
    if (opts.complete) {
      this.following = valid.map((u) => u.id).slice(0, KEEP_FOLLOWS);
      this.mutuals = mutualIds.slice(0, KEEP_FOLLOWS);
      this.followingAt = opts.now;
      out.push(...this.relationshipsEvent());
    } else if (mutualIds.length) {
      this.mutuals = [...new Set([...this.mutuals, ...mutualIds])].slice(0, KEEP_FOLLOWS);
    }
    return { events: out, following: valid.length, mutuals: mutualIds.length };
  }

  /** Keep cached following/mutuals in sync after a live follow, unfollow or block. */
  noteFollow(id: string, following: boolean) {
    if (!XID.test(id)) return;
    if (following) {
      if (this.followingAt !== null && !this.following.includes(id) && this.following.length < KEEP_FOLLOWS) this.following.push(id);
    } else {
      this.following = this.following.filter((x) => x !== id);
      this.mutuals = this.mutuals.filter((x) => x !== id);
    }
  }

  /**
   * Passively emit `personAbout` for users already present in a Home timeline (authors, quoted authors) without extra
   * network requests, throttled to once per `ABOUT_EVERY_MS` per user.
   */
  passiveAbouts(users: Iterable<XUser>, opts: { selfId: string | null; now: number }): P.AdapterEvent[] {
    const out: P.AdapterEvent[] = [];
    for (const u of users) {
      if (u.id === opts.selfId) continue;
      if (!u.bio && !u.website && u.followers === null && u.followsYou === null) continue;
      if (opts.now - (this.aboutAt.get(u.id) ?? 0) < ABOUT_EVERY_MS) continue;
      this.aboutAt.set(u.id, opts.now);
      this.abouts++;
      out.push({ t: 'personAbout', who: u.id, about: personAbout(u), ts: opts.now });
    }
    return out;
  }

  /**
   * Seed following and mutuals from an official X Data Archive (`following.js`, optional `follower.js`) with zero
   * network requests, emitting bare identity stubs and the authoritative `relationships` snapshot.
   */
  importArchive(followingIds: string[], followerIds: string[] | null, opts: { selfId: string | null; now: number }): { events: P.AdapterEvent[]; following: number; mutuals: number } {
    const following = [...new Set(followingIds.filter((id) => XID.test(id) && id !== opts.selfId))].slice(0, KEEP_FOLLOWS);
    let mutuals: string[];
    if (followerIds) {
      const followers = new Set(followerIds.filter((id) => XID.test(id) && id !== opts.selfId));
      mutuals = following.filter((id) => followers.has(id)).slice(0, KEEP_FOLLOWS);
    } else {
      const fset = new Set(following);
      mutuals = this.mutuals.filter((id) => fset.has(id));
    }
    this.following = following;
    this.mutuals = mutuals;
    this.followingAt = opts.now;
    const events: P.AdapterEvent[] = [...this.stubs(following, opts.selfId), ...this.relationshipsEvent()];
    return { events, following: following.length, mutuals: mutuals.length };
  }

  kept(): FeedKept {
    return {
      ...(this.top ? { top: this.top } : {}),
      ...(this.newestMs ? { newestMs: this.newestMs } : {}),
      ids: [...this.ids],
      ...(this.mutuals.length ? { mutuals: this.mutuals } : {}),
      ...(this.followingAt !== null ? { following: this.following, followingAt: this.followingAt } : {}),
    };
  }
}

/**
 * Parse an official X Data Archive `data/following.js` or `data/follower.js` file
 * (`window.YTD.following.part0 = [ { "following": { "accountId": "..." } }, ... ]`) into valid numeric user ids.
 */
export function parseArchiveJs(text: string): string[] {
  const idx = text.indexOf('[');
  if (idx < 0) throw new Error('archive file does not contain a JSON array');
  const trimmed = text.slice(idx).trim().replace(/;+\s*$/, '');
  const parsed = JSON.parse(trimmed);
  if (!Array.isArray(parsed)) throw new Error('archive file root is not an array');
  const seen = new Set<string>();
  const out: string[] = [];
  for (const row of parsed) {
    if (!isObj(row)) continue;
    const inner = isObj(row.following) ? row.following : isObj(row.follower) ? row.follower : row;
    const id = xid(inner.accountId ?? inner.id);
    if (id && !seen.has(id)) {
      seen.add(id);
      out.push(id);
      if (out.length >= KEEP_FOLLOWS) break;
    }
  }
  return out;
}
