/**
 * A network's notifications about your posts, and posts themselves (docs/feed.md). X's notifications (who liked,
 * reposted, replied to or quoted your posts, mentioned or followed you) arrive as messages in one read-only
 * conversation per account, variant 'feed'; a person's recent posts arrive in their profile (PersonAbout.posts); an
 * account's home timelines (Following, For you) are read a page at a time on request (the `home` command, HomePage).
 */

import type { MediaUrl } from './adapter.ts';
import type { PollFact } from './poll.ts';

/** What happened, one actor at a time. `other`: anything else X notifies about, in X's own words (`text`). */
export type FeedItemType = 'like' | 'repost' | 'reply' | 'mention' | 'quote' | 'follow' | 'other';
export const FEED_ITEM_TYPES: readonly FeedItemType[] = ['like', 'repost', 'reply', 'mention', 'quote', 'follow', 'other'];

/** A picture or video in a post. `url` is the full picture (for a video, its poster frame). */
export interface PostMedia {
  kind: 'image' | 'video' | 'gif';
  url: MediaUrl;
  width?: number;
  height?: number;
  alt?: string;
  /** A video's or GIF's length in ms, where the network says (X: video_info.duration_millis). */
  durationMs?: number;
  /**
   * The file a video or GIF plays from, where the network gives one a <video> can play by itself (X: the largest MP4 of
   * video_info.variants; an X GIF is a silent MP4 that loops). Absent: only the poster is shown, and the post opens on
   * the network to play it.
   */
  play?: { url: MediaUrl; mime: string; width?: number; height?: number };
  /** The network's warning on this picture or video ("Adult content", "Graphic violence"): it stays covered until opened. */
  warning?: string;
}

/**
 * A link's preview under a post, as the network drew it (X's cards: a summary with a small or a large picture, a
 * player, a Space or a broadcast, an app). The page shows the title, the site and the picture, and opens `url`.
 */
export interface PostCard {
  /** Where it goes: http(s) only. */
  url: string;
  title?: string;
  description?: string;
  /** The site's name as the network shows it ("example.com"). */
  site?: string;
  image?: MediaUrl;
  /** `large`: the picture over the words; `small`: a thumbnail beside them. */
  size?: 'large' | 'small';
  /** What it links to when not a page: something that plays (YouTube), sound (a Space), a live broadcast, an app. */
  kind?: 'player' | 'audio' | 'live' | 'app';
}

/** A note other people added under a post (X's Community Notes), in the network's words. */
export interface PostNote {
  text: string;
  /** Where the note and its sources are read. */
  url?: string;
}

/**
 * One post as the network shows it. `author` is a native identity id (an identity fact for it comes first). A
 * repost is the reposter's post with `repostOf` the original and `text` empty; a quote has `quoteOf`.
 */
export interface PostFact {
  /** The network's id for the post (X: the tweet's rest id). */
  id: string;
  /** Where it opens on the network: https://x.com/<handle>/status/<id>. */
  url: string;
  /** ms epoch. */
  ts: number;
  author?: string;
  /** Plain text with links expanded, as the network shows it (X: a long post's whole text). */
  text: string;
  /** It answers this post (its id, and its author's native id where known). */
  replyTo?: { id: string; author?: string };
  repostOf?: PostFact;
  quoteOf?: PostFact;
  counts?: { replies?: number; reposts?: number; likes?: number; quotes?: number; views?: number; bookmarks?: number };
  media?: PostMedia[];
  /** Pinned at the top of its author's profile. */
  pinned?: boolean;
  /** The thread it belongs to: the id of the thread's first post (X: conversation_id_str). */
  root?: string;
  /** What the account that read it has done to it (X: legacy.favorited, legacy.retweeted). */
  viewer?: PostViewer;
  /** The language it is written in, as the network says (X: legacy.lang; 'und' when it cannot tell). */
  lang?: string;
  // What other networks' posts have and X's do not (dither-chat docs/feed.md "One card for every network"). Each is
  // optional; a card draws whichever are there, so a network that brings them needs no card of its own.
  /** A title apart from the words (Reddit, Lemmy, Hacker News, Discourse, YouTube, a forum post, a Substack post). */
  title?: string;
  /** A content warning or spoiler line shown before the words, which stay folded until opened (Mastodon, Misskey; Reddit's NSFW and spoiler; Substack's paywall). */
  warning?: string;
  /** Where it was posted when that is not its author's own profile: a subreddit, a community, a channel, a forum, a publication. */
  place?: { id: string; name: string; url?: string };
  /**
   * A long-form post's whole body as Markdown (CommonMark: headings, emphasis, links, pictures as `![alt](url)`, quotes,
   * lists, code, rules), for networks whose posts are articles (Substack, LessWrong). Sent only where the whole post is
   * read (its thread); `text` stays the short preview a card shows. Links and pictures are http(s) only.
   */
  article?: string;
  /** Who may reply, when the author limited it (X's "who can reply", Bluesky's thread gates). */
  replies?: ReplyGate;
  /** An event (Luma, Partiful; docs/events.md): when, where, who hosts, who is going as the site shows it. */
  event?: EventFact;
  /** The preview of a link in it (X's card). Never beside `poll`: on X a poll is the card. */
  card?: PostCard;
  /**
   * A poll in it (poll.ts, as a message's): `question` is '' where the post's words are the question (X). Votes are
   * counted by the network; `mine` is what the reading account chose. Voting is the `postVote` command.
   */
  poll?: PollFact;
  /** A note readers added under it (X's Community Notes). */
  note?: PostNote;
  /** Its author changed it after posting (X: this id is a later edit of the post). */
  edited?: boolean;
  /**
   * The post itself is not shown, and these are the network's words for why ("This Post is from an account that no
   * longer exists.", "You're unable to view this Post because this account owner limits who can view their Posts.").
   * `text` is '' then, `ts` is the post's time where its id tells it, else 0, and the page draws the line in its place.
   */
  unavailable?: string;
  /**
   * Only some of its readers may see it, and the reading account is not one of them (Patreon: a post for a tier you
   * are not in). `text` is what the network shows anyone (a teaser, or ''), and the card draws the lock and the words.
   */
  locked?: PostLock;
  /** Files attached to it that are not pictures or video (Patreon: audio, PDFs, zips). */
  files?: PostFile[];
}

/** Why a post is locked to the reader (PostFact.locked). */
export interface PostLock {
  /** The network's words for who may see it ("Join Gold to unlock", "For paid members"). */
  reason: string;
  /** The least a month that unlocks it, in the currency's smallest unit, where the network says. */
  minAmount?: number;
  /** ISO 4217 code for `minAmount` ('USD'). */
  currency?: string;
  /** Where to unlock it on the network. */
  url?: string;
}

/** A file on a post (PostFact.files): audio, a document, an archive. */
export interface PostFile {
  name: string;
  url: MediaUrl;
  mime?: string;
  bytes?: number;
  /** Audio's length in ms, where the network says. */
  durationMs?: number;
}

/** What a viewer who has not RSVP'd is shown about who is coming. */
export type EventGuestsShown = 'all' | 'sample' | 'count' | 'hidden';
export const EVENT_GUESTS_SHOWN: readonly EventGuestsShown[] = ['all', 'sample', 'count', 'hidden'];

export type EventRsvp = 'going' | 'maybe' | 'interested' | 'waitlist' | 'pending' | 'declined' | 'invited';
export const EVENT_RSVPS: readonly EventRsvp[] = ['going', 'maybe', 'interested', 'waitlist', 'pending', 'declined', 'invited'];

export interface EventPlace {
  name?: string;
  address?: string;
  city?: string;
  lat?: number;
  lng?: number;
  /** A map or venue link. */
  url?: string;
}

export interface EventFact {
  /** ms since epoch. */
  start: number;
  end?: number;
  /** IANA zone the event was made in. */
  timeZone?: string;
  /** Absent when the site hides the address until you RSVP. */
  place?: EventPlace;
  online?: boolean;
  /** Native identity ids of the hosts (identity facts sent first). */
  hosts: string[];
  /** Guests counted, as the site shows the count (going only). */
  going?: number;
  /** Native identity ids of guests the site showed this viewer, in the site's order. */
  guests?: string[];
  guestsShown: EventGuestsShown;
  /** "Free", "$20", "Sold out"… as the site words it. */
  price?: string;
  /** The account's own RSVP, null when none. */
  rsvp?: EventRsvp | null;
  /** The account is a host. */
  hosting?: boolean;
  /** The event's conversation, when the account can see one (comments, blasts, chat): its nativeId. */
  conversation?: string;
  /** A public .ics for the event. */
  ics?: string;
  /** Tags or categories as the site names them. */
  tags?: string[];
}

/**
 * An RSVP sent from here (the kind's chat interface, `{ t: 'action', action: 'rsvp', args }`): visible to the host and the
 * guests, so it is a `manage` write in dither-accounts and the page asks first. reply.result: the event's PostFact as it
 * now stands, or {}.
 */
export interface EventRsvpArgs {
  eventId: string;
  status: EventRsvpChoice;
  note?: string;
}
/** What can be sent as an RSVP. */
export type EventRsvpChoice = 'going' | 'maybe' | 'declined' | 'interested';
export const EVENT_RSVP_CHOICES: readonly EventRsvpChoice[] = ['going', 'maybe', 'declined', 'interested'];

/** Whether a site showed this viewer who is coming by name (a guest list, whole or in part). */
export const guestsNamed = (e: Pick<EventFact, 'guestsShown'>): boolean => e.guestsShown === 'all' || e.guestsShown === 'sample';

/**
 * A post with no guest named on a hidden guest list (docs/events.md "Who is going"): when `guestsShown` is 'count' or
 * 'hidden' its `guests` go, here and in the posts it holds. The extractors send none then; the hub drops them again
 * before anything is kept, as a second line of defence. The same post back when there was nothing to drop.
 */
export function withoutHiddenGuests(p: PostFact): PostFact {
  const e = p.event;
  const drop = !!e && !guestsNamed(e) && e.guests !== undefined;
  const repostOf = p.repostOf && withoutHiddenGuests(p.repostOf);
  const quoteOf = p.quoteOf && withoutHiddenGuests(p.quoteOf);
  if (!drop && repostOf === p.repostOf && quoteOf === p.quoteOf) return p;
  const out: PostFact = { ...p, ...(repostOf ? { repostOf } : {}), ...(quoteOf ? { quoteOf } : {}) };
  if (drop) {
    const { guests: _gone, ...rest } = e!;
    out.event = rest;
  }
  return out;
}

/** An event conversation's native id (docs/events.md "Conversations"), and back. */
export const eventConvNativeId = (eventId: string) => `event:${eventId}`;
export const eventOfConv = (nativeId: string) => (nativeId.startsWith('event:') ? nativeId.slice(6) : null);

/** Who may reply to a new post: everyone, people the author follows, people mentioned in it, verified accounts. */
export type ReplyGate = 'everyone' | 'following' | 'mentioned' | 'verified';
export const REPLY_GATES: readonly ReplyGate[] = ['everyone', 'following', 'mentioned', 'verified'];

/** What you have done to a post. */
export interface PostViewer {
  liked?: boolean;
  reposted?: boolean;
  /** Saved to the account's own bookmarks: private, the author is not told. */
  bookmarked?: boolean;
}

/**
 * Done to a post (capability 'postActions', the `postAct` command). `bookmark` and `unbookmark` only where the adapter
 * also says 'postBookmarks'.
 */
export type PostAct = 'like' | 'unlike' | 'repost' | 'unrepost' | 'bookmark' | 'unbookmark';
export const POST_ACTS: readonly PostAct[] = ['like', 'unlike', 'repost', 'unrepost', 'bookmark', 'unbookmark'];

/**
 * Who liked or reposted a post, a page (capability 'postReactors', the `postReactors` command): native identity ids, in the
 * network's order (X ranks them when asked: `enableRanking`), with what it said of each. Identity facts come first.
 */
export interface ReactorsPage {
  who: { id: string; followers?: number; following?: boolean; followsYou?: boolean; verified?: boolean }[];
  /** Ask again with this cursor for more, or null. */
  more: string | null;
}

/**
 * A feed message's meaning, in its MessageFact's `extra.feed`. One message per actor: three people liking a post
 * are three messages (nativeId `like:<post id>:<user id>`), each authored by the one who did it, so each person's
 * profile and history hold what they did.
 *
 * Message ids by type: `like:<post>:<user>`, `repost:<post>:<user>`, `follow:<user>`, `reply:<their post>`,
 * `mention:<their post>`, `quote:<their post>`, `other:<the network's notification id>:<user or '-'>`.
 * like, repost, follow and other are kind 'system' with a short body ("liked your post"); reply, mention and quote
 * are kind 'text' with their post's text as the body.
 */
export interface FeedItem {
  type: FeedItemType;
  /** Your post it is about (like, repost, reply, quote; a mention that answers one of yours). */
  post?: PostFact;
  /** Their post (reply, mention, quote). */
  theirs?: PostFact;
  /** Where X opens it. */
  url?: string;
  /** X's own sentence, for `other` ("Your post was seen 1,000 times"). */
  text?: string;
}

/**
 * One post's thread, as the network's page for the post shows it (capability 'posts', the `post` command, docs/feed.md
 * "Threads"): what it answers, the post, and the replies under it. Identity facts for every author come first.
 */
export interface PostThread {
  /** The post asked for. Absent on a page of more replies (`cursor` given) when the network leaves it out. */
  focal?: PostFact;
  /** What it answers, the thread's first post first, up to the one it replies to. */
  ancestors: PostFact[];
  /**
   * The replies, in the network's order. Each is a short chain: a reply, then the answers under it the network shows
   * with it (X: a conversation module, often its author continuing). The focal post's author continuing their own
   * thread comes first, as on X.
   */
  replies: PostFact[][];
  /** Ask again with this `cursor` for more replies (X's "Show more replies"), or null when there are no more. */
  more: string | null;
}

/**
 * Which of an account's home timelines: X's Following (newest first) or For you (X's own ranking); `explore`, an event
 * site's default listing for the account's city (Luma, Partiful: docs/events.md), whose `following` is the events you
 * are going to, hosting or invited to.
 */
export type HomeFeed = 'following' | 'foryou' | 'explore';
export const HOME_FEEDS: readonly HomeFeed[] = ['following', 'foryou', 'explore'];
/** Why a post is in a home timeline beyond following its author: the network's social-context line. */
export interface HomeReason {
  /** The network's own words ("Ann Lee liked", "Followed by Ann Lee and 2 others", "Popular in Rust"). */
  text: string;
  kind?: 'like' | 'follow' | 'reply' | 'topic' | 'community' | 'pinned' | 'other';
  /** A native identity id the line names, when it names one person. */
  who?: string;
}
export interface HomeItem {
  post: PostFact;
  reason?: HomeReason;
  /** A conversation shown with it (X's home-conversation modules): the posts above it, oldest first. */
  above?: PostFact[];
}
export interface HomePage {
  items: HomeItem[];
  /** Ask with this cursor for older posts (the Bottom cursor), or null. */
  more: string | null;
  /** Ask with this cursor for what came since (the Top cursor), or null. */
  top: string | null;
}

/**
 * A post the account liked, and when it liked it where the network says. X does not say: its Likes tab is in like
 * order, newest first, so a reader bounds each like from below by the newest post time at or after it in that order
 * (a like comes after its own post and after every earlier like).
 */
export interface LikedPost {
  post: PostFact;
  /** ms epoch. */
  likedAt?: number;
}
/** A page of the posts the account liked, newest like first (the `likes` command). */
export interface LikesPage {
  items: LikedPost[];
  /** Ask with this cursor for older likes (the Bottom cursor), or null at the end. */
  more: string | null;
  /** Ask with this cursor for likes since (the Top cursor), or null. */
  top: string | null;
}

/**
 * What a post id may look like: the network's own id, opaque to the hub (X's and Mastodon's numbers, Reddit's `t3_…`
 * and `t1_…`, Lemmy's `post:…` and `comment:…`, Substack's). URL-safe, so it goes in a path as it is.
 */
export const POST_ID_PATTERN = '[A-Za-z0-9_.~:-]{1,120}';
export const isPostId = (v: unknown): v is string => typeof v === 'string' && new RegExp(`^${POST_ID_PATTERN}$`).test(v);

/** A post's message id in its network: posts and the DMs of one network never share an id. */
export const postNativeId = (postId: string) => `post:${postId}`;
/** The post id in a post's message native id, or null when it is not one. */
export const postIdOf = (nativeId: string) => (nativeId.startsWith('post:') ? nativeId.slice(5) : null);
