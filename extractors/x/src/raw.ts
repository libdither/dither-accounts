/**
 * What the page's hook (src/extension/hook.js) sends up and takes down. Everything up is a whitelisted copy of the
 * client's own objects, as primitives: validate.ts checks it again here before anything is mapped.
 */

export type PageState = 'login' | 'verify' | 'pin' | 'chat' | 'other';

/** The hook points the self-test reports, in the order the status lists them. */
export const HOOK_NAMES = ['react', 'graph', 'classes', 'inbox', 'open', 'history', 'read', 'quietReads', 'send', 'reply', 'edit', 'unsend', 'reactions', 'attach', 'self', 'requests', 'answer', 'openDirect', 'createGroup', 'addMembers', 'groupInfo', 'typing', 'forward'] as const;
export type HookName = (typeof HOOK_NAMES)[number];
export interface HookState {
  ok: boolean;
  /** How it was found: 'devtools' or 'dom', 'name' or 'shape', 'module' or 'events', 'event' or 'navigate', … */
  via: string | null;
}
export interface SelfTest {
  version: number;
  hooks: Record<HookName, HookState>;
  /** The notification feed's and profiles' hooks (FEED_HOOK_NAMES), reported in the same `hooks` object by the page. */
  feed?: Record<FeedHookName, HookState>;
  counts: {
    renderers: number;
    roots: number;
    modules: number;
    modulesScanned: number;
    conversationsOpen: number;
    readsHeld: number;
    dropped: Record<string, number>;
  };
}

export interface RawUser {
  id: string;
  screenName: string | null;
  displayName: string | null;
  avatarUrl: string | null;
}

export interface RawConversation {
  id: string;
  /** The Kotlin class of the inbox row (ConversationPreviewWithMetadata). */
  kind: string | null;
  /** A legacy DM (the old, unencrypted kind) rather than an XChat conversation. */
  legacy: boolean | null;
  group: boolean | null;
  title: string | null;
  avatarUrl: string | null;
  archived: boolean | null;
  /** A group's description (XChat's customDescription), and whether you muted it. */
  description: string | null;
  muted: boolean | null;
  unread: number | null;
  unreadByMe: boolean | null;
  lastTs: number | null;
  lastReadSeq: string | null;
  lastSeq: string | null;
  /** What the row shows of the newest thing in it, as a short mark (hook.js rowMark): it changes with a reaction, an edit or an unsend. */
  mark: string | null;
  users: RawUser[];
}

export interface RawReaction {
  emoji: string;
  users: string[];
  mine: boolean;
  attachmentId: string | null;
}

/** A post sent in a message, as far as the client had it: its words, time, author and pictures once X resolved it. */
export interface RawSharedPost {
  id: string;
  url: string | null;
  /** The client's own name for how far it got: ResolvedPost, NeedsResolution, FailedToLoad, PostNotVisibleOrDeleted. */
  state: string | null;
  text: string | null;
  ts: number | null;
  author: RawUser | null;
  media: { url: string; type: string | null }[];
}
/** A link's card on a message (UrlCard), or a card X draws itself (UnifiedCard, Jetfuel: only its address). */
export interface RawCard {
  url: string | null;
  title: string | null;
  site: string | null;
  image: string | null;
  state: string | null;
}

export interface RawAttachment {
  /** What it is: a file, a post, a link's card, a card X draws itself, a payment, something unknown, or media held until a request is accepted. */
  what: 'media' | 'post' | 'card' | 'embed' | 'payment' | 'unknown' | 'blocked';
  post: RawSharedPost | null;
  card: RawCard | null;
  payment: { amountMicro: number | null; currency: string | null; memo: string | null; pending: boolean | null } | null;
  /** A video's, GIF's or voice message's length. */
  durationMs: number | null;
  index: number;
  id: string | null;
  kind: string | null;
  type: string | null;
  mime: string | null;
  name: string | null;
  size: number | null;
  width: number | null;
  height: number | null;
  url: string | null;
}

export interface RawMessage {
  id: string;
  conv: string;
  kind: string | null;
  seq: string | null;
  readSeq: string | null;
  ts: number | null;
  sender: string | null;
  senderUser: RawUser | null;
  /** Drawn on your side: sent by this account. */
  mine: boolean | null;
  text: string | null;
  encrypted: boolean | null;
  /** XChat could not decrypt it (no keys on this device for it). */
  undecryptable: boolean | null;
  edited: boolean | null;
  /** Deleted or otherwise hidden, by the client's own name for why. */
  hidden: string | null;
  forwarded: boolean | null;
  replyTo: { seq: string | null; id: string | null } | null;
  reactions: RawReaction[];
  attachments: RawAttachment[];
  /** t.co links in the text and where each goes; the people it mentions. */
  links: { url: string; expanded: string }[];
  mentions: { id: string; handle: string }[];
  /** A call's card: it started, ended (with its length) or was missed. */
  call: RawCall | null;
  /** A forwarded message's own words. */
  forwardText: string | null;
  /** X's read status of it (Sent, Read), and in a group who saw it as X says: everyone, or how many. */
  read: string | null;
  seenBy: 'everyone' | number | null;
  /** A disappearing message: how long it lives, and since when (null: the clock has not started). */
  ttlMs: number | null;
  ttlFrom: number | null;
}

export interface RawCall {
  state: 'started' | 'ended' | 'missed';
  audioOnly: boolean | null;
  group: boolean | null;
  received: boolean | null;
  durationMs: number | null;
}

/**
 * What a conversation says between messages (X's InformationalItem): `kind` is its contents' class (AddedGroupMembers,
 * RemovedGroupMembers, AddedGroupAdmins, RemovedGroupAdmins, ChangedGroupTitle, ChangedGroupDescription,
 * ChangedGroupAvatar, GroupInviteEnabled, GroupInviteDisabled, DefaultTtlChanged, MessagePinned,
 * MessageRequestAccepted, CKeyChanged, ConversationUpgraded, UndecryptableMessage, AVCallStarted, AVCallEnded,
 * AVCallMissed, UsedXNumber).
 */
export interface RawNotice {
  id: string;
  conv: string;
  seq: string | null;
  ts: number;
  kind: string;
  sender: string | null;
  senderUser: RawUser | null;
  mine: boolean | null;
  /** Who it happened to (added, removed, made admin). */
  users: string[];
  people: RawUser[];
  /** The new title or description, or a pinned message's preview. */
  text: string | null;
  removed: boolean | null;
  ttlMs: number | null;
  audioOnly: boolean | null;
  group: boolean | null;
  received: boolean | null;
  durationMs: number | null;
  accountDeleted: boolean | null;
  /** What a pinned message holds, by X's name (Photo, Video, Gif, VoiceMessage, File, Link, Post). */
  pinned: string | null;
}

export interface RawInbox {
  conversations: RawConversation[];
  typing: { conv: string; users: string[] }[];
  loading: boolean;
  loadedFromDb: boolean | null;
  keysChecked: boolean | null;
  more: boolean;
  failed: boolean;
}

export interface RawMessages {
  conv: string;
  legacy: boolean | null;
  participants: string[];
  readOnly: boolean;
  /** Why nothing can be written here, by X's name (InboxClosed, IsBlockingMe, RemovedFromGroup, …); null when it can. */
  readOnlyReason: string | null;
  older: boolean;
  /** The list reaches the conversation's newest message (it is not a page cut off before a time, and not loading). */
  newest: boolean;
  quiet: boolean;
  messages: RawMessage[];
  notices: RawNotice[];
  /** Items that are not messages (date separators, notices), by Kotlin class: counts only. */
  other: Record<string, number>;
}

/** The Requests page's list: message requests, one-to-one or a group, as conversation rows. */
export interface RawRequests {
  requests: RawConversation[];
  loading: boolean;
  more: boolean;
  failed: boolean;
}

/** What a conversation's inbox row says of its settings and who is in it (the `about` command). */
export interface RawAbout {
  conv: string;
  group: boolean | null;
  legacy: boolean | null;
  request: boolean;
  title: string | null;
  description: string | null;
  avatarUrl: string | null;
  muted: boolean | null;
  adminOnlyEditGroupInfo: boolean | null;
  adminOnlyAddMembers: boolean | null;
  adminOnlySendMessages: boolean | null;
  participants: { id: string; admin: boolean; current: boolean }[];
  /** In it now (null: the page did not say), and an admin there. */
  member: boolean | null;
  selfAdmin: boolean;
  users: RawUser[];
}

/** Someone to find in X's own search (New message, Add people): their id, and the handle typed into it. */
export interface PersonRef {
  id: string;
  handle: string;
}

export type Up =
  | { t: 'ready' }
  | { t: 'log'; level: 'debug' | 'info' | 'warn' | 'error'; msg: string }
  | { t: 'tabs'; tabs: { id: number; url: string; active: boolean; hook: boolean }[] }
  | { t: 'hook'; version: number; path: string }
  | ({ t: 'selftest' } & SelfTest)
  | ({ t: 'inbox' } & RawInbox)
  | ({ t: 'messages' } & RawMessages)
  | ({ t: 'requests' } & RawRequests)
  | { t: 'closed'; conv: string }
  | { t: 'page'; state: PageState; path: string; pinMode: string | null; pinComponent: boolean }
  | { t: 'self'; id: string };

export interface OutFile {
  name: string;
  mime: string;
  base64: string;
}

// ------------------------------------------------------------------ the feed
// x.com's own client (responsive-web: webpack, Redux, redux-thunk) around the chat embed: its notifications timeline
// and profiles, read through the page's own endpoint factories (docs/x.md, "Notifications and profiles"). What comes
// back is a whitelisted copy of X's GraphQL answer; feed.ts checks and maps it.

/**
 * webpack: the runtime's require, from a chunk pushed onto `webpackChunk_twitter_responsive_web`. store: the Redux store
 * (react-redux's context value in the fiber trees, or a value of its shape). endpoints: the thunk's extra argument with
 * `withEndpoint`. notifications: the Notifications tab's timeline module (its lazy chunk loaded as the tab loads it).
 * profiles: the endpoint factories with `fetchOneUser` and `fetchUserTweets`. posts: the one with `fetchTweetDetail`.
 * actions: the tweet actions factory (`sendTweet`, like, unlike, retweet, unretweet, destroy). reactors: the one with
 * `fetchLikedBy` and `fetchRetweetedBy` (its lazy chunk loaded as a post's likes load it; pending until then). home:
 * the one with `fetchHome` and `fetchHomeLatest` (For you, Following; its lazy chunk loaded as opening Home loads it;
 * pending until the first read). upload: the composer's media uploader (INIT, APPEND, FINALIZE; its lazy chunk loaded
 * as the reply composer loads it; pending until the first post with media). follows: the follow-list endpoints
 * (`FollowersYouKnow`, `Following`, `Followers`; lazy chunk loaded on the first profile or follow sync; pending until then).
 */
export const FEED_HOOK_NAMES = ['webpack', 'store', 'endpoints', 'notifications', 'profiles', 'posts', 'actions', 'reactors', 'home', 'upload', 'people', 'cards', 'follows'] as const;
export type FeedHookName = (typeof FEED_HOOK_NAMES)[number];

/** A feed read's answer: the notifications timeline as X's GraphQL gives it, whitelisted (unknown until feed.ts checks it). */
export interface FeedReply {
  timeline: unknown;
}
/** A profile read's answer: the user lookup's result, the Posts tab's timeline, and (for others) FollowersYouKnow, whitelisted. */
export interface ProfileReply {
  user?: unknown;
  tweets?: unknown;
  mutuals?: unknown;
  deferMs?: number;
  gone?: 'deleted' | 'suspended' | 'not_found';
}
/** One page of Following, Followers or FollowersYouKnow, whitelisted. */
export interface FollowsReply {
  timeline?: unknown;
  deferMs?: number;
}
/** A post read's answer: the post page's (TweetDetail) conversation timeline, whitelisted. */
export interface PostReply {
  detail: unknown;
}
/** A like, unlike, repost or unrepost done: how the post stands after, as asked. */
export interface PostActReply {
  liked?: boolean;
  reposted?: boolean;
  bookmarked?: boolean;
}
/** Someone followed, unfollowed, blocked or unblocked, or looked up: the user as X then has them, whitelisted. */
export interface UserReply {
  user: unknown;
}
/** A poll vote cast: the choice (from 1) and the post read back (TweetResultByRestId's `{ result }`, null when that read failed). */
export interface VoteReply {
  voted: number;
  tweet: unknown;
}
/**
 * A post made: its id (null when X's answer did not say), what sendTweet gave (normalized: `{ entities: { tweets },
 * result }`) and the post read back alone (TweetResultByRestId's `{ result }`, null when that read failed), whitelisted.
 */
export interface PublishReply {
  id: string | null;
  created: unknown;
  tweet?: unknown;
  /** The media ids the uploader gave, in order (a post with media). */
  media?: string[];
}
/** Who liked or reposted a post: the Favoriters or Retweeters timeline, whitelisted. */
export interface ReactorsReply {
  timeline: unknown;
}
/** A page of a home timeline: HomeTimeline (For you) or HomeLatestTimeline (Following), whitelisted. */
export interface HomeReply {
  timeline: unknown;
}
/** A page of the account's Likes tab (Likes), whitelisted. */
export interface LikesReply {
  timeline: unknown;
}
/** A post deleted: `gone` when X said it was gone already (No status found with that ID). */
export interface UnpublishReply {
  deleted?: boolean;
  gone?: boolean;
}
/** Who may reply to a new post, as the composer's own option (`conversation_control`) names it. */
export type ReplyControl = 'my_network' | 'by_invitation' | 'verified';

export type Down =
  | { kind: 'feed'; count: number; cursor?: string }
  | { kind: 'profile'; user: string; self?: boolean; light?: boolean; mutuals?: boolean }
  | { kind: 'follows'; user: string; which: 'following' | 'followers' | 'mutuals'; count: number; cursor?: string }
  | { kind: 'post'; post: string; cursor?: string }
  | { kind: 'postAct'; post: string; act: 'like' | 'unlike' | 'repost' | 'unrepost' | 'bookmark' | 'unbookmark' }
  | { kind: 'publish'; text: string; replyTo?: string; quote?: string; replies?: ReplyControl; files?: OutFile[]; poll?: { options: string[]; minutes: number } }
  // How you stand with someone (hook 'people'), one person by id or handle (hook 'profiles'), a poll vote (hook 'cards').
  | { kind: 'relate'; user: string; act: 'follow' | 'unfollow' | 'block' | 'unblock' | 'mute' | 'unmute' }
  | { kind: 'user'; user?: string; handle?: string }
  | { kind: 'vote'; post: string; choice: number }
  | { kind: 'unpublish'; post: string }
  | { kind: 'home'; feed: 'following' | 'foryou'; count: number; cursor?: string }
  | { kind: 'likes'; user: string; count: number; cursor?: string }
  | { kind: 'reactors'; post: string; of: 'like' | 'repost'; cursor?: string }
  | { kind: 'translate'; post: string; to: string; lang?: string }
  | { kind: 'selftest' }
  | { kind: 'diagnose'; conv?: string }
  | { kind: 'inbox' }
  | { kind: 'sync'; conv: string }
  | { kind: 'history'; conv: string; beforeTs?: number; limit: number }
  | { kind: 'send'; conv: string; text: string; replyTo?: string; files?: OutFile[] }
  | { kind: 'edit'; conv: string; message: string; text: string }
  | { kind: 'unsend'; conv: string; message: string }
  | { kind: 'react'; conv: string; message: string; emoji: string; remove?: boolean }
  | { kind: 'markRead'; conv: string; message?: string }
  | { kind: 'media'; conv: string; message: string; index: number }
  /** reveal (reveal.ts): a conversation of the chat left open in the window. */
  | { kind: 'reveal'; conv: string }
  | { kind: 'requests' }
  | { kind: 'answer'; conv: string; answer: 'accept' | 'decline' | 'block' }
  | { kind: 'openDirect'; peer: string; handle: string | null }
  | { kind: 'createGroup'; people: PersonRef[]; name?: string }
  | { kind: 'addMembers'; conv: string; people: PersonRef[] }
  | { kind: 'about'; conv: string }
  | { kind: 'editGroup'; conv: string; title?: string; description?: string }
  | { kind: 'typing'; conv: string }
  | { kind: 'forward'; conv: string; message: string; to: string; peer?: string; query?: string; note?: string };

/** What the hook's `translate` answers: X's translation, its source language and who made it (X, Google, Papago). */
export interface TranslateReply {
  text?: unknown;
  from?: unknown;
  source?: unknown;
}
