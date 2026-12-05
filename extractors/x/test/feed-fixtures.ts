/**
 * X's GraphQL as the signed-in client gets it, built for the tests and the fake x.com (test/fake-x-feed.ts): users in
 * 2025's layout and the older one, posts, notification and tweet entries, cursors, and the NotificationsTimeline,
 * UserTweets, UserByRestId and TweetDetail answers around them; the answers of liking, reposting and posting, a post
 * read alone (TweetResultByRestId), who liked or reposted one (Favoriters, Retweeters), deleting one (DeleteTweet), and
 * the home timelines (HomeTimeline: For you; HomeLatestTimeline: Following). Everyone in them is made up.
 */

export interface Person {
  id: string;
  handle: string;
  name: string;
  bio?: string;
  location?: string;
  site?: string;
  createdAt?: number;
  followers?: number;
  following?: number;
  posts?: number;
  /** They follow you; you follow them. */
  followsYou?: boolean;
  followedByMe?: boolean;
  /** You blocked them; their posts are protected (a follow asks them first). */
  blockedByMe?: boolean;
  protected?: boolean;
}

export const ME: Person = { id: '1001', handle: 'pat_x', name: 'Pat X' };
export const CARA: Person = { id: '4004', handle: 'cara_c', name: 'Cara C', bio: 'Gardens, mostly. https://t.co/cAr4bio', site: 'https://cara.example', location: 'Lisbon', createdAt: Date.UTC(2016, 2, 1, 10), followers: 120, following: 80, posts: 900, followsYou: true, followedByMe: true };
export const DEV: Person = { id: '5005', handle: 'dev_d', name: 'Dev D', bio: 'builds things & breaks them', createdAt: Date.UTC(2012, 5, 9, 8), followers: 3400, following: 210, posts: 15000, followsYou: true, followedByMe: false };
export const EMI: Person = { id: '6006', handle: 'emi_e', name: 'Emi E', createdAt: Date.UTC(2020, 0, 2, 3), followers: 12, following: 30, posts: 44, followsYou: false, followedByMe: false };
export const FINN: Person = { id: '7007', handle: 'finn_f', name: 'Finn F', location: 'Oslo', createdAt: Date.UTC(2019, 7, 15, 12), followers: 800, following: 790, posts: 2100, followsYou: false, followedByMe: true };
/** Someone you follow who shows up only in a For you line ("Ann Lee liked") and in who to follow. */
export const ANN: Person = { id: '8008', handle: 'ann_lee', name: 'Ann Lee', createdAt: Date.UTC(2018, 3, 3, 9), followers: 210, following: 180, posts: 640, followsYou: true, followedByMe: true };
/** An advertiser. */
/** Two people nothing else here is about: a stranger to follow and unfollow, and one whose posts are protected. */
export const HAL: Person = { id: '1212', handle: 'hal_h', name: 'Hal H', bio: 'beans', createdAt: Date.UTC(2021, 4, 4, 4), followers: 5, following: 9, posts: 31, followsYou: false, followedByMe: false };
export const IDA: Person = { id: '1313', handle: 'ida_i', name: 'Ida I', createdAt: Date.UTC(2022, 1, 2, 3), followers: 40, following: 41, posts: 7, followsYou: false, followedByMe: false, protected: true };
export const SHOP: Person = { id: '9009', handle: 'seed_shop', name: 'Seed Shop', followers: 9000, following: 3, posts: 120 };

const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const p2 = (n: number) => String(n).padStart(2, '0');
/** X's date format: "Wed Oct 10 20:19:24 +0000 2018". */
export function xDateStr(ms: number): string {
  const d = new Date(ms);
  return `${DAYS[d.getUTCDay()]} ${MONTHS[d.getUTCMonth()]} ${p2(d.getUTCDate())} ${p2(d.getUTCHours())}:${p2(d.getUTCMinutes())}:${p2(d.getUTCSeconds())} +0000 ${d.getUTCFullYear()}`;
}
const avatar = (p: Person) => `https://pbs.twimg.com/profile_images/${p.id}/${p.handle}_normal.jpg`;
const b64 = (s: string) => Buffer.from(s).toString('base64').replace(/=+$/, '');
const bioEntities = (p: Person) => ({
  description: { urls: p.bio?.includes('https://t.co/cAr4bio') ? [{ display_url: 'cara.example/garden', expanded_url: 'https://cara.example/garden', url: 'https://t.co/cAr4bio', indices: [17, 40] }] : [] },
  ...(p.site ? { url: { urls: [{ display_url: p.site.replace(/^https?:\/\//, ''), expanded_url: p.site, url: `https://t.co/s${p.id}`, indices: [0, 23] }] } } : {}),
});

/** A user in 2025's layout: names in `core`, the picture in `avatar`, follows in `relationship_perspectives`. */
export function userNew(p: Person) {
  return {
    __typename: 'User',
    id: b64(`User:${p.id}`),
    rest_id: p.id,
    affiliates_highlighted_label: {},
    avatar: { image_url: avatar(p) },
    core: { created_at: xDateStr(p.createdAt ?? Date.UTC(2015, 0, 1)), name: p.name, screen_name: p.handle },
    dm_permissions: { can_dm: true },
    has_graduated_access: true,
    is_blue_verified: false,
    legacy: {
      default_profile: true,
      description: p.bio ?? '',
      entities: bioEntities(p),
      fast_followers_count: 0,
      favourites_count: 321,
      followers_count: p.followers ?? 0,
      friends_count: p.following ?? 0,
      has_custom_timelines: false,
      is_translator: false,
      listed_count: 2,
      media_count: 10,
      normal_followers_count: p.followers ?? 0,
      pinned_tweet_ids_str: [],
      possibly_sensitive: false,
      profile_banner_url: `https://pbs.twimg.com/profile_banners/${p.id}/1600000000`,
      profile_interstitial_type: '',
      statuses_count: p.posts ?? 0,
      translator_type: 'none',
      want_retweets: false,
      withheld_in_countries: [],
    },
    location: { location: p.location ?? '' },
    media_permissions: { can_media_tag: true },
    parody_commentary_fan_label: 'None',
    privacy: { protected: !!p.protected },
    profile_image_shape: 'Circle',
    relationship_perspectives: { followed_by: !!p.followsYou, following: !!p.followedByMe, ...(p.blockedByMe ? { blocking: true } : {}) },
    tipjar_settings: {},
    verification: { verified: false },
  };
}

/** A user in the older layout: everything in `legacy`. */
export function userOld(p: Person) {
  return {
    __typename: 'User',
    id: b64(`User:${p.id}`),
    rest_id: p.id,
    affiliates_highlighted_label: {},
    has_graduated_access: true,
    is_blue_verified: true,
    profile_image_shape: 'Circle',
    legacy: {
      can_dm: false,
      created_at: xDateStr(p.createdAt ?? Date.UTC(2015, 0, 1)),
      default_profile: false,
      description: (p.bio ?? '').replace(/&/g, '&amp;'),
      entities: bioEntities(p),
      followed_by: !!p.followsYou,
      following: !!p.followedByMe,
      ...(p.blockedByMe ? { blocking: true } : {}),
      ...(p.protected ? { protected: true } : {}),
      followers_count: p.followers ?? 0,
      friends_count: p.following ?? 0,
      location: p.location ?? '',
      name: p.name,
      profile_image_url_https: avatar(p),
      screen_name: p.handle,
      statuses_count: p.posts ?? 0,
      verified: false,
    },
  };
}

/** A user as the page's user lookup gives it: normalized flat, `{ entities: { users: { id: user } }, result: id }`. */
export function userFlat(p: Person) {
  const u = userNew(p);
  return {
    entities: {
      users: {
        [p.id]: {
          ...u.legacy,
          id_str: p.id,
          name: p.name,
          screen_name: p.handle,
          profile_image_url_https: avatar(p),
          location: p.location ?? '',
          created_at: u.core.created_at,
          following: !!p.followedByMe,
          followed_by: !!p.followsYou,
          ...(p.blockedByMe ? { blocking: true } : {}),
          ...(p.protected ? { protected: true } : {}),
          is_blue_verified: false,
          profile_image_shape: 'Circle',
        },
      },
    },
    result: p.id,
  };
}

export interface PostOpts {
  id: string;
  by: Person;
  /** The user's layout: 'new' (2025) or 'old'. */
  layout?: 'new' | 'old';
  text: string;
  ts: number;
  replyTo?: { id: string; by: Person };
  /** The thread's first post (`conversation_id_str`); by default the post replied to, or the post itself. */
  root?: string;
  quote?: any;
  repost?: any;
  /** A long post's whole text (`note_tweet`); `text` is then its first 275 characters. */
  note?: string;
  urls?: { url: string; expanded: string; display: string }[];
  media?: { url: string; type: 'photo' | 'video' | 'animated_gif'; img: string; w: number; h: number; alt?: string; durationMs?: number; variants?: { content_type: string; url: string; bitrate?: number }[]; sensitive?: { adult_content?: boolean; graphic_violence?: boolean; other?: boolean } }[];
  counts?: { replies?: number; reposts?: number; likes?: number; quotes?: number; views?: number };
  /** What the signed-in account did to it (`legacy.favorited`, `legacy.retweeted`). */
  viewer?: { liked?: boolean; reposted?: boolean };
  /** The language X says it is in (`legacy.lang`); 'en' by default. */
  lang?: string;
  /** A card (linkCard, pollCard), an article (articleOf), a community note (communityNote), a community (communityOf). */
  card?: any;
  article?: any;
  birdwatch?: any;
  community?: any;
  /** Who may reply (`legacy.conversation_control.policy`): 'Community', 'ByInvitation', 'Verified'. */
  policy?: string;
  /** This post is a later edit of the post with this id. */
  editOf?: string;
  bookmarked?: boolean;
  bookmarks?: number;
}

const binding = (key: string, v: string | boolean | { url: string; width: number; height: number }) =>
  typeof v === 'string' ? { key, value: { string_value: v, type: 'STRING' } } : typeof v === 'boolean' ? { key, value: { boolean_value: v, type: 'BOOLEAN' } } : { key, value: { image_value: v, type: 'IMAGE' } };
/** A link's card (`card.legacy`): summary (a small picture), summary_large_image, or player. `short` is its t.co link. */
export function linkCard(o: { name: 'summary' | 'summary_large_image' | 'player'; short: string; title: string; description?: string; domain: string; image?: string }) {
  const key = o.name === 'summary' ? 'thumbnail_image_original' : o.name === 'player' ? 'player_image_original' : 'photo_image_full_size_original';
  return {
    rest_id: o.short,
    legacy: {
      name: o.name,
      url: o.short,
      card_platform: { platform: { audience: { name: 'production' }, device: { name: 'Swift', version: '12' } } },
      binding_values: [binding('card_url', o.short), binding('title', o.title), ...(o.description ? [binding('description', o.description)] : []), binding('domain', o.domain), binding('vanity_url', o.domain), ...(o.image ? [binding(key, { url: o.image, width: 1200, height: 628 })] : [])],
    },
  };
}
/** A poll's card: `choices` as [label, votes], when it ends, whether its counts are final, and the choice you made (from 1). */
export function pollCard(o: { id: string; choices: [string, number][]; endsAt: number; final?: boolean; selected?: number }) {
  const uri = `card://${o.id}`;
  return {
    rest_id: uri,
    legacy: {
      name: `poll${o.choices.length}choice_text_only`,
      url: uri,
      binding_values: [
        ...o.choices.flatMap(([label, n], i) => [binding(`choice${i + 1}_label`, label), binding(`choice${i + 1}_count`, String(n))]),
        binding('end_datetime_utc', new Date(o.endsAt).toISOString().replace(/\.\d+Z$/, 'Z')),
        binding('counts_are_final', !!o.final),
        binding('duration_minutes', '1440'),
        binding('api', 'capi://passthrough/1'),
        binding('card_url', 'https://x.com'),
        ...(o.selected ? [binding('selected_choice', String(o.selected))] : []),
      ],
    },
  };
}
/** An X Article on a post: its title, preview and cover; with `blocks`, its editor state (the post's own page). */
export function articleOf(o: { id: string; title: string; preview: string; cover?: string; blocks?: any[]; entityMap?: any[]; media?: { id: string; url: string }[] }) {
  return {
    article_results: {
      result: {
        rest_id: o.id,
        id: b64(`ArticleEntity:${o.id}`),
        title: o.title,
        preview_text: o.preview,
        ...(o.cover ? { cover_media: { media_key: `3_${o.id}`, media_id: `${o.id}9`, media_info: { __typename: 'ApiImage', original_img_url: o.cover, original_img_width: 1500, original_img_height: 600 } } } : {}),
        ...(o.blocks ? { content_state: { blocks: o.blocks, entityMap: o.entityMap ?? [] } } : {}),
        ...(o.media ? { media_entities: o.media.map((m) => ({ media_key: `3_${m.id}`, media_id: m.id, media_info: { __typename: 'ApiImage', original_img_url: m.url, original_img_width: 800, original_img_height: 600 } })) } : {}),
        lifecycle_state: { modified_at_secs: 1 },
        metadata: { first_published_at_secs: 1 },
      },
    },
  };
}
/** A block of an article's editor state. */
export function block(type: string, text: string, styles: [number, number, string][] = [], entities: [number, number, number][] = []) {
  return { key: Math.abs(text.length * 31 + type.length).toString(36), data: {}, type, text, inlineStyleRanges: styles.map(([offset, length, style]) => ({ offset, length, style })), entityRanges: entities.map(([offset, length, key]) => ({ offset, length, key })) };
}
/** A community note under a post (`birdwatch_pivot`). */
export function communityNote(text: string, noteId: string) {
  return { destinationUrl: `https://twitter.com/i/birdwatch/n/${noteId}`, title: 'Readers added context they thought people might want to know', shorttitle: 'Readers added context', subtitle: { text, entities: [] }, footer: { text: 'Context is written by people who use X, and appears when rated helpful by others. Find out more.', entities: [] }, iconType: 'BirdwatchV1Icon', note: { rest_id: noteId }, visualStyle: 'Default' };
}
export function communityOf(id: string, name: string) {
  return { result: { __typename: 'Community', id_str: id, name, description: '', role: 'NonMember', member_count: 10 } };
}

/** A post (`Tweet`), as the timelines carry it. */
export function tweet(o: PostOpts): any {
  const user = o.layout === 'old' ? userOld(o.by) : userNew(o.by);
  const lead = o.replyTo ? `@${o.replyTo.by.handle} ` : '';
  const mediaTail = o.media?.length ? ` ${o.media[0]!.url}` : '';
  const quoteTail = o.quote ? ` https://t.co/q${o.id.slice(-6)}` : '';
  const full = o.repost ? `RT @${o.repost.core.user_results.result.core?.screen_name ?? o.repost.core.user_results.result.legacy?.screen_name}: ${o.repost.legacy.full_text}` : `${lead}${(o.note ? o.note.slice(0, 275) : o.text).replace(/&/g, '&amp;')}${quoteTail}${mediaTail}`;
  const len = Array.from(full).length;
  const media = (o.media ?? []).map((m, i) => ({
    display_url: 'pic.x.com/abc',
    expanded_url: `https://x.com/${o.by.handle}/status/${o.id}/photo/${i + 1}`,
    id_str: `${o.id}${i}`,
    indices: [len - 23, len],
    media_key: `3_${o.id}${i}`,
    media_url_https: m.img,
    type: m.type,
    url: m.url,
    ...(m.alt ? { ext_alt_text: m.alt } : {}),
    ...(m.durationMs || m.variants ? { video_info: { aspect_ratio: [16, 9], ...(m.durationMs ? { duration_millis: m.durationMs } : {}), variants: m.variants ?? [{ content_type: 'video/mp4', url: 'https://video.twimg.com/v.mp4' }] } } : {}),
    ...(m.sensitive ? { sensitive_media_warning: m.sensitive } : {}),
    original_info: { height: m.h, width: m.w, focus_rects: [] },
    sizes: { large: { h: m.h, w: m.w, resize: 'fit' } },
  }));
  return {
    __typename: 'Tweet',
    rest_id: o.id,
    core: { user_results: { result: user } },
    unmention_data: {},
    edit_control: o.editOf ? { initial_tweet_id: o.editOf, edit_control_initial: { edit_tweet_ids: [o.editOf, o.id], editable_until_msecs: String(o.ts + 3600_000), is_edit_eligible: true, edits_remaining: '4' } } : { edit_tweet_ids: [o.id], editable_until_msecs: String(o.ts + 3600_000), is_edit_eligible: true, edits_remaining: '5' },
    ...(o.card ? { card: o.card } : {}),
    ...(o.article ? { article: o.article } : {}),
    ...(o.birdwatch ? { birdwatch_pivot: o.birdwatch } : {}),
    ...(o.community ? { community_results: o.community } : {}),
    is_translatable: false,
    views: { count: String(o.counts?.views ?? 100), state: 'EnabledWithCount' },
    source: '<a href="https://mobile.twitter.com" rel="nofollow">X Web App</a>',
    ...(o.note ? { note_tweet: { is_expandable: true, note_tweet_results: { result: { id: b64(`NoteTweetResults:${o.id}`), text: o.note, entity_set: { hashtags: [], symbols: [], urls: [], user_mentions: [] } } } } } : {}),
    ...(o.quote ? { quoted_status_result: { result: o.quote } } : {}),
    legacy: {
      bookmark_count: o.bookmarks ?? 0,
      bookmarked: !!o.bookmarked,
      ...(o.policy ? { conversation_control: { policy: o.policy, conversation_owner_results: { result: { __typename: 'User', core: { screen_name: o.by.handle } } } } } : {}),
      created_at: xDateStr(o.ts),
      conversation_id_str: o.root ?? o.replyTo?.id ?? o.id,
      display_text_range: [Array.from(lead).length, len - Array.from(mediaTail).length],
      entities: {
        hashtags: [],
        symbols: [],
        timestamps: [],
        urls: (o.urls ?? []).map((u) => ({ display_url: u.display, expanded_url: u.expanded, url: u.url, indices: [0, 23] })),
        user_mentions: o.replyTo ? [{ id_str: o.replyTo.by.id, name: o.replyTo.by.name, screen_name: o.replyTo.by.handle, indices: [0, lead.length - 1] }] : [],
        ...(media.length ? { media } : {}),
      },
      ...(media.length ? { extended_entities: { media } } : {}),
      favorite_count: o.counts?.likes ?? 0,
      favorited: !!o.viewer?.liked,
      full_text: full,
      is_quote_status: !!o.quote,
      lang: o.lang ?? 'en',
      quote_count: o.counts?.quotes ?? 0,
      reply_count: o.counts?.replies ?? 0,
      retweet_count: o.counts?.reposts ?? 0,
      retweeted: !!o.viewer?.reposted,
      user_id_str: o.by.id,
      id_str: o.id,
      ...(o.replyTo ? { in_reply_to_screen_name: o.replyTo.by.handle, in_reply_to_status_id_str: o.replyTo.id, in_reply_to_user_id_str: o.replyTo.by.id } : {}),
      ...(o.quote ? { quoted_status_id_str: o.quote.rest_id, quoted_status_permalink: { url: `https://t.co/q${o.id.slice(-6)}`, expanded: `https://x.com/i/status/${o.quote.rest_id}`, display: 'x.com/i/status/…' } } : {}),
      ...(o.repost ? { retweeted_status_result: { result: o.repost } } : {}),
    },
  };
}

/** A post wrapped as X wraps one with visibility limits. */
export function withVisibility(t: any): any {
  const { __typename, ...rest } = t;
  return { __typename: 'TweetWithVisibilityResults', tweet: rest, limitedActionResults: { limited_actions: [{ action: 'Reply', prompt: { __typename: 'CtaLimitedActionPrompt' } }] } };
}

export interface NotificationOpts {
  id: string;
  icon: string;
  ts: number;
  text: string;
  from: any[];
  targets?: any[];
  url?: string;
  element?: string;
}
/** A `TimelineNotification` entry (likes, reposts, follows, X's own). */
export function notificationEntry(o: NotificationOpts) {
  return {
    entryId: `notification-${o.id}`,
    sortIndex: String(o.ts),
    content: {
      entryType: 'TimelineTimelineItem',
      __typename: 'TimelineTimelineItem',
      itemContent: {
        itemType: 'TimelineNotification',
        __typename: 'TimelineNotification',
        id: o.id,
        notification_icon: o.icon,
        rich_message: { rtl: false, text: o.text, entities: o.from.slice(0, 1).map((u) => ({ fromIndex: 0, toIndex: (u.core?.name ?? u.legacy?.name ?? '').length, ref: { type: 'TimelineRichTextUser', user_results: { result: { __typename: 'User', rest_id: u.rest_id } } } })) },
        notification_url: { url: o.url ?? 'https://x.com/i/timeline', urlType: 'ExternalUrl' },
        template: {
          __typename: 'TimelineNotificationAggregateUserActions',
          target_objects: (o.targets ?? []).map((t) => ({ __typename: 'TimelineNotificationTweetRef', tweet_results: { result: t } })),
          from_users: o.from.map((u) => ({ __typename: 'TimelineNotificationUserRef', user_results: { result: u } })),
        },
        timestamp_ms: String(o.ts),
      },
      clientEventInfo: { component: 'urt', element: o.element ?? 'users_liked_your_tweet', details: { notificationDetails: { impressionId: `imp-${o.id}`, metadata: 'AAA' } } },
    },
  };
}
/** A `TimelineTweet` entry (a reply, mention or quote). */
export function tweetEntry(t: any, element: string, ts: number) {
  return {
    entryId: `tweet-${t.rest_id ?? t.tweet?.rest_id}`,
    sortIndex: String(ts),
    content: {
      entryType: 'TimelineTimelineItem',
      __typename: 'TimelineTimelineItem',
      itemContent: { itemType: 'TimelineTweet', __typename: 'TimelineTweet', tweet_results: { result: t }, tweetDisplayType: 'Tweet' },
      clientEventInfo: { component: 'urt', element, details: { notificationDetails: { impressionId: 'imp', metadata: 'AAA' } } },
    },
  };
}
export function cursorEntry(type: 'Top' | 'Bottom', value: string, ts: number) {
  return { entryId: `cursor-${type.toLowerCase()}-${ts}`, sortIndex: String(ts), content: { entryType: 'TimelineTimelineCursor', __typename: 'TimelineTimelineCursor', value, cursorType: type } };
}
/** The timeline NotificationsTimeline's answer holds (what the page's endpoint returns). */
export function notificationsTimeline(entries: any[]) {
  const top = entries.map((e) => Number(e.sortIndex)).filter(Number.isFinite);
  return {
    id: b64('Timeline:notifications'),
    instructions: [{ type: 'TimelineClearCache' }, { type: 'TimelineAddEntries', entries }, ...(top.length ? [{ type: 'TimelineMarkEntriesUnreadGreaterThanSortIndex', sort_index: String(Math.max(...top)) }] : [])],
  };
}
/** The whole GraphQL answer of NotificationsTimeline. */
export function notificationsResponse(timeline: any, self = ME) {
  return { data: { viewer_v2: { user_results: { result: { __typename: 'User', rest_id: self.id, notification_timeline: { id: b64(`NotificationTimeline:${self.id}`), timeline } } } } } };
}
/** UserTweets' timeline: a pinned post (TimelinePinEntry), then posts, with cursors. */
export function userTweetsTimeline(pinned: any | null, posts: any[], ts: number) {
  const entry = (t: any) => ({ entryId: `tweet-${t.rest_id ?? t.tweet?.rest_id}`, sortIndex: String(ts), content: { entryType: 'TimelineTimelineItem', __typename: 'TimelineTimelineItem', itemContent: { itemType: 'TimelineTweet', __typename: 'TimelineTweet', tweet_results: { result: t }, tweetDisplayType: 'Tweet' }, clientEventInfo: { component: 'tweet', element: 'tweet' } } });
  return {
    instructions: [
      { type: 'TimelineClearCache' },
      ...(pinned ? [{ type: 'TimelinePinEntry', entry: { ...entry(pinned), entryId: `tweet-${pinned.rest_id}`, content: { ...entry(pinned).content, socialContext: { type: 'TimelineGeneralContext', contextType: 'Pin', text: 'Pinned' } } } }] : []),
      { type: 'TimelineAddEntries', entries: [...posts.map(entry), cursorEntry('Top', 'DAABCgABGPost-top', ts + 1), cursorEntry('Bottom', 'DAABCgABGPost-bottom', ts - 1)] },
    ],
    metadata: { scribeConfig: { page: 'profileBest' } },
  };
}
export function userTweetsResponse(timeline: any) {
  return { data: { user: { result: { __typename: 'User', timeline: { timeline } } } } };
}
export function userByRestIdResponse(user: any) {
  return { data: { user: { result: user } } };
}

// ------------------------------------------------------------- a post's page
// TweetDetail's timeline (`threaded_conversation_with_injections_v2`), as x.com's post page gets it: the posts above
// the focal one as `tweet-<id>` items, the focal one, then a `conversationthread-<id>` module per reply chain (its
// items `conversationthread-<id>-tweet-<id>`, and a `…-cursor-showmore-<n>` item when the chain goes on), ads,
// "Discover more", and cursors as items (Bottom, ShowMoreThreads). A page of more replies may add to a module shown
// already (TimelineAddToModule).
const tweetItemContent = (t: any) => ({ itemType: 'TimelineTweet', __typename: 'TimelineTweet', tweet_results: { result: t }, tweetDisplayType: 'Tweet', hasModeratedReplies: false });
const idOf = (t: any): string => t.rest_id ?? t.tweet?.rest_id ?? 'gone';
/** A post as its own entry (an ancestor, or the focal post). */
export function detailTweetEntry(t: any, sortIndex = '7300000000000000000') {
  return { entryId: `tweet-${idOf(t)}`, sortIndex, content: { entryType: 'TimelineTimelineItem', __typename: 'TimelineTimelineItem', itemContent: tweetItemContent(t), clientEventInfo: { component: 'tweet', element: 'tweet' } } };
}
const showMoreItem = (moduleId: string, value: string) => ({
  entryId: `${moduleId}-cursor-showmore-${value.length}`,
  item: { itemContent: { itemType: 'TimelineTimelineCursor', __typename: 'TimelineTimelineCursor', value, cursorType: 'ShowMore', displayTreatment: { actionText: 'Show replies' } }, clientEventInfo: { component: 'tweet', element: 'show_more_replies' } },
});
const moduleItems = (moduleId: string, posts: any[]) =>
  posts.map((t) => ({ entryId: `${moduleId}-tweet-${idOf(t)}`, item: { itemContent: tweetItemContent(t), clientEventInfo: { component: 'tweet', element: 'tweet', details: { conversationDetails: { conversationSection: 'HighQuality' } } } } }));
/** A reply chain: a conversation module (`showMore`: its "Show replies" cursor item). */
export function conversationModule(posts: any[], opts: { showMore?: string; sortIndex?: string; id?: string } = {}) {
  const id = `conversationthread-${opts.id ?? idOf(posts[0])}`;
  return {
    entryId: id,
    sortIndex: opts.sortIndex ?? '7299999999999999999',
    content: {
      entryType: 'TimelineTimelineModule',
      __typename: 'TimelineTimelineModule',
      items: [...moduleItems(id, posts), ...(opts.showMore ? [showMoreItem(id, opts.showMore)] : [])],
      displayType: 'VerticalConversation',
      metadata: { conversationMetadata: { allTweetIds: posts.map(idOf), enableDeduplication: true } },
      clientEventInfo: { component: 'tweet', element: 'tweet' },
    },
  };
}
/** More of a module shown already (the answer to its ShowMore cursor, or part of a page of more replies). */
export function addToModule(moduleEntryId: string, posts: any[]) {
  return { type: 'TimelineAddToModule', moduleEntryId, moduleItemEntryId: `${moduleEntryId}-tweet-${idOf(posts[0])}`, prepend: false, moduleItems: moduleItems(moduleEntryId, posts) };
}
/** A cursor as a post's page has it: an item (Bottom: "Show more replies"; ShowMoreThreads; ShowMoreThreadsPrompt). */
export function detailCursorEntry(type: 'Bottom' | 'ShowMoreThreads' | 'ShowMoreThreadsPrompt', value: string) {
  const name = type === 'Bottom' ? `cursor-bottom-${value.length}` : type === 'ShowMoreThreads' ? `cursor-showmorethreads-${value.length}` : 'cursor-showmorethreadsprompt';
  return { entryId: name, sortIndex: '1', content: { entryType: 'TimelineTimelineItem', __typename: 'TimelineTimelineItem', itemContent: { itemType: 'TimelineTimelineCursor', __typename: 'TimelineTimelineCursor', value, cursorType: type, displayTreatment: { actionText: type === 'Bottom' ? 'Show more replies' : 'Show probable spam' } } } };
}
export function promotedDetailEntry(t: any) {
  return { entryId: `promoted-tweet-${idOf(t)}-1a2b3c`, sortIndex: '7299999999999999000', content: { entryType: 'TimelineTimelineItem', __typename: 'TimelineTimelineItem', itemContent: { ...tweetItemContent(t), promotedMetadata: { advertiser_results: { result: { __typename: 'User' } }, impressionId: 'imp', clickTrackingInfo: {} } } } };
}
/** "Discover more": posts X picked, not replies. */
export function relatedEntry(posts: any[]) {
  return { entryId: 'tweetdetailrelatedtweets-7299999999999998000', sortIndex: '7299999999999998000', content: { entryType: 'TimelineTimelineModule', __typename: 'TimelineTimelineModule', items: moduleItems('tweetdetailrelatedtweets-7299999999999998000', posts), displayType: 'Vertical', header: { text: 'Discover more' } } };
}
/** A post that is gone: X's tombstone. */
export function tombstone(text = 'This Post is unavailable.') {
  return { __typename: 'TweetTombstone', tombstone: { __typename: 'TextTombstone', text: { rtl: false, text, entities: [] } } };
}
export function tweetDetailTimeline(entries: any[], more: any[] = []) {
  return { instructions: [...more, { type: 'TimelineAddEntries', entries }, { type: 'TimelineTerminateTimeline', direction: 'Top' }] };
}
export function tweetDetailResponse(timeline: any) {
  return { data: { threaded_conversation_with_injections_v2: timeline } };
}

/**
 * One thread for the tests and the fake x.com: Cara's garden thread. Above the focal post: Cara's first post and
 * Finn's answer. Below it: Cara going on (a chain of two, and more behind "Show replies"), Emi and Cara, a gone post,
 * an ad, Dev, "Discover more", and a Bottom cursor. Its second page (the Bottom cursor): Finn's chain, two more of
 * Emi's chain (TimelineAddToModule) and a ShowMoreThreads cursor; its third (that cursor): Dev again, and the end.
 */
export function gardenThread(now: number) {
  const H = 3600_000;
  const root = tweet({ id: '1856000000000000700', by: CARA, text: 'Planting day: forty tomato seedlings', ts: now - 10 * H, counts: { replies: 3 } });
  const answer = tweet({ id: '1856000000000000701', by: FINN, layout: 'old', text: 'which kind?', ts: now - 9 * H, replyTo: { id: root.rest_id, by: CARA }, root: root.rest_id });
  const focal = tweet({ id: '1856000000000000702', by: CARA, text: 'San Marzano, mostly https://t.co/s4nM', ts: now - 8 * H, replyTo: { id: answer.rest_id, by: FINN }, root: root.rest_id, urls: [{ url: 'https://t.co/s4nM', expanded: 'https://cara.example/san-marzano', display: 'cara.example/san-marzano' }], counts: { likes: 4, replies: 5 } });
  /** A reply to the focal post. */
  const r = (id: string, by: Person, text: string, hours: number, layout?: 'old' | 'new') => tweet({ id, by, text, ts: now - hours * H, replyTo: { id: focal.rest_id, by: CARA }, root: root.rest_id, ...(layout ? { layout } : {}) });
  const self1 = r('1856000000000000710', CARA, 'and six Black Krim', 7.9);
  const self2 = tweet({ id: '1856000000000000711', by: CARA, text: 'plus basil between them', ts: now - 7.8 * H, replyTo: { id: self1.rest_id, by: CARA }, root: root.rest_id });
  const emi1 = r('1856000000000000720', EMI, 'how far apart?', 7);
  const emi2 = tweet({ id: '1856000000000000721', by: CARA, text: 'about 60 cm', ts: now - 6.5 * H, replyTo: { id: emi1.rest_id, by: EMI }, root: root.rest_id });
  const dev1 = withVisibility(r('1856000000000000730', DEV, 'good luck & post pictures', 6, 'old'));
  const ad = tweet({ id: '1856000000000000799', by: DEV, text: 'Buy our seeds', ts: now - H });
  const elsewhere = tweet({ id: '1856000000000000798', by: EMI, text: 'something else entirely', ts: now - 2 * H });
  // Page two: Finn's chain, and two more under Emi's (added to her module).
  const finn1 = r('1856000000000000740', FINN, 'nice', 5, 'old');
  const emi3 = tweet({ id: '1856000000000000722', by: EMI, text: 'thanks!', ts: now - 6 * H, replyTo: { id: emi2.rest_id, by: CARA }, root: root.rest_id });
  const emi4 = tweet({ id: '1856000000000000723', by: CARA, text: 'any time', ts: now - 5.9 * H, replyTo: { id: emi3.rest_id, by: EMI }, root: root.rest_id });
  // Page three: Dev's second.
  const dev2 = r('1856000000000000750', DEV, 'checking back in', 4, 'old');
  const page1 = tweetDetailTimeline([
    detailTweetEntry(root),
    detailTweetEntry(answer),
    detailTweetEntry(focal),
    conversationModule([self1, self2], { showMore: 'DAABself-more' }),
    conversationModule([emi1, emi2]),
    conversationModule([tombstone()], { id: '1856000000000000725' }),
    promotedDetailEntry(ad),
    conversationModule([dev1]),
    relatedEntry([elsewhere]),
    detailCursorEntry('Bottom', 'DAABthread-page2'),
  ]);
  const page2 = tweetDetailTimeline([conversationModule([finn1]), detailCursorEntry('ShowMoreThreads', 'DAABthread-page3')], [addToModule(`conversationthread-${emi1.rest_id}`, [emi3, emi4])]);
  const page3 = tweetDetailTimeline([conversationModule([dev2])]);
  return { root, answer, focal, self1, self2, emi1, emi2, emi3, emi4, dev1, finn1, dev2, ad, elsewhere, page1, page2, page3, cursors: { page2: 'DAABthread-page2', page3: 'DAABthread-page3' } };
}

// ---------------------------------------------------------- answering on X
/** The answers of X's write calls, as its GraphQL gives them. */
export const favoriteResponse = () => ({ data: { favorite_tweet: 'Done' } });
export const unfavoriteResponse = () => ({ data: { unfavorite_tweet: 'Done' } });
export const createRetweetResponse = (sourceId: string, retweetId: string) => ({ data: { create_retweet: { retweet_results: { result: { rest_id: retweetId, legacy: { full_text: 'RT', id_str: retweetId, retweeted_status_id_str: sourceId } } } } } });
export const deleteRetweetResponse = (sourceId: string) => ({ data: { unretweet: { source_tweet_results: { result: { rest_id: sourceId, legacy: { full_text: '' } } } } } });
export const createTweetResponse = (t: any) => ({ data: { create_tweet: { tweet_results: { result: t } } } });
/** An X error answer: `{ errors: [{ message, code }], data: {} }`. */
export const xErrorResponse = (message: string, code: number) => ({ errors: [{ message, code, kind: 'Permissions', name: 'AuthorizationError', source: 'Client', tracing: { trace_id: 'f4ke' } }], data: {} });
/** A post read alone (TweetResultByRestId). */
export const tweetResultResponse = (t: any) => ({ data: { tweetResult: t ? { result: t } : {} } });
/**
 * sendTweet's own answer once the page has normalized it (normalizr): the post flat (its legacy fields at the top, its
 * author as an id), by id, and the id.
 */
export function normalizedTweet(t: any) {
  return { entities: { tweets: { [t.rest_id]: { ...t.legacy, id_str: t.rest_id, user: t.core.user_results.result.rest_id } }, users: {} }, result: t.rest_id };
}
/** Who liked or reposted a post (Favoriters, Retweeters): TimelineUser items, then Top and Bottom cursors. */
export function reactorsTimeline(users: any[], bottom: string | null) {
  const entries = users.map((u, i) => ({
    entryId: `user-${u.rest_id}`,
    sortIndex: String(1_900_000_000_000_000_000n - BigInt(i)),
    content: { entryType: 'TimelineTimelineItem', __typename: 'TimelineTimelineItem', itemContent: { itemType: 'TimelineUser', __typename: 'TimelineUser', user_results: { result: u }, userDisplayType: 'User' }, clientEventInfo: { component: 'FavoritersTimeline', element: 'user' } },
  }));
  return { instructions: [{ type: 'TimelineAddEntries', entries: [...entries, ...(bottom ? [cursorEntry('Bottom', bottom, 1)] : []), cursorEntry('Top', 'DAAHreactors-top', 2)] }, { type: 'TimelineTerminateTimeline', direction: 'Top' }] };
}
export const favoritersResponse = (timeline: any) => ({ data: { favoriters_timeline: { timeline } } });
export const retweetersResponse = (timeline: any) => ({ data: { retweeters_timeline: { timeline } } });
export const bookmarkResponse = () => ({ data: { tweet_bookmark_put: 'Done' } });
export const unbookmarkResponse = () => ({ data: { tweet_bookmark_delete: 'Done' } });
/** A card as the cards API gives it (a vote's answer, a card read alone): its values by name, not as a list. */
export function cardRest(card: any) {
  return { card: { name: card.legacy.name, url: card.legacy.url, card_type_url: 'http://card-type-url-is-deprecated.invalid', binding_values: Object.fromEntries(card.legacy.binding_values.map((b: any) => [b.key, b.value])) } };
}
export const deleteTweetResponse = () => ({ data: { delete_tweet: { tweet_results: {} } } });

// ------------------------------------------------------------ home timelines
// HomeTimeline (For you) and HomeLatestTimeline (Following), as x.com's Home gets them (`data.home.home_timeline_urt`):
// `tweet-<id>` items (For you's with a social-context line), `home-conversation-<n>` modules (a thread, oldest first),
// ads (`promoted-tweet-…`, promotedMetadata), who to follow (a module of users), prompts, and Top and Bottom cursors.
/** "Ann Lee liked": X's line over a post someone you follow liked, linking to them. */
export function likedContext(p: Person) {
  return { type: 'TimelineGeneralContext', contextType: 'Like', text: `${p.name} liked`, landingUrl: { url: `twitter://user?id=${p.id}`, urlType: 'DeepLink' } };
}
/** "Followed by Ann Lee and 2 others" over a post by someone you don't follow. */
export function followedByContext(p: Person, others: number) {
  return { type: 'TimelineGeneralContext', contextType: 'Follow', text: `Followed by ${p.name} and ${others} others`, landingUrl: { url: `twitter://user?id=${p.id}`, urlType: 'DeepLink' } };
}
/** A topic's line ("Gardening"): X's TimelineTopicContext. */
export function topicContext(name: string) {
  return { type: 'TimelineTopicContext', topic: { id: b64(`Topic:${name}`), topic_id: '1700000000000000001', name, following: true, description: '' }, functionalType: 'Basic' };
}
/** A post as a home entry, with its social-context line when it has one. */
export function homeTweetEntry(t: any, sortIndex: string, context?: any) {
  return {
    entryId: `tweet-${idOf(t)}`,
    sortIndex,
    content: {
      entryType: 'TimelineTimelineItem',
      __typename: 'TimelineTimelineItem',
      itemContent: { ...tweetItemContent(t), ...(context ? { socialContext: context } : {}) },
      feedbackInfo: { feedbackKeys: ['1a2b3c'] },
      clientEventInfo: { component: context ? 'suggest_ranked_organic_tweet' : 'following_in_network', element: 'tweet', details: { timelinesDetails: { injectionType: 'RankedOrganicTweet', controllerData: 'DAACDAABDAAB' } } },
    },
  };
}
/** A thread as Home shows one: a `home-conversation-<n>` module, its posts oldest first. */
export function homeConversation(posts: any[], sortIndex: string) {
  const id = `home-conversation-${sortIndex}`;
  return {
    entryId: id,
    sortIndex,
    content: {
      entryType: 'TimelineTimelineModule',
      __typename: 'TimelineTimelineModule',
      items: posts.map((t, i) => ({ entryId: `${id}-tweet-${idOf(t)}`, dispensable: i < posts.length - 1, item: { itemContent: tweetItemContent(t), clientEventInfo: { component: 'following_in_network', element: 'tweet' } } })),
      displayType: 'VerticalConversation',
      metadata: { conversationMetadata: { allTweetIds: posts.map(idOf), enableDeduplication: true } },
      clientEventInfo: { component: 'following_in_network', element: 'conversation' },
    },
  };
}
/** An ad in Home. */
export function promotedHomeEntry(t: any, sortIndex: string) {
  return { entryId: `promoted-tweet-${idOf(t)}-5e6f7a`, sortIndex, content: { entryType: 'TimelineTimelineItem', __typename: 'TimelineTimelineItem', itemContent: { ...tweetItemContent(t), promotedMetadata: { advertiser_results: { result: { __typename: 'User', rest_id: t.core.user_results.result.rest_id } }, disclosureType: 'NoDisclosure', impressionId: 'imp', impressionString: 'imp', clickTrackingInfo: {} } }, clientEventInfo: { component: 'promoted_tweet', element: 'tweet' } } };
}
/** Who to follow: a module of users, with its header and "Show more". */
export function whoToFollowModule(people: Person[], sortIndex: string) {
  const id = `who-to-follow-${sortIndex}`;
  return {
    entryId: id,
    sortIndex,
    content: {
      entryType: 'TimelineTimelineModule',
      __typename: 'TimelineTimelineModule',
      items: people.map((p) => ({ entryId: `${id}-user-${p.id}`, item: { itemContent: { itemType: 'TimelineUser', __typename: 'TimelineUser', user_results: { result: userNew(p) }, userDisplayType: 'User' }, clientEventInfo: { component: 'suggest_who_to_follow', element: 'user' } } })),
      displayType: 'Vertical',
      header: { displayType: 'Classic', text: 'Who to follow', sticky: false },
      footer: { displayType: 'Classic', text: 'Show more', landingUrl: { url: 'twitter://connect_people?display_location=timeline', urlType: 'DeepLink' } },
      clientEventInfo: { component: 'suggest_who_to_follow', element: 'module' },
    },
  };
}
/** A prompt X puts among the posts ("Turn on notifications"). */
export function messagePromptEntry(sortIndex: string) {
  return { entryId: `messageprompt-${sortIndex}`, sortIndex, content: { entryType: 'TimelineTimelineItem', __typename: 'TimelineTimelineItem', itemContent: { itemType: 'TimelineMessagePrompt', __typename: 'TimelineMessagePrompt', content: { contentType: 'TimelineInlinePrompt', headerText: 'Turn on notifications' } } } };
}
/** A gone post where a post was. */
export function tombstoneHomeEntry(sortIndex: string) {
  return { entryId: `tweet-1700000000000000099`, sortIndex, content: { entryType: 'TimelineTimelineItem', __typename: 'TimelineTimelineItem', itemContent: { itemType: 'TimelineTweet', __typename: 'TimelineTweet', tweet_results: { result: tombstone() } } } };
}
/** A home timeline's page: its entries, cursors among them (Top first, Bottom last, as X sends them). */
export function homeTimeline(entries: any[], page: 'following' | 'for_you' = 'following') {
  return { instructions: [{ type: 'TimelineAddEntries', entries }], responseObjects: { feedbackActions: [] }, metadata: { scribeConfig: { page } } };
}
/** The whole GraphQL answer of HomeTimeline or HomeLatestTimeline. */
export const homeResponse = (timeline: any) => ({ data: { home: { home_timeline_urt: timeline } } });

/**
 * Home for the tests and the fake x.com. Following, newest first: Cara's post, Dev reposting Emi, Finn and Cara's okra
 * thread (a home-conversation of three), an ad, who to follow (Ann, Emi), a prompt; then a second page with Dev's older
 * post; then nothing (the end). For you: Emi's balcony post with "Ann Lee liked", Finn's on a topic, a gone post,
 * Cara's with "Followed by Ann Lee and 2 others", an ad; a second page with one more of Cara's. Each page has Top and
 * Bottom cursors; a Top cursor gives nothing new.
 */
export function homeWorld(now: number) {
  const H = 3600_000;
  const plain = tweet({ id: '1856000000000001001', by: CARA, text: 'first beans of the year', ts: now - H, counts: { likes: 2 } });
  const reposted = tweet({ id: '1856000000000001002', by: EMI, text: 'seed swap on saturday', ts: now - 5 * H });
  const repost = tweet({ id: '1856000000000001003', by: DEV, layout: 'old', text: '', ts: now - 2 * H, repost: reposted });
  const okra1 = tweet({ id: '1856000000000001010', by: FINN, layout: 'old', text: 'anyone growing okra?', ts: now - 4 * H });
  const okra2 = tweet({ id: '1856000000000001011', by: CARA, text: 'tried once, too cold here', ts: now - 3.5 * H, replyTo: { id: okra1.rest_id, by: FINN } });
  const okra3 = tweet({ id: '1856000000000001012', by: FINN, layout: 'old', text: 'same, a greenhouse maybe', ts: now - 3 * H, replyTo: { id: okra2.rest_id, by: CARA }, root: okra1.rest_id });
  const ad = tweet({ id: '1856000000000001020', by: SHOP, text: 'Seeds, half price', ts: now - 6 * H });
  const older = tweet({ id: '1856000000000001030', by: DEV, layout: 'old', text: 'compost thermometer arrived', ts: now - 30 * H });
  const balcony = tweet({ id: '1856000000000001040', by: EMI, text: 'my balcony jungle', ts: now - 8 * H, media: [{ url: 'https://t.co/b4lc0ny', type: 'photo', img: 'https://pbs.twimg.com/media/Fk7Balcony.jpg', w: 1600, h: 1200, alt: 'plants on a balcony' }], counts: { likes: 40 } });
  const mulch = tweet({ id: '1856000000000001041', by: FINN, layout: 'old', text: 'mulch, explained', ts: now - 9 * H });
  const rain = tweet({ id: '1856000000000001042', by: CARA, text: 'rain at last', ts: now - 10 * H });
  const frost = tweet({ id: '1856000000000001043', by: CARA, text: 'first frost warning', ts: now - 40 * H });
  const c = { followingTop: 'DAAHhome-following-top', following2: 'DAAHhome-following-2', following3: 'DAAHhome-following-3', foryouTop: 'DAAHhome-foryou-top', foryou2: 'DAAHhome-foryou-2', foryou3: 'DAAHhome-foryou-3' };
  const si = (n: number) => String(1_900_000_000_000_000_000n - BigInt(n));
  const following = [
    homeTimeline([cursorEntry('Top', c.followingTop, 1), homeTweetEntry(plain, si(1)), homeTweetEntry(repost, si(2)), homeConversation([okra1, okra2, okra3], si(3)), promotedHomeEntry(ad, si(4)), whoToFollowModule([ANN, EMI], si(5)), messagePromptEntry(si(6)), cursorEntry('Bottom', c.following2, 2)]),
    homeTimeline([cursorEntry('Top', c.followingTop, 1), homeTweetEntry(older, si(10)), cursorEntry('Bottom', c.following3, 2)]),
    homeTimeline([cursorEntry('Top', c.followingTop, 1), cursorEntry('Bottom', c.following3, 2)]),
  ];
  const foryou = [
    homeTimeline([cursorEntry('Top', c.foryouTop, 1), homeTweetEntry(balcony, si(1), likedContext(ANN)), homeTweetEntry(mulch, si(2), topicContext('Gardening')), tombstoneHomeEntry(si(3)), homeTweetEntry(rain, si(4), followedByContext(ANN, 2)), promotedHomeEntry(ad, si(5)), cursorEntry('Bottom', c.foryou2, 2)], 'for_you'),
    homeTimeline([cursorEntry('Top', c.foryouTop, 1), homeTweetEntry(frost, si(10)), cursorEntry('Bottom', c.foryou3, 2)], 'for_you'),
    homeTimeline([cursorEntry('Top', c.foryouTop, 1), cursorEntry('Bottom', c.foryou3, 2)], 'for_you'),
  ];
  return { plain, reposted, repost, okra1, okra2, okra3, ad, older, balcony, mulch, rain, frost, following, foryou, cursors: c };
}

// ------------------------------------------------------------------ your likes
/** A snowflake id made at `ms` (X's epoch, the low 22 bits as given). */
export const snowflakeAt = (ms: number, low = 0) => String(((BigInt(ms) - 1288834974657n) << 22n) | BigInt(low));
/** The whole GraphQL answer of Likes: the timeline under the user, as the Posts tab's. */
export const likesResponse = (timeline: any) => ({ data: { user: { result: { __typename: 'User', timeline: { timeline } } } } });
/**
 * The account's Likes tab: two pages and an empty last one, newest like first: a short video, a long one, a picture,
 * an ad, a post that is gone, then on the second page an old post and a newer one liked before it. The sort indexes
 * are as X gives them: a snowflake of the read's own time, counting down (they say nothing about the likes).
 */
export function likesWorld(now: number) {
  const H = 3600_000;
  const song = tweet({ id: '1856000000000003001', by: CARA, text: 'new single out today', ts: now - 30 * H, media: [{ url: 'https://t.co/s0ng', type: 'video', img: 'https://pbs.twimg.com/amplify_video_thumb/1/img/song.jpg', w: 1920, h: 1080, durationMs: 214_000 }] });
  const talk = tweet({ id: '1856000000000003002', by: DEV, layout: 'old', text: 'the whole talk', ts: now - 50 * H, media: [{ url: 'https://t.co/t4lk', type: 'video', img: 'https://pbs.twimg.com/amplify_video_thumb/2/img/talk.jpg', w: 1280, h: 720, durationMs: 2_700_000 }] });
  const pic = tweet({ id: '1856000000000003003', by: EMI, text: 'tomatoes', ts: now - 3 * H, media: [{ url: 'https://t.co/t0m', type: 'photo', img: 'https://pbs.twimg.com/media/Tom.jpg', w: 800, h: 600 }] });
  const ad = tweet({ id: '1856000000000003004', by: SHOP, text: 'Seeds, half price', ts: now - 6 * H });
  const old = tweet({ id: '1856000000000003005', by: FINN, layout: 'old', text: 'a song from 2019', ts: now - 400 * 24 * H });
  const odd = tweet({ id: '1856000000000003006', by: CARA, text: 'liked before the old one', ts: now - 60 * H });
  const c = { top: 'DAAHlikes-top', page2: 'DAAHlikes-2', page3: 'DAAHlikes-3' };
  const si = (n: number) => String(BigInt(snowflakeAt(now, 4000)) - BigInt(n));
  const pages = [
    homeTimeline([cursorEntry('Top', c.top, 1), homeTweetEntry(song, si(1)), homeTweetEntry(talk, si(2)), homeTweetEntry(pic, si(3)), promotedHomeEntry(ad, si(4)), tombstoneHomeEntry(si(5)), cursorEntry('Bottom', c.page2, 2)]),
    homeTimeline([cursorEntry('Top', c.top, 1), homeTweetEntry(old, si(6)), homeTweetEntry(odd, si(7)), cursorEntry('Bottom', c.page3, 2)]),
    homeTimeline([cursorEntry('Top', c.top, 1), cursorEntry('Bottom', c.page3, 2)]),
  ];
  return { song, talk, pic, ad, old, odd, pages, cursors: c };
}

// ------------------------------------------------------------------ follow lists
/** The whole GraphQL answer of Following, Followers or FollowersYouKnow: a user timeline of TimelineUser items. */
export const followsResponse = (timeline: any) => ({ data: { user: { result: { __typename: 'User', timeline: { timeline } } } } });

