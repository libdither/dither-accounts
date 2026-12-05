import { describe, expect, test } from 'bun:test';
import { articleMarkdown, FeedTracker, feedConvId, HOME_ABOVE, idTime, LIVE_MS, parseArchiveJs, parseCard, parseFollows, parseHome, parseLikes, parseNotifications, parsePost, parseProfileUser, parsePublished, parseReactors, parseTweetDetail, parseUser, parseUserTweets, personAbout, postMediaProblem, postPollProblem, REPLY_CONTROL, unavailablePost, X_ACTOR, xDate } from '../src/feed.ts';
import { Drops } from '../src/validate.ts';
import { ANN, articleOf, block, CARA, communityNote, communityOf, followsResponse, linkCard, pollCard, tombstone, followedByContext, homeConversation, homeResponse, homeTimeline, homeTweetEntry, homeWorld, likesResponse, likesWorld, likedContext, topicContext, favoritersResponse, normalizedTweet, reactorsTimeline, retweetersResponse, tweetResultResponse, conversationModule, cursorEntry, DEV, detailCursorEntry, detailTweetEntry, EMI, FINN, gardenThread, ME, notificationEntry, notificationsResponse, notificationsTimeline, tweet, tweetDetailResponse, tweetDetailTimeline, tweetEntry, userByRestIdResponse, userFlat, userNew, userOld, userTweetsResponse, userTweetsTimeline, withVisibility, xDateStr } from './feed-fixtures.ts';

const NOW = Date.now();
const MIN = 60_000;
const H = 3600_000;
const myPost = tweet({ id: '1800000000000000001', by: ME, text: 'tomatoes are finally red', ts: NOW - 30 * H, counts: { likes: 3, reposts: 1 } });
const myLong = tweet({ id: '1800000000000000002', by: ME, text: '', note: `A long one. ${'word '.repeat(80)}the end`, ts: NOW - 40 * H });

function page() {
  return notificationsTimeline([
    cursorEntry('Top', 'DAABDAABCgABTop1', NOW),
    notificationEntry({ id: 'AAAAAQ1', icon: 'heart_icon', ts: NOW - 5 * MIN, text: 'Cara C and 2 others liked your post', from: [userNew(CARA), userOld(DEV), userNew(EMI)], targets: [myPost], url: `https://x.com/${ME.handle}/status/${myPost.rest_id}` }),
    tweetEntry(withVisibility(tweet({ id: '1800000000000000101', by: CARA, text: 'love this & want some', ts: NOW - 20 * MIN, replyTo: { id: myPost.rest_id, by: ME } })), 'user_replied_to_your_tweet', NOW - 20 * MIN),
    tweetEntry(tweet({ id: '1800000000000000102', by: EMI, text: `hey @${ME.handle} look https://t.co/gArd3n`, ts: NOW - 50 * MIN, urls: [{ url: 'https://t.co/gArd3n', expanded: 'https://emi.example/garden', display: 'emi.example/garden' }] }), 'user_mentioned_you', NOW - 50 * MIN),
    tweetEntry(tweet({ id: '1800000000000000103', by: FINN, layout: 'old', text: 'this, exactly', ts: NOW - 2 * H, quote: myLong }), 'user_quoted_your_tweet', NOW - 2 * H),
    notificationEntry({ id: 'AAAAAQ2', icon: 'retweet_icon', ts: NOW - 3 * H, text: 'Finn F reposted your post', from: [userOld(FINN)], targets: [myPost], element: 'users_retweeted_your_tweet' }),
    notificationEntry({ id: 'AAAAAQ3', icon: 'person_icon', ts: NOW - 4 * H, text: 'Dev D followed you', from: [userOld(DEV)], element: 'follow_from_recommended_user' }),
    notificationEntry({ id: 'AAAAAQ4', icon: 'milestone_icon', ts: NOW - 5 * H, text: 'Your post was seen 1,000 times', from: [], targets: [myPost], element: 'generic_milestone' }),
    cursorEntry('Bottom', 'DAABDAABCgABBottom1', NOW - 6 * H),
  ]);
}

describe('users', () => {
  test("2025's layout: names in core, the picture in avatar, follows in relationship_perspectives, links expanded", () => {
    const u = parseUser(userNew(CARA), new Drops())!;
    expect(u).toEqual({
      id: CARA.id,
      handle: CARA.handle,
      name: CARA.name,
      avatar: `https://pbs.twimg.com/profile_images/${CARA.id}/${CARA.handle}_normal.jpg`,
      bio: 'Gardens, mostly. https://cara.example/garden',
      location: 'Lisbon',
      website: { url: 'https://cara.example', display: 'cara.example' },
      createdAt: CARA.createdAt!,
      followers: 120,
      following: 80,
      posts: 900,
      followsYou: true,
      followedByMe: true,
      banner: `https://pbs.twimg.com/profile_banners/${CARA.id}/1600000000`,
    });
  });
  test('the older layout (all in legacy) and the flat one the user lookup normalizes to', () => {
    const old = parseUser(userOld(DEV), new Drops())!;
    expect(old).toMatchObject({ id: DEV.id, handle: DEV.handle, name: DEV.name, bio: 'builds things & breaks them', createdAt: DEV.createdAt!, followers: 3400, followsYou: true, followedByMe: false, location: null });
    expect(old.avatar).toMatch(/^https:\/\/pbs\.twimg\.com\//);
    const flat = parseProfileUser(userFlat(FINN), new Drops())!;
    expect(flat).toMatchObject({ id: FINN.id, handle: FINN.handle, name: FINN.name, location: 'Oslo', followers: 800, followedByMe: true, followsYou: false });
    expect(parseProfileUser(userByRestIdResponse(userNew(EMI)), new Drops())).toMatchObject({ id: EMI.id, handle: EMI.handle });
  });
  test('what is not a user is dropped and counted', () => {
    const d = new Drops();
    expect(parseUser({ __typename: 'UserUnavailable', reason: 'Suspended' }, d)).toBeNull();
    expect(parseUser({ ...userNew(EMI), rest_id: 'abc' }, d)).toBeNull();
    expect(parseUser({ ...userNew(EMI), core: { screen_name: 'not a handle' } }, d)).toBeNull();
    expect(Object.fromEntries(d.counts)).toEqual({ 'user.UserUnavailable': 1, 'user.bad-id': 1, 'user.bad-handle': 1 });
    // A picture somewhere else is left out, not passed on.
    expect(parseUser({ ...userNew(EMI), avatar: { image_url: 'https://evil.example/a.jpg' } }, d)!.avatar).toBeNull();
  });
  test('personAbout: bio, counts, follows, links and location; following when you follow them, a stranger when X says you do not', () => {
    expect(personAbout(parseUser(userNew(CARA), new Drops())!)).toEqual({
      displayName: 'Cara C',
      handle: 'cara_c',
      avatar: `https://pbs.twimg.com/profile_images/${CARA.id}/${CARA.handle}_normal.jpg`,
      bio: 'Gardens, mostly. https://cara.example/garden',
      createdAt: CARA.createdAt!,
      banner: `https://pbs.twimg.com/profile_banners/${CARA.id}/1600000000`,
      relationship: 'following',
      followsYou: true,
      counts: { followers: 120, following: 80, posts: 900 },
      links: [
        { label: 'X', value: '@cara_c', url: 'https://x.com/cara_c' },
        { label: 'Website', value: 'cara.example', url: 'https://cara.example' },
      ],
      facts: [{ label: 'Location', value: 'Lisbon' }],
    });
    const emi = personAbout(parseUser(userNew(EMI), new Drops())!);
    // Neither follows the other: a stranger, which is what offers Follow on their page.
    expect(emi.relationship).toBe('stranger');
    expect(emi.followsYou).toBe(false);
    expect(emi.facts).toBeUndefined();
  });
});

describe('posts', () => {
  const ctx = () => ({ users: new Map(), drops: new Drops() });
  test("X's date format", () => {
    expect(xDate('Wed Oct 10 20:19:24 +0000 2018')).toBe(Date.UTC(2018, 9, 10, 20, 19, 24));
    expect(xDate(xDateStr(NOW - 1000))).toBe(Math.floor((NOW - 1000) / 1000) * 1000);
    expect(xDate('nonsense')).toBeNull();
  });
  test('a reply: its leading @name not shown, entities unescaped, replyTo with the author; the author noted', () => {
    const c = ctx();
    const p = parsePost(tweet({ id: '1800000000000000101', by: CARA, text: 'love this & want some', ts: NOW - MIN, replyTo: { id: '1800000000000000001', by: ME }, counts: { likes: 2, views: 40 } }), c)!;
    expect(p).toEqual({ id: '1800000000000000101', url: 'https://x.com/cara_c/status/1800000000000000101', ts: Math.floor((NOW - MIN) / 1000) * 1000, author: CARA.id, text: 'love this & want some', replyTo: { id: '1800000000000000001', author: ME.id }, root: '1800000000000000001', counts: { replies: 0, reposts: 0, likes: 2, quotes: 0, views: 40 }, viewer: { liked: false, reposted: false }, lang: 'en' });
    expect(c.users.get(CARA.id)).toMatchObject({ handle: 'cara_c' });
  });
  test('TweetWithVisibilityResults is the post inside; a long post is its note text; links and media urls', () => {
    const c = ctx();
    // The language X says it is in, for translation; a tag that is no tag is left out.
    expect(parsePost(tweet({ id: '1800000000000000102', by: CARA, text: 'おはよう', ts: NOW, lang: 'ja' }), c)!.lang).toBe('ja');
    expect(parsePost(tweet({ id: '1800000000000000103', by: CARA, text: 'x', ts: NOW, lang: '<b>' }), c)!.lang).toBeUndefined();
    const long = parsePost(withVisibility(myLong), c)!;
    expect(long.text).toBe(`A long one. ${'word '.repeat(80)}the end`);
    const pic = parsePost(tweet({ id: '1800000000000000201', by: DEV, layout: 'old', text: 'see https://t.co/l1nk', ts: NOW - H, urls: [{ url: 'https://t.co/l1nk', expanded: 'https://dev.example/x', display: 'dev.example/x' }], media: [{ url: 'https://t.co/m3d1a', type: 'photo', img: 'https://pbs.twimg.com/media/AbC1.jpg', w: 1200, h: 800, alt: 'a red tomato' }] }), c)!;
    expect(pic.text).toBe('see https://dev.example/x');
    expect(pic.media).toEqual([{ kind: 'image', url: 'https://pbs.twimg.com/media/AbC1.jpg', width: 1200, height: 800, alt: 'a red tomato' }]);
    const vid = parsePost(tweet({ id: '1800000000000000202', by: DEV, text: 'clip', ts: NOW - H, media: [{ url: 'https://t.co/v1d', type: 'video', img: 'https://pbs.twimg.com/ext_tw_video_thumb/1/pu/img/x.jpg', w: 640, h: 360 }] }), c)!;
    expect(vid.media![0]).toMatchObject({ kind: 'video', url: 'https://pbs.twimg.com/ext_tw_video_thumb/1/pu/img/x.jpg' });
  });
  test('a repost has repostOf and no text of its own; a quote has quoteOf and its own text without the link', () => {
    const c = ctx();
    const rt = parsePost(tweet({ id: '1800000000000000301', by: CARA, text: '', ts: NOW - H, repost: tweet({ id: '1800000000000000300', by: DEV, text: 'original thought', ts: NOW - 2 * H }) }), c)!;
    expect(rt).toMatchObject({ id: '1800000000000000301', author: CARA.id, text: '', repostOf: { id: '1800000000000000300', author: DEV.id, text: 'original thought' } });
    const q = parsePost(tweet({ id: '1800000000000000302', by: FINN, layout: 'old', text: 'this, exactly', ts: NOW - H, quote: myPost }), c)!;
    expect(q).toMatchObject({ text: 'this, exactly', quoteOf: { id: myPost.rest_id, author: ME.id, text: 'tomatoes are finally red' } });
    expect([...c.users.keys()].sort()).toEqual([ME.id, CARA.id, DEV.id, FINN.id].sort());
  });
  test('tombstones and posts without an id or a time are dropped and counted', () => {
    const c = ctx();
    expect(parsePost({ __typename: 'TweetTombstone', tombstone: {} }, c)).toBeNull();
    expect(parsePost({ ...myPost, rest_id: 'x', legacy: { ...myPost.legacy, id_str: 'y' } }, c)).toBeNull();
    expect(parsePost({ ...myPost, legacy: { ...myPost.legacy, created_at: 'soon' } }, c)).toBeNull();
    expect(Object.fromEntries(c.drops.counts)).toEqual({ 'post.TweetTombstone': 1, 'post.bad-id': 1, 'post.no-time': 1 });
  });
});

describe('what a post holds beyond words and pictures', () => {
  const ctx = () => ({ users: new Map(), drops: new Drops() });
  const T = '1856000000000000';
  test('a video plays from its best MP4 at or under 2.5 Mbit/s (never the HLS playlist); a GIF from its one MP4; a marked one says its warning', () => {
    const variants = [
      { content_type: 'application/x-mpegURL', url: 'https://video.twimg.com/ext_tw_video/1/pu/pl/a.m3u8' },
      { content_type: 'video/mp4', bitrate: 256_000, url: 'https://video.twimg.com/ext_tw_video/1/pu/vid/avc1/480x270/lo.mp4?tag=12' },
      { content_type: 'video/mp4', bitrate: 2_176_000, url: 'https://video.twimg.com/ext_tw_video/1/pu/vid/avc1/1280x720/mid.mp4?tag=12' },
      { content_type: 'video/mp4', bitrate: 10_368_000, url: 'https://video.twimg.com/ext_tw_video/1/pu/vid/avc1/1920x1080/hi.mp4?tag=12' },
    ];
    const p = parsePost(tweet({ id: `${T}801`, by: CARA, text: 'watch', ts: NOW - H, media: [{ url: 'https://t.co/v1', type: 'video', img: 'https://pbs.twimg.com/ext_tw_video_thumb/1/pu/img/a.jpg', w: 1920, h: 1080, durationMs: 31_000, variants, sensitive: { graphic_violence: true } }] }), ctx())!;
    expect(p.media).toEqual([{ kind: 'video', url: 'https://pbs.twimg.com/ext_tw_video_thumb/1/pu/img/a.jpg', width: 1920, height: 1080, durationMs: 31_000, play: { url: variants[2]!.url, mime: 'video/mp4', width: 1280, height: 720 }, warning: 'Graphic violence' }]);
    const gif = parsePost(tweet({ id: `${T}802`, by: CARA, text: '', ts: NOW - H, media: [{ url: 'https://t.co/g1', type: 'animated_gif', img: 'https://pbs.twimg.com/tweet_video_thumb/G.jpg', w: 480, h: 360, variants: [{ content_type: 'video/mp4', bitrate: 0, url: 'https://video.twimg.com/tweet_video/G.mp4' }] }] }), ctx())!;
    expect(gif.media).toEqual([{ kind: 'gif', url: 'https://pbs.twimg.com/tweet_video_thumb/G.jpg', width: 480, height: 360, play: { url: 'https://video.twimg.com/tweet_video/G.mp4', mime: 'video/mp4' } }]);
    // Only files above the limit: the smallest of them. A file somewhere else is not passed on; a picture never plays.
    const big = parsePost(tweet({ id: `${T}803`, by: CARA, text: '', ts: NOW - H, media: [{ url: 'https://t.co/v3', type: 'video', img: 'https://pbs.twimg.com/a.jpg', w: 10, h: 10, variants: [variants[3]!, { content_type: 'video/mp4', bitrate: 5_000_000, url: 'https://video.twimg.com/x/vid/avc1/1600x900/b.mp4' }] }] }), ctx())!;
    expect(big.media![0]!.play!.url).toBe('https://video.twimg.com/x/vid/avc1/1600x900/b.mp4');
    const away = parsePost(tweet({ id: `${T}804`, by: CARA, text: '', ts: NOW - H, media: [{ url: 'https://t.co/v4', type: 'video', img: 'https://pbs.twimg.com/a.jpg', w: 10, h: 10, variants: [{ content_type: 'video/mp4', bitrate: 1, url: 'https://evil.example/v.mp4' }] }] }), ctx())!;
    expect(away.media![0]!.play).toBeUndefined();
    expect(parsePost(tweet({ id: `${T}805`, by: CARA, text: '', ts: NOW - H, media: [{ url: 'https://t.co/p5', type: 'photo', img: 'https://pbs.twimg.com/media/p.jpg', w: 10, h: 10, sensitive: { adult_content: true } }] }), ctx())!.media).toEqual([{ kind: 'image', url: 'https://pbs.twimg.com/media/p.jpg', width: 10, height: 10, warning: 'Adult content' }]);
  });

  test("a link's card: where its t.co link goes, its title, site and picture; the link leaves the end of the words", () => {
    const urls = [{ url: 'https://t.co/card1', expanded: 'https://news.example/story?a=1', display: 'news.example/story' }];
    const large = parsePost(tweet({ id: `${T}811`, by: CARA, text: 'Read this https://t.co/card1', ts: NOW - H, urls, card: linkCard({ name: 'summary_large_image', short: 'https://t.co/card1', title: 'A story &amp; more', description: 'What happened', domain: 'news.example', image: 'https://pbs.twimg.com/card_img/1/a.jpg' }) }), ctx())!;
    expect(large.text).toBe('Read this');
    expect(large.card).toEqual({ url: 'https://news.example/story?a=1', title: 'A story & more', description: 'What happened', site: 'news.example', image: 'https://pbs.twimg.com/card_img/1/a.jpg', size: 'large' });
    expect(large.poll).toBeUndefined();
    const small = parsePost(tweet({ id: `${T}812`, by: CARA, text: 'https://t.co/card1 is good', ts: NOW - H, urls, card: linkCard({ name: 'summary', short: 'https://t.co/card1', title: 'A story', domain: 'news.example', image: 'https://pbs.twimg.com/card_img/1/s.jpg' }) }), ctx())!;
    // Not at the end: the link stays where it was written.
    expect(small.text).toBe('https://news.example/story?a=1 is good');
    expect(small.card).toMatchObject({ size: 'small', image: 'https://pbs.twimg.com/card_img/1/s.jpg' });
    const player = parsePost(tweet({ id: `${T}813`, by: CARA, text: 'https://t.co/card1', ts: NOW - H, urls, card: linkCard({ name: 'player', short: 'https://t.co/card1', title: 'A video', domain: 'video.example', image: 'https://pbs.twimg.com/card_img/1/p.jpg' }) }), ctx())!;
    expect(player.card).toMatchObject({ kind: 'player', size: 'large', url: 'https://news.example/story?a=1' });
    expect(player.text).toBe('');
    // A picture somewhere else is left out; a card with nothing to show, or going nowhere, is dropped and counted.
    const c = ctx();
    expect(parseCard(linkCard({ name: 'summary', short: 'https://t.co/card1', title: 'T', domain: 'd.example', image: 'https://evil.example/a.jpg' }), [{ url: 'https://t.co/card1', expanded_url: 'https://d.example/' }], c).card).toEqual({ url: 'https://d.example/', title: 'T', site: 'd.example' });
    expect(parseCard({ legacy: { name: 'summary', url: 'card://9', binding_values: [] } }, [], c)).toEqual({});
    expect(parseCard({ legacy: { name: 'summary', url: 'https://t.co/x', binding_values: [] } }, [], c)).toEqual({});
    expect(Object.fromEntries(c.drops.counts)).toEqual({ 'card.no-url-summary': 1, 'card.empty-summary': 1 });
  });

  test("a Space and a broadcast are cards that open on X; an ad's unified card gives its title, site and picture", () => {
    const c = ctx();
    expect(parseCard({ legacy: { name: '3691233323:audiospace', url: 'https://t.co/sp', binding_values: [{ key: 'id', value: { string_value: '1AbCdEfGhIjKl', type: 'STRING' } }, { key: 'card_url', value: { string_value: 'https://t.co/sp', type: 'STRING' } }] } }, [], c).card).toEqual({ url: 'https://x.com/i/spaces/1AbCdEfGhIjKl', title: 'Space', site: 'X Spaces', kind: 'audio' });
    expect(parseCard({ legacy: { name: '700000000000000001:broadcast', url: 'https://t.co/br', binding_values: [{ key: 'broadcast_url', value: { string_value: 'https://x.com/i/broadcasts/1XyZ', type: 'STRING' } }, { key: 'broadcast_title', value: { string_value: 'Launch day', type: 'STRING' } }, { key: 'broadcast_thumbnail_original', value: { image_value: { url: 'https://pbs.twimg.com/b.jpg', width: 1, height: 1 }, type: 'IMAGE' } }] } }, [], c).card).toEqual({ url: 'https://x.com/i/broadcasts/1XyZ', title: 'Launch day', site: 'X Live', image: 'https://pbs.twimg.com/b.jpg', size: 'large', kind: 'live' });
    const unified = JSON.stringify({ type: 'image_website', component_objects: { details_1: { type: 'details', data: { title: { content: 'Seeds for spring', is_rtl: false }, subtitle: { content: 'seeds.example', is_rtl: false } } }, media_1: { type: 'media', data: { id: '77' } } }, destination_objects: { browser_1: { type: 'browser', data: { url_data: { url: 'https://seeds.example/spring', vanity: 'seeds.example' } } } }, media_entities: { 77: { media_url_https: 'https://pbs.twimg.com/media/seed.jpg' } } });
    expect(parseCard({ legacy: { name: 'unified_card', url: 'card://1', binding_values: [{ key: 'unified_card', value: { string_value: unified, type: 'STRING' } }] } }, [], c).card).toEqual({ url: 'https://seeds.example/spring', title: 'Seeds for spring', site: 'seeds.example', image: 'https://pbs.twimg.com/media/seed.jpg', size: 'large' });
  });

  test('a poll: its choices numbered as X numbers them, the votes, when it closes, and your choice', () => {
    const open = parsePost(tweet({ id: `${T}821`, by: CARA, text: 'Tomatoes or beans?', ts: NOW - H, card: pollCard({ id: '1850000000000000001', choices: [['Tomatoes', 12], ['Beans &amp; peas', 3]], endsAt: NOW + 20 * H }) }), ctx())!;
    expect(open.poll).toEqual({ question: '', options: [{ id: '1', text: 'Tomatoes' }, { id: '2', text: 'Beans & peas' }], expires: Math.floor((NOW + 20 * H) / 1000) * 1000, counts: { 1: 12, 2: 3 }, voters: 15 });
    expect(open.card).toBeUndefined();
    expect(open.text).toBe('Tomatoes or beans?');
    const voted = parsePost(tweet({ id: `${T}822`, by: CARA, text: 'Which?', ts: NOW - H, card: pollCard({ id: '1850000000000000002', choices: [['A', 1], ['B', 2], ['C', 0], ['D', 9]], endsAt: NOW + H, selected: 4 }) }), ctx())!;
    expect(voted.poll).toMatchObject({ mine: ['4'], voters: 12, options: [{ id: '1', text: 'A' }, { id: '2', text: 'B' }, { id: '3', text: 'C' }, { id: '4', text: 'D' }] });
    expect(voted.poll!.ended).toBeUndefined();
    // Closed: X says its counts are final, or its time has passed.
    expect(parsePost(tweet({ id: `${T}823`, by: CARA, text: 'Done', ts: NOW - 30 * H, card: pollCard({ id: '1850000000000000003', choices: [['A', 1], ['B', 2]], endsAt: NOW - 6 * H, final: true }) }), ctx())!.poll!.ended).toBe(true);
    expect(parsePost(tweet({ id: `${T}824`, by: CARA, text: 'Done', ts: NOW - 30 * H, card: pollCard({ id: '1850000000000000004', choices: [['A', 1], ['B', 2]], endsAt: Date.now() - 1000 }) }), ctx())!.poll!.ended).toBe(true);
    // A poll with a choice missing is no poll.
    const c = ctx();
    expect(parseCard({ legacy: { name: 'poll2choice_text_only', url: 'card://5', binding_values: [{ key: 'choice1_label', value: { string_value: 'A', type: 'STRING' } }] } }, [], c)).toEqual({});
    expect(c.drops.counts.get('card.poll-no-choices')).toBe(1);
  });

  test('what X takes as a poll on a new post', () => {
    expect(postPollProblem({ options: ['Yes', 'No'], minutes: 1440 }, false, false, 'Well?')).toBeNull();
    expect(postPollProblem({ options: ['Yes'], minutes: 1440 }, false, false, 'Well?')).toBe('A poll on X has 2 to 4 choices.');
    expect(postPollProblem({ options: ['1', '2', '3', '4', '5'], minutes: 1440 }, false, false, 'Well?')).toBe('A poll on X has 2 to 4 choices.');
    expect(postPollProblem({ options: ['Yes', ' '], minutes: 1440 }, false, false, 'Well?')).toBe('Every choice of a poll needs words.');
    expect(postPollProblem({ options: ['Yes', 'x'.repeat(26)], minutes: 1440 }, false, false, 'Well?')).toBe('A choice on X is at most 25 characters.');
    expect(postPollProblem({ options: ['Yes', 'No'], minutes: 4 }, false, false, 'Well?')).toBe('A poll on X runs from 5 minutes to 7 days.');
    expect(postPollProblem({ options: ['Yes', 'No'], minutes: 10081 }, false, false, 'Well?')).toBe('A poll on X runs from 5 minutes to 7 days.');
    expect(postPollProblem({ options: ['Yes', 'No'], minutes: 60 }, true, false, 'Well?')).toBe('A poll on X goes without pictures or video.');
    expect(postPollProblem({ options: ['Yes', 'No'], minutes: 60 }, false, true, 'Well?')).toBe('A poll on X cannot quote a post.');
    expect(postPollProblem({ options: ['Yes', 'No'], minutes: 60 }, false, false, ' ')).toBe('A poll needs a question.');
    expect(postPollProblem({ options: 'Yes', minutes: 60 }, false, false, 'Well?')).toBe('not a poll');
  });

  test('an article: its title, its preview as the words, its cover as the picture; on its own page the whole body as Markdown', () => {
    const urls = [{ url: 'https://t.co/art1', expanded: 'https://x.com/i/article/1900000000000000001', display: 'x.com/i/article/19…' }];
    const card = parsePost(tweet({ id: `${T}831`, by: CARA, text: 'https://t.co/art1', ts: NOW - H, urls, article: articleOf({ id: '1900000000000000001', title: 'A year of tomatoes', preview: 'What forty seedlings taught me', cover: 'https://pbs.twimg.com/media/cover.jpg' }) }), ctx())!;
    expect(card).toMatchObject({ title: 'A year of tomatoes', text: 'What forty seedlings taught me', media: [{ kind: 'image', url: 'https://pbs.twimg.com/media/cover.jpg', width: 1500, height: 600 }], card: { url: 'https://x.com/i/article/1900000000000000001', title: 'A year of tomatoes', site: 'X Article' } });
    expect(card.article).toBeUndefined();
    const blocks = [
      block('header-one', 'Spring'),
      block('unstyled', 'Sow early & often, see the guide.', [[4, 5, 'Bold'], [12, 6, 'Italic']], [[23, 9, 0]]),
      block('unordered-list-item', 'tomatoes'),
      block('unordered-list-item', 'beans*'),
      block('ordered-list-item', 'dig'),
      block('ordered-list-item', 'plant'),
      block('blockquote', 'Patience.'),
      block('atomic', ' ', [], [[0, 1, 1]]),
      block('atomic', ' ', [], [[0, 1, 2]]),
      block('atomic', ' ', [], [[0, 1, 3]]),
      block('atomic', ' ', [], [[0, 1, 4]]),
      block('header-two', ''),
      block('unstyled', 'The end'),
    ];
    const entityMap = [
      { key: '0', value: { type: 'LINK', mutability: 'MUTABLE', data: { url: 'https://cara.example/guide (1)' } } },
      { key: '1', value: { type: 'MEDIA', mutability: 'IMMUTABLE', data: { caption: 'The bed', mediaItems: [{ localMediaId: 'l1', mediaCategory: 'TweetImage', mediaId: '555' }] } } },
      { key: '2', value: { type: 'DIVIDER', mutability: 'IMMUTABLE', data: {} } },
      { key: '3', value: { type: 'TWEET', mutability: 'IMMUTABLE', data: { tweetId: '1856000000000000700' } } },
      { key: '4', value: { type: 'MARKDOWN', mutability: 'IMMUTABLE', data: { markdown: '```js\nlet x = 1;\n```' } } },
    ];
    const whole = parsePost(tweet({ id: `${T}832`, by: CARA, text: 'https://t.co/art1', ts: NOW - H, urls, article: articleOf({ id: '1900000000000000001', title: 'A year of tomatoes', preview: 'What forty seedlings taught me', blocks, entityMap, media: [{ id: '555', url: 'https://pbs.twimg.com/media/bed.jpg' }] }) }), ctx())!;
    expect(whole.article).toBe(
      ['# Spring', 'Sow **early** & *often,* see [the guide](https://cara.example/guide%20%281%29).', '- tomatoes\n- beans\\*', '1. dig\n2. plant', '> Patience.', '![The bed](https://pbs.twimg.com/media/bed.jpg)', '---', '<https://x.com/i/web/status/1856000000000000700>', '```js\nlet x = 1;\n```', 'The end'].join('\n\n'),
    );
    // With the body there is no card: the page draws the article itself.
    expect(whole.card).toBeUndefined();
    expect(articleMarkdown({}, ctx())).toBe('');
  });

  test('a community note, an edit, a community, who may reply, bookmarks', () => {
    const p = parsePost(
      tweet({ id: `${T}841`, by: CARA, text: 'Tomatoes are vegetables', ts: NOW - H, birdwatch: communityNote('Botanically, a tomato is a fruit. example.org/fruit', '1700000000000000001'), editOf: `${T}840`, community: communityOf('1500000000000000001', 'Kitchen gardens'), policy: 'ByInvitation', bookmarked: true, bookmarks: 4 }),
      ctx(),
    )!;
    expect(p).toMatchObject({
      note: { text: 'Botanically, a tomato is a fruit. example.org/fruit', url: 'https://twitter.com/i/birdwatch/n/1700000000000000001' },
      edited: true,
      place: { id: '1500000000000000001', name: 'Kitchen gardens', url: 'https://x.com/i/communities/1500000000000000001' },
      replies: 'mentioned',
      viewer: { liked: false, reposted: false, bookmarked: true },
      counts: { bookmarks: 4 },
    });
    const plain = parsePost(tweet({ id: `${T}842`, by: CARA, text: 'plain', ts: NOW - H, policy: 'Community' }), ctx())!;
    expect(plain.replies).toBe('following');
    for (const k of ['note', 'edited', 'place', 'card', 'poll', 'title', 'article', 'unavailable'] as const) expect(plain[k]).toBeUndefined();
    expect(plain.counts!.bookmarks).toBeUndefined();
    expect(parsePost(tweet({ id: `${T}843`, by: CARA, text: 'v', ts: NOW - H, policy: 'Verified' }), ctx())!.replies).toBe('verified');
  });

  test("a quoted post X will not show is still a quote: X's line in its place, its time from its id", () => {
    const gone = tombstone('This Post is from an account that no longer exists. Learn more');
    const q = tweet({ id: `${T}851`, by: DEV, text: 'look at this', ts: NOW - H, quote: { ...gone, rest_id: `${T}850` } });
    const c = ctx();
    const p = parsePost(q, c)!;
    expect(p.quoteOf).toEqual({ id: `${T}850`, url: `https://x.com/i/web/status/${T}850`, ts: idTime(`${T}850`), text: '', unavailable: 'This Post is from an account that no longer exists.' });
    expect(p.quoteOf!.ts).toBeGreaterThan(Date.UTC(2024, 0, 1));
    expect(p.text).toBe('look at this');
    expect(c.drops.counts.size).toBe(0);
    expect(unavailablePost({ __typename: 'TweetUnavailable', reason: 'Suspended' }, '20')).toEqual({ id: '20', url: 'https://x.com/i/web/status/20', ts: 0, text: '', unavailable: 'This post is unavailable.' });
    expect(unavailablePost(gone, null)).toBeNull();
    expect(unavailablePost(q, '1')).toBeNull();
  });

  test("a person's check mark, banner, label, protected posts and how you stand with them", () => {
    const base = userNew(EMI);
    const u = parseUser({ ...base, is_blue_verified: true, privacy: { protected: true }, relationship_perspectives: { following: false, followed_by: false, blocking: true }, affiliates_highlighted_label: { label: { description: 'Seed Shop', badge: { url: 'https://pbs.twimg.com/b.png' }, userLabelType: 'BusinessLabel' } } }, new Drops())!;
    expect(u).toMatchObject({ verified: 'Verified', protected: true, blocking: true, label: 'Seed Shop' });
    expect(personAbout(u)).toMatchObject({ relationship: 'blocked', badges: [{ name: 'Verified' }], facts: [{ label: 'Label', value: 'Seed Shop' }, { label: 'Posts', value: 'Protected: only approved followers see them' }] });
    expect(parseUser({ ...base, is_blue_verified: true, verification: { verified_type: 'Business' } }, new Drops())!.verified).toBe('Verified organization');
    expect(parseUser({ ...base, legacy: { ...(base as any).legacy, verified_type: 'Government' } }, new Drops())!.verified).toBe('Government');
    // Not following and not asked: a stranger, which is what offers Follow. Asked (a protected account): requested.
    expect(personAbout(parseUser(base, new Drops())!).relationship).toBe('stranger');
    expect(personAbout(parseUser({ ...base, legacy: { ...(base as any).legacy, follow_request_sent: true } }, new Drops())!).relationship).toBe('requested');
    expect(personAbout(parseUser(base, new Drops())!).badges).toBeUndefined();
  });
});

describe('the notifications timeline', () => {
  test('one message per actor: an aggregated like is three; replies, mentions and quotes carry their post; cursors', () => {
    const d = new Drops();
    const p = parseNotifications(page(), ME.id, d);
    expect(d.total).toBe(0);
    expect(p.top).toBe('DAABDAABCgABTop1');
    expect(p.bottom).toBe('DAABDAABCgABBottom1');
    const byId = Object.fromEntries(p.entries.map((e) => [e.nativeId, e]));
    expect(Object.keys(byId)).toEqual([
      `like:${myPost.rest_id}:${CARA.id}`,
      `like:${myPost.rest_id}:${DEV.id}`,
      `like:${myPost.rest_id}:${EMI.id}`,
      'reply:1800000000000000101',
      'mention:1800000000000000102',
      'quote:1800000000000000103',
      `repost:${myPost.rest_id}:${FINN.id}`,
      `follow:${DEV.id}`,
      'other:AAAAAQ4:-',
    ]);
    const like = byId[`like:${myPost.rest_id}:${DEV.id}`]!;
    expect(like).toMatchObject({ type: 'like', actor: DEV.id, ts: NOW - 5 * MIN, kind: 'system', body: 'liked your post', item: { type: 'like', url: `https://x.com/${ME.handle}/status/${myPost.rest_id}`, post: { id: myPost.rest_id, author: ME.id, text: 'tomatoes are finally red' } } });
    expect(byId['reply:1800000000000000101']).toMatchObject({ type: 'reply', actor: CARA.id, kind: 'text', body: 'love this & want some', item: { type: 'reply', theirs: { replyTo: { id: myPost.rest_id, author: ME.id } }, url: 'https://x.com/cara_c/status/1800000000000000101' } });
    expect(byId['reply:1800000000000000101']!.item.post).toBeUndefined();
    expect(byId['mention:1800000000000000102']).toMatchObject({ type: 'mention', actor: EMI.id, body: `hey @${ME.handle} look https://emi.example/garden` });
    expect(byId['quote:1800000000000000103']).toMatchObject({ type: 'quote', actor: FINN.id, body: 'this, exactly', item: { post: { id: myLong.rest_id }, theirs: { quoteOf: { id: myLong.rest_id } } } });
    expect(byId[`repost:${myPost.rest_id}:${FINN.id}`]).toMatchObject({ kind: 'system', body: 'reposted your post' });
    expect(byId[`follow:${DEV.id}`]).toMatchObject({ kind: 'system', body: 'followed you', item: { type: 'follow', url: 'https://x.com/dev_d' } });
    expect(byId['other:AAAAAQ4:-']).toMatchObject({ actor: X_ACTOR, kind: 'system', body: 'Your post was seen 1,000 times', item: { type: 'other', text: 'Your post was seen 1,000 times', post: { id: myPost.rest_id } } });
    expect([...p.users.keys()].sort()).toEqual([ME.id, CARA.id, DEV.id, EMI.id, FINN.id].sort());
    expect(p.oldest).toBe(NOW - 5 * H);
  });
  test('without the client event, the post says what it is; a like of someone else\'s post says so', () => {
    const theirs = tweet({ id: '1800000000000000400', by: DEV, text: `with @${ME.handle}`, ts: NOW - H });
    const tl = notificationsTimeline([
      tweetEntry(tweet({ id: '1800000000000000401', by: CARA, text: 'yes', ts: NOW - MIN, replyTo: { id: myPost.rest_id, by: ME } }), '', NOW),
      tweetEntry(tweet({ id: '1800000000000000402', by: EMI, text: 'hm', ts: NOW - MIN, quote: myPost }), '', NOW),
      notificationEntry({ id: 'AAAAAQ5', icon: 'heart_icon', ts: NOW - MIN, text: 'Emi E liked a post you were mentioned in', from: [userNew(EMI)], targets: [theirs] }),
    ]);
    const p = parseNotifications(tl, ME.id, new Drops());
    expect(p.entries.map((e) => [e.nativeId, e.body])).toEqual([
      ['reply:1800000000000000401', 'yes'],
      ['quote:1800000000000000402', 'hm'],
      [`like:1800000000000000400:${EMI.id}`, 'liked a post you were mentioned in'],
    ]);
  });
  test('what does not fit is dropped and counted by reason; the whole answer or the timeline alone both read', () => {
    const d = new Drops();
    const tl = notificationsTimeline([
      notificationEntry({ id: 'bad id!', icon: 'heart_icon', ts: NOW, text: 'x', from: [userNew(EMI)], targets: [myPost] }),
      { ...notificationEntry({ id: 'AAAAAQ6', icon: 'heart_icon', ts: NOW, text: 'x', from: [userNew(EMI)], targets: [myPost] }), sortIndex: '1', content: { ...notificationEntry({ id: 'AAAAAQ6', icon: 'heart_icon', ts: NOW, text: 'x', from: [], targets: [] }).content, itemContent: { ...notificationEntry({ id: 'AAAAAQ6', icon: 'heart_icon', ts: NOW, text: 'x', from: [], targets: [] }).content.itemContent, timestamp_ms: 'yesterday' } } },
      tweetEntry({ __typename: 'TweetTombstone' }, 'user_mentioned_you', NOW),
      { entryId: 'who-to-follow', sortIndex: '1', content: { entryType: 'TimelineTimelineItem', itemContent: { __typename: 'TimelineUser', user_results: {} } } },
      notificationEntry({ id: 'AAAAAQ7', icon: 'bell_icon', ts: NOW, text: '', from: [], targets: [] }),
    ]);
    expect(parseNotifications(notificationsResponse(tl).data.viewer_v2.user_results.result.notification_timeline, ME.id, d).entries).toEqual([]);
    expect(Object.fromEntries(d.counts)).toEqual({ 'notification.bad-id': 1, 'notification.no-time-string9': 1, 'post.TweetTombstone': 1, 'feed.item-TimelineUser': 1, 'notification.no-text': 1 });
    const none = new Drops();
    expect(parseNotifications({ nothing: true }, ME.id, none).entries).toEqual([]);
    expect(Object.fromEntries(none.counts)).toEqual({ 'feed.no-instructions': 1 });
  });
});

describe('a profile', () => {
  test('pinned first with pinned, then newest first; reposts and quotes; promoted posts left out; at most 20', () => {
    const pinned = tweet({ id: '1800000000000000500', by: CARA, text: 'read this first', ts: NOW - 100 * H });
    const posts = [
      tweet({ id: '1800000000000000501', by: CARA, text: 'older', ts: NOW - 10 * H }),
      tweet({ id: '1800000000000000503', by: CARA, text: '', ts: NOW - H, repost: tweet({ id: '1800000000000000499', by: DEV, text: 'worth it', ts: NOW - 3 * H }) }),
      withVisibility(tweet({ id: '1800000000000000502', by: CARA, text: 'quoting', ts: NOW - 2 * H, quote: myPost })),
      pinned,
    ];
    const tl = userTweetsTimeline(pinned, posts, NOW);
    tl.instructions[2]!.entries!.push({ entryId: 'promoted-tweet-1', sortIndex: '5', content: { entryType: 'TimelineTimelineItem', __typename: 'TimelineTimelineItem', itemContent: { itemType: 'TimelineTweet', __typename: 'TimelineTweet', tweet_results: { result: tweet({ id: '1800000000000000999', by: EMI, text: 'buy', ts: NOW }) }, promotedMetadata: {} } } } as any);
    const d = new Drops();
    const r = parseUserTweets(userTweetsResponse(tl), d);
    expect(d.total).toBe(0);
    expect(r.posts.map((p) => [p.id, p.pinned ?? false])).toEqual([
      ['1800000000000000500', true],
      ['1800000000000000503', false],
      ['1800000000000000502', false],
      ['1800000000000000501', false],
    ]);
    expect(r.posts[1]).toMatchObject({ text: '', repostOf: { id: '1800000000000000499', author: DEV.id } });
    expect(r.posts[2]).toMatchObject({ text: 'quoting', quoteOf: { id: myPost.rest_id } });
    expect([...r.users.keys()].sort()).toEqual([ME.id, CARA.id, DEV.id].sort());
    const many = userTweetsTimeline(null, Array.from({ length: 30 }, (_, i) => tweet({ id: `18000000000000006${String(i).padStart(2, '0')}`, by: CARA, text: `n${i}`, ts: NOW - i * MIN })), NOW);
    expect(parseUserTweets(many, new Drops()).posts.length).toBe(20);
  });
});

describe("a post's thread", () => {
  const g = gardenThread(NOW);
  const ids = (ps: { id: string }[]) => ps.map((p) => p.id);

  test('what it answers, the post, its replies as chains (its author going on first); ads, Discover more and gone posts left out', () => {
    const d = new Drops();
    const { thread, users } = parseTweetDetail(g.page1, g.focal.rest_id, d);
    expect(thread.focal).toMatchObject({ id: g.focal.rest_id, author: CARA.id, text: 'San Marzano, mostly https://cara.example/san-marzano', root: g.root.rest_id, replyTo: { id: g.answer.rest_id, author: FINN.id }, counts: { likes: 4, replies: 5 }, url: `https://x.com/${CARA.handle}/status/${g.focal.rest_id}` });
    expect(ids(thread.ancestors)).toEqual([g.root.rest_id, g.answer.rest_id]);
    expect(thread.ancestors[0]).toMatchObject({ root: g.root.rest_id, text: 'Planting day: forty tomato seedlings' });
    expect(thread.ancestors[0]!.replyTo).toBeUndefined();
    expect(thread.replies.map(ids)).toEqual([[g.self1.rest_id, g.self2.rest_id], [g.emi1.rest_id, g.emi2.rest_id], [g.dev1.tweet.rest_id]]);
    expect(thread.replies[2]![0]).toMatchObject({ author: DEV.id, text: 'good luck & post pictures', replyTo: { id: g.focal.rest_id, author: CARA.id } });
    // Every post names its thread.
    expect([...thread.ancestors, ...thread.replies.flat()].every((p) => p.root === g.root.rest_id)).toBe(true);
    expect(thread.more).toBe(g.cursors.page2);
    expect([...users.keys()].sort()).toEqual([CARA.id, DEV.id, EMI.id, FINN.id].sort());
    // The gone post is counted; the module's "Show replies" cursor, the ad and Discover more are no drop.
    expect(Object.fromEntries(d.counts)).toEqual({ 'post.TweetTombstone': 1 });
    // A raw answer (data.threaded_conversation_with_injections_v2) reads the same.
    expect(parseTweetDetail(tweetDetailResponse(g.page1), g.focal.rest_id, new Drops()).thread).toEqual(thread);
  });

  test('pages of more replies: new chains, more of a chain shown (TimelineAddToModule), ShowMoreThreads, then the end', () => {
    const two = parseTweetDetail(g.page2, g.focal.rest_id, new Drops(), null, true).thread;
    expect(two.focal).toBeUndefined();
    expect(two.ancestors).toEqual([]);
    expect(two.replies.map(ids)).toEqual([[g.finn1.rest_id], [g.emi3.rest_id, g.emi4.rest_id]]);
    expect(two.more).toBe(g.cursors.page3);
    const three = parseTweetDetail(g.page3, g.focal.rest_id, new Drops(), null, true).thread;
    expect(three).toEqual({ ancestors: [], replies: [[expect.objectContaining({ id: g.dev2.rest_id, author: DEV.id })]], more: null });
  });

  test("the author's own chain first even when X sends it later; a Bottom cursor before ShowMoreThreads; a post with nothing around it", () => {
    const tl = tweetDetailTimeline([detailTweetEntry(g.focal), conversationModule([g.emi1]), detailCursorEntry('ShowMoreThreads', 'later'), conversationModule([g.self1, g.self2]), detailCursorEntry('Bottom', 'first')]);
    const t = parseTweetDetail(tl, g.focal.rest_id, new Drops()).thread;
    expect(t.replies.map(ids)).toEqual([[g.self1.rest_id, g.self2.rest_id], [g.emi1.rest_id]]);
    expect(t.more).toBe('first');
    const prompt = parseTweetDetail(tweetDetailTimeline([detailTweetEntry(g.focal), detailCursorEntry('ShowMoreThreadsPrompt', 'spam')]), g.focal.rest_id, new Drops()).thread;
    expect(prompt).toEqual({ focal: expect.objectContaining({ id: g.focal.rest_id }), ancestors: [], replies: [], more: 'spam' });
    expect(parseTweetDetail(tweetDetailTimeline([detailTweetEntry(g.root)]), g.root.rest_id, new Drops()).thread).toEqual({ focal: expect.objectContaining({ id: g.root.rest_id, root: g.root.rest_id }), ancestors: [], replies: [], more: null });
  });

  test('without the post asked for, or nothing like a timeline: a plain error, unless it is a page of more replies', () => {
    expect(() => parseTweetDetail(g.page1, '1856000000000009999', new Drops())).toThrow('X did not give this post');
    const d = new Drops();
    expect(() => parseTweetDetail({ nothing: true }, g.focal.rest_id, d)).toThrow('X did not give this post');
    expect(Object.fromEntries(d.counts)).toEqual({ 'thread.no-instructions': 1 });
    expect(parseTweetDetail({ instructions: [] }, g.focal.rest_id, new Drops(), null, true).thread).toEqual({ ancestors: [], replies: [], more: null });
    // The focal post itself gone.
    const gone = tweetDetailTimeline([{ ...detailTweetEntry({ __typename: 'TweetTombstone', tombstone: {} }), entryId: `tweet-${g.focal.rest_id}` }]);
    expect(() => parseTweetDetail(gone, g.focal.rest_id, new Drops())).toThrow('X did not give this post');
  });

  test("a profile's posts and a notification's name their thread too", () => {
    const p = parsePost(g.answer, { users: new Map(), drops: new Drops() })!;
    expect(p.root).toBe(g.root.rest_id);
    expect(parsePost(myPost, { users: new Map(), drops: new Drops() })!.root).toBe(myPost.rest_id);
  });
});

describe('answering on X', () => {
  const ctx = () => ({ users: new Map(), drops: new Drops() });
  test('what you did to a post, wherever a post is read: liked and reposted from legacy.favorited and legacy.retweeted', () => {
    const liked = tweet({ id: '1800000000000000201', by: CARA, text: 'yes', ts: NOW - H, viewer: { liked: true } });
    const both = withVisibility(tweet({ id: '1800000000000000202', by: DEV, layout: 'old', text: 'both', ts: NOW - H, viewer: { liked: true, reposted: true }, quote: liked }));
    const c = ctx();
    const p = parsePost(both, c)!;
    expect(p.viewer).toEqual({ liked: true, reposted: true });
    expect(p.quoteOf!.viewer).toEqual({ liked: true, reposted: false });
    // Without the fields (an older answer), nothing is said.
    const bare = tweet({ id: '1800000000000000203', by: CARA, text: 'old', ts: NOW - H });
    delete bare.legacy.favorited;
    delete bare.legacy.retweeted;
    expect(parsePost(bare, ctx())!.viewer).toBeUndefined();
    // In a profile, a thread and the notifications alike.
    expect(parseUserTweets(userTweetsResponse(userTweetsTimeline(null, [liked], NOW)), new Drops()).posts[0]!.viewer).toEqual({ liked: true, reposted: false });
    const g = gardenThread(NOW);
    g.focal.legacy.retweeted = true;
    expect(parseTweetDetail(tweetDetailResponse(g.page1), g.focal.rest_id, new Drops()).thread.focal!.viewer).toEqual({ liked: false, reposted: true });
  });

  test('a made post: read back alone when it could be; else sendTweet\'s normalized post; else the least known', () => {
    const made = tweet({ id: '1800000000000000301', by: ME, text: 'and six Black Krim', ts: NOW - 1000, replyTo: { id: '1800000000000000300', by: CARA }, root: '1800000000000000299' });
    const self = { id: ME.id, handle: ME.handle };
    const back = parsePublished({ id: made.rest_id, created: normalizedTweet(made), tweet: tweetResultResponse(made).data.tweetResult }, 'and six Black Krim', self, new Drops())!;
    expect(back.post).toMatchObject({ id: made.rest_id, url: `https://x.com/${ME.handle}/status/${made.rest_id}`, author: ME.id, text: 'and six Black Krim', replyTo: { id: '1800000000000000300', author: CARA.id }, root: '1800000000000000299', viewer: { liked: false, reposted: false } });
    expect([...back.users.keys()]).toEqual([ME.id]);
    // The read back failed: the normalized post (flat, its author an id), its link made with your handle.
    const drops = new Drops();
    const flat = parsePublished({ id: made.rest_id, created: normalizedTweet(made), tweet: null }, 'and six Black Krim', self, drops)!;
    expect(flat.post).toMatchObject({ id: made.rest_id, url: `https://x.com/${ME.handle}/status/${made.rest_id}`, author: ME.id, text: 'and six Black Krim', replyTo: { id: '1800000000000000300' }, root: '1800000000000000299' });
    expect(flat.post.ts).toBe(Math.floor((NOW - 1000) / 1000) * 1000);
    // Neither: the id, your text, now.
    const bare = parsePublished({ id: made.rest_id, created: {}, tweet: { result: { __typename: 'TweetUnavailable' } } }, 'hello', self, drops)!;
    expect(bare.post).toMatchObject({ id: made.rest_id, url: `https://x.com/${ME.handle}/status/${made.rest_id}`, author: ME.id, text: 'hello' });
    expect(drops.summary()).toMatch(/published\.bare 1/);
    // No id at all: nothing to answer with (main says X did not say which post it made).
    expect(parsePublished({ id: null, created: {} }, 'x', self, new Drops())).toBeNull();
  });

  test('who liked: people in X\'s order with followers, follows and checks; more by the Bottom cursor; an empty page ends it', () => {
    const tl = reactorsTimeline([userNew(CARA), userOld(DEV), userNew({ ...EMI, followsYou: true })], 'DAAHlikes-2');
    const { page: p, users } = parseReactors(favoritersResponse(tl), new Drops());
    expect(p).toEqual({
      who: [
        { id: CARA.id, followers: 120, following: true, followsYou: true },
        { id: DEV.id, followers: 3400, following: false, followsYou: true, verified: true },
        { id: EMI.id, followers: 12, following: false, followsYou: true },
      ],
      more: 'DAAHlikes-2',
    });
    expect([...users.keys()]).toEqual([CARA.id, DEV.id, EMI.id]);
    // The page's own call gives the timeline itself; reposts read the same.
    expect(parseReactors(tl, new Drops()).page.who.length).toBe(3);
    expect(parseReactors(retweetersResponse(reactorsTimeline([userOld(FINN)], 'c')), new Drops()).page).toEqual({ who: [{ id: FINN.id, followers: 800, following: true, followsYou: false, verified: true }], more: 'c' });
    // The last page (a Bottom cursor, nobody), someone else's post (nothing at all): no more.
    expect(parseReactors(reactorsTimeline([], 'DAAHlikes-3'), new Drops()).page).toEqual({ who: [], more: null });
    expect(parseReactors({ instructions: [] }, new Drops()).page).toEqual({ who: [], more: null });
    const drops = new Drops();
    expect(parseReactors(reactorsTimeline([{ __typename: 'UserUnavailable', rest_id: '9' }], 'x'), drops).page.who).toEqual([]);
    expect(drops.summary()).toMatch(/user\.UserUnavailable 1/);
  });
});

describe('your likes', () => {
  const l = likesWorld(NOW);
  test("a page newest like first, with its videos' lengths and no like time (X gives none); ads and gone posts left out", () => {
    const drops = new Drops();
    const { page: p, users } = parseLikes(likesResponse(l.pages[0]), drops);
    expect(p.items.map((i) => i.post.id)).toEqual([l.song.rest_id, l.talk.rest_id, l.pic.rest_id]);
    expect(p.items.some((i) => 'likedAt' in i)).toBe(false);
    expect(p.items[0]!.post.media).toEqual([expect.objectContaining({ kind: 'video', durationMs: 214_000 })]);
    expect(p.items[2]!.post.media![0]!.durationMs).toBeUndefined();
    expect([p.more, p.top]).toEqual([l.cursors.page2, l.cursors.top]);
    expect([...users.keys()].sort()).toEqual([CARA.id, DEV.id, EMI.id].sort());
    expect(Object.fromEntries(drops.counts)).toEqual({ 'likes.promoted': 1, 'likes.tombstone': 1 });
  });
  test('the order is kept as X gives it, an old post liked after a newer one included', () => {
    const { page: p } = parseLikes(likesResponse(l.pages[1]), new Drops());
    expect(p.items.map((i) => i.post.id)).toEqual([l.old.rest_id, l.odd.rest_id]);
  });
  test('the end: a page of nothing but cursors', () => {
    expect(parseLikes(likesResponse(l.pages[2]), new Drops()).page).toEqual({ items: [], more: null, top: l.cursors.top });
  });
});

describe('home timelines', () => {
  const h = homeWorld(NOW);
  test("Following: posts in X's order, a repost with its original, a conversation as its last post with those above; the rest left out and counted", () => {
    const drops = new Drops();
    const { page: p, users, named } = parseHome(homeResponse(h.following[0]), drops);
    expect(p.items.map((i) => i.post.id)).toEqual([h.plain.rest_id, h.repost.rest_id, h.okra3.rest_id]);
    expect(p.items[0]).toEqual({ post: expect.objectContaining({ id: h.plain.rest_id, author: CARA.id, text: 'first beans of the year', counts: expect.objectContaining({ likes: 2 }) }) });
    expect(p.items[1]!.post).toMatchObject({ author: DEV.id, text: '', repostOf: { id: h.reposted.rest_id, author: EMI.id, text: 'seed swap on saturday' } });
    expect(p.items[2]!.post).toMatchObject({ id: h.okra3.rest_id, author: FINN.id, replyTo: { id: h.okra2.rest_id, author: CARA.id }, root: h.okra1.rest_id });
    expect(p.items[2]!.above!.map((x) => x.id)).toEqual([h.okra1.rest_id, h.okra2.rest_id]);
    expect(p).toMatchObject({ more: h.cursors.following2, top: h.cursors.followingTop });
    // Authors (and the original's) are known; the ad's advertiser and who-to-follow's people are not.
    expect([...users.keys()].sort()).toEqual([CARA.id, DEV.id, EMI.id, FINN.id].sort());
    expect(named).toEqual([]);
    expect(Object.fromEntries(drops.counts)).toEqual({ 'home.promoted': 1, 'home.module-who-to-follow': 1, 'home.item-TimelineMessagePrompt': 1 });
    // The page's own call gives the timeline itself.
    expect(parseHome(h.following[0], new Drops()).page).toEqual(p);
  });
  test('the end: a page of nothing but cursors has no more; one whose entries were all left out does', () => {
    expect(parseHome(h.following[2], new Drops()).page).toEqual({ items: [], more: null, top: h.cursors.followingTop });
    const onlyAds = homeTimeline([h.following[0]!.instructions[0]!.entries.find((e: any) => /^promoted-/.test(e.entryId)), h.following[0]!.instructions[0]!.entries.at(-1)]);
    expect(parseHome(onlyAds, new Drops()).page).toEqual({ items: [], more: h.cursors.following2, top: null });
    const drops = new Drops();
    expect(parseHome({ data: {} }, drops).page).toEqual({ items: [], more: null, top: null });
    expect(drops.summary()).toBe('home.no-instructions 1');
  });
  test("For you: X's social-context lines as reasons, with whom they name; a gone post left out", () => {
    const drops = new Drops();
    const { page: p, users, named } = parseHome(homeResponse(h.foryou[0]), drops);
    expect(p.items.map((i) => [i.post.id, i.reason ?? null])).toEqual([
      [h.balcony.rest_id, { text: `${ANN.name} liked`, kind: 'like', who: ANN.id }],
      [h.mulch.rest_id, { text: 'Gardening', kind: 'topic' }],
      [h.rain.rest_id, { text: `Followed by ${ANN.name} and 2 others`, kind: 'follow', who: ANN.id }],
    ]);
    expect(p.items[0]!.post.media).toEqual([expect.objectContaining({ kind: 'image', width: 1600, height: 1200, alt: 'plants on a balcony' })]);
    // Ann is named by her id alone: she needs an identity, which this page cannot give.
    expect(named).toEqual([ANN.id]);
    expect(users.has(ANN.id)).toBe(false);
    expect(Object.fromEntries(drops.counts)).toEqual({ 'home.tombstone': 1, 'home.promoted': 1 });
  });
  test("a reason's person: by id, by handle when the page knows it, or nobody; X's other lines in its words", () => {
    const post = (id: string) => tweet({ id, by: CARA, text: 'hi', ts: NOW });
    const ctx = (landing: string, contextType = 'Like', text = 'Someone liked') => ({ type: 'TimelineGeneralContext', contextType, text, landingUrl: { url: landing, urlType: 'DeepLink' } });
    const { page: p } = parseHome(
      homeTimeline([
        homeTweetEntry(post('1856000000000002001'), '9', ctx('twitter://user?screen_name=cara_c')),
        homeTweetEntry(post('1856000000000002002'), '8', ctx('https://x.com/cara_c')),
        homeTweetEntry(post('1856000000000002003'), '7', ctx('https://x.com/someone_unseen')),
        homeTweetEntry(post('1856000000000002004'), '6', ctx('https://x.com/i/lists/1234')),
        homeTweetEntry(post('1856000000000002005'), '5', ctx('twitter://community?id=55', 'Community', 'From Gardeners')),
        homeTweetEntry(post('1856000000000002006'), '4', ctx('https://evil.example/cara_c')),
        homeTweetEntry(post('1856000000000002007'), '3', { type: 'TimelineGeneralContext', contextType: 'Conversation', text: 'Cara C replied' }),
        homeTweetEntry(post('1856000000000002008'), '2', { type: 'TimelineGeneralContext', contextType: 'TrendingTopic', text: 'Trending now' }),
        homeTweetEntry(post('1856000000000002009'), '1', { type: 'TimelineGeneralContext', contextType: 'Like', text: '   ' }),
      ]),
      new Drops(),
    );
    expect(p.items.map((i) => i.reason ?? null)).toEqual([
      { text: 'Someone liked', kind: 'like', who: CARA.id },
      { text: 'Someone liked', kind: 'like', who: CARA.id },
      { text: 'Someone liked', kind: 'like' },
      { text: 'Someone liked', kind: 'like' },
      { text: 'From Gardeners', kind: 'community' },
      { text: 'Someone liked', kind: 'like' },
      { text: 'Cara C replied', kind: 'reply' },
      { text: 'Trending now', kind: 'other' },
      null,
    ]);
    expect(likedContext(ANN).landingUrl.url).toBe(`twitter://user?id=${ANN.id}`);
    expect(followedByContext(ANN, 2).contextType).toBe('Follow');
    expect(topicContext('Rust').topic.name).toBe('Rust');
  });
  test('a conversation: a post seen already is not repeated, at most HOME_ABOVE above, nothing above a lone one', () => {
    const chain = Array.from({ length: HOME_ABOVE + 3 }, (_, i) => tweet({ id: `18560000000000030${String(i).padStart(2, '0')}`, by: i % 2 ? CARA : FINN, text: `step ${i}`, ts: NOW - (20 - i) * H }));
    const { page: p } = parseHome(homeTimeline([homeTweetEntry(chain[0], '9'), homeConversation(chain, '8'), homeConversation([chain[0]], '7')]), new Drops());
    expect(p.items.map((i) => i.post.id)).toEqual([chain[0].rest_id, chain.at(-1).rest_id]);
    expect(p.items[1]!.above!.length).toBe(HOME_ABOVE);
    expect(p.items[1]!.above![0]!.id).toBe(chain[2].rest_id);
    expect(p.items[0]!.above).toBeUndefined();
  });
  test('the tracker: a bare identity for someone known only by id, once, never for yourself or someone announced', () => {
    const t = new FeedTracker();
    expect(t.stubs([ANN.id, ME.id, 'not-an-id'], ME.id)).toEqual([{ t: 'identity', identity: { nativeId: ANN.id } }]);
    expect(t.stubs([ANN.id], ME.id)).toEqual([]);
    const { users } = parseHome(homeResponse(h.following[0]), new Drops());
    const evs = t.identities(users.values(), ME.id);
    expect(evs.length).toBe(4);
    expect(t.stubs([CARA.id], ME.id)).toEqual([]);
    // Seen in full later, the stub's person is announced in full.
    const ann = new Map([[ANN.id, { id: ANN.id, handle: ANN.handle, name: ANN.name }]]) as any;
    expect(t.identities(ann.values(), ME.id)).toEqual([{ t: 'identity', identity: expect.objectContaining({ nativeId: ANN.id, handle: ANN.handle, displayName: ANN.name }) }]);
  });
});

describe('writing on X: who can reply, pictures and video', () => {
  test("who can reply, as the composer's option names it; everyone is no option", () => {
    expect(REPLY_CONTROL).toEqual({ everyone: null, following: 'my_network', mentioned: 'by_invitation', verified: 'verified' });
    expect(Object.hasOwn(REPLY_CONTROL, 'toString')).toBe(false);
  });
  test('what X takes on one post: up to 4 pictures, or one GIF, or one video', () => {
    const f = (mime: string, size = 1000) => ({ name: 'f', mime, size });
    expect(postMediaProblem([])).toBeNull();
    expect(postMediaProblem([f('image/png'), f('image/jpeg'), f('image/webp'), f('IMAGE/PNG')])).toBeNull();
    expect(postMediaProblem([f('image/gif')])).toBeNull();
    expect(postMediaProblem([f('video/mp4')])).toBeNull();
    expect(postMediaProblem([f('video/quicktime')])).toBeNull();
    expect(postMediaProblem(Array.from({ length: 5 }, () => f('image/png')))).toBe('X takes at most 4 pictures on a post');
    expect(postMediaProblem([f('image/png'), f('image/gif')])).toBe('X takes up to 4 pictures, or one GIF, or one video on a post');
    expect(postMediaProblem([f('video/mp4'), f('video/mp4')])).toBe('X takes up to 4 pictures, or one GIF, or one video on a post');
    expect(postMediaProblem([f('application/pdf')])).toBe('X takes pictures (PNG, JPEG, WebP), a GIF or a video (MP4, MOV) on a post, not application/pdf');
    expect(postMediaProblem([f('image/heic')])).toMatch(/not image\/heic$/);
    expect(postMediaProblem([f('image/gif', 16 * 1024 * 1024)])).toBe('X takes a GIF of at most 15 MB');
    expect(postMediaProblem([f('video/mp4', 41 * 1024 * 1024)])).toBe('too big to post from here: at most 40 MB of pictures or video on one post');
    expect(postMediaProblem([f('image/png', 11 * 1024 * 1024), f('image/png', 11 * 1024 * 1024), f('image/png', 11 * 1024 * 1024), f('image/png', 11 * 1024 * 1024)])).toMatch(/^too big/);
  });
});

describe('what the feed tells the hub', () => {
  test('the conversation, people and profiles first, then messages oldest first; a first read is backfill', () => {
    const t = new FeedTracker();
    expect(t.fresh).toBe(true);
    const evs = t.page(parseNotifications(page(), ME.id, new Drops()), { selfId: ME.id, now: NOW, backfill: true });
    const kinds = evs.map((e) => e.t);
    expect(feedConvId(null)).toBe('feed');
    expect(evs[0]).toEqual({ t: 'conversation', conversation: { nativeId: `feed:${ME.id}`, shape: 'channel', variant: 'feed', name: 'Notifications' } });
    expect(kinds.indexOf('message')).toBeGreaterThan(kinds.lastIndexOf('personAbout'));
    expect(kinds.lastIndexOf('identity')).toBeLessThan(kinds.indexOf('personAbout'));
    expect(evs.filter((e) => e.t === 'identity').map((e: any) => e.identity.nativeId).sort()).toEqual([ME.id, CARA.id, DEV.id, EMI.id, FINN.id, X_ACTOR].sort());
    expect(evs.find((e: any) => e.t === 'identity' && e.identity.nativeId === ME.id)).toMatchObject({ identity: { isSelf: true } });
    expect(evs.filter((e) => e.t === 'personAbout').map((e: any) => e.who).sort()).toEqual([CARA.id, DEV.id, EMI.id, FINN.id].sort());
    const msgs = evs.filter((e) => e.t === 'message') as any[];
    expect(msgs.length).toBe(9);
    expect(msgs.every((m) => m.live === false)).toBe(true);
    expect(msgs.map((m) => m.message.ts)).toEqual([...msgs.map((m) => m.message.ts)].sort((a, b) => a - b));
    const reply = msgs.find((m) => m.message.nativeId === 'reply:1800000000000000101').message;
    expect(reply).toMatchObject({ conversation: `feed:${ME.id}`, author: CARA.id, kind: 'text', body: 'love this & want some', mentionsSelf: true, extra: { feed: { type: 'reply' } } });
    expect(msgs.find((m) => m.message.nativeId.startsWith('like:')).message).toMatchObject({ kind: 'system', body: 'liked your post' });
    expect(t.top).toBe('DAABDAABCgABTop1');
    expect(t.newestMs).toBe(NOW - 5 * MIN);
    expect(t.items).toBe(9);
    expect(t.abouts).toBe(4);
  });
  test('later: newer and fresh is live; profiles at most once a day; a like seen again is not live again; kept state', () => {
    const t = new FeedTracker();
    t.page(parseNotifications(page(), ME.id, new Drops()), { selfId: ME.id, now: NOW, backfill: true });
    const next = notificationsTimeline([
      cursorEntry('Top', 'DAABDAABCgABTop2', NOW + MIN),
      notificationEntry({ id: 'AAAAAQ1', icon: 'heart_icon', ts: NOW + MIN, text: 'Finn F and 3 others liked your post', from: [userOld(FINN), userNew(CARA), userOld(DEV), userNew(EMI)], targets: [myPost] }),
      notificationEntry({ id: 'AAAAAQ8', icon: 'person_icon', ts: NOW - 20 * MIN - LIVE_MS, text: 'Emi E followed you', from: [userNew(EMI)] }),
    ]);
    const evs = t.page(parseNotifications(next, ME.id, new Drops()), { selfId: ME.id, now: NOW + 2 * MIN, backfill: false });
    expect(evs.some((e) => e.t === 'conversation')).toBe(false);
    expect(evs.filter((e) => e.t === 'personAbout')).toEqual([]);
    const live = Object.fromEntries((evs.filter((e) => e.t === 'message') as any[]).map((m) => [m.message.nativeId, m.live]));
    expect(live).toEqual({ [`follow:${EMI.id}`]: false, [`like:${myPost.rest_id}:${FINN.id}`]: true, [`like:${myPost.rest_id}:${CARA.id}`]: false, [`like:${myPost.rest_id}:${DEV.id}`]: false, [`like:${myPost.rest_id}:${EMI.id}`]: false });
    // A day later, the same people are announced again.
    const later = t.page(parseNotifications(next, ME.id, new Drops()), { selfId: ME.id, now: NOW + 25 * H, backfill: false });
    expect(later.filter((e) => e.t === 'personAbout').length).toBe(4);
    const kept = t.kept();
    expect(kept.top).toBe('DAABDAABCgABTop2');
    expect(kept.newestMs).toBe(NOW + MIN);
    expect(kept.ids).toContain(`like:${myPost.rest_id}:${FINN.id}`);
    expect(JSON.stringify(kept)).not.toMatch(/tomatoes|Cara|cara_c/);
    // After a restart, what was announced stays announced.
    const again = new FeedTracker(JSON.parse(JSON.stringify(kept)));
    expect(again.fresh).toBe(false);
    const re = again.page(parseNotifications(next, ME.id, new Drops()), { selfId: ME.id, now: NOW + 2 * MIN, backfill: false });
    expect((re.filter((e) => e.t === 'message') as any[]).every((m) => m.live === false)).toBe(true);
  });
  test('an older page does not move the Top cursor', () => {
    const t = new FeedTracker({ top: 'T1', newestMs: NOW });
    t.page({ entries: [], users: new Map(), top: 'T0', bottom: null, oldest: null }, { selfId: ME.id, now: NOW, backfill: true, older: true });
    expect(t.top).toBe('T1');
  });
});

describe('a notification time in whatever form X sends it', () => {
  test('milliseconds as a number or digits, seconds, microseconds, a date string, else the sort index', async () => {
    const { notificationTime } = await import('../src/feed.ts');
    const ms = Date.UTC(2026, 10, 12, 20, 0, 0);
    expect(notificationTime(ms)).toBe(ms);
    expect(notificationTime(String(ms))).toBe(ms);
    expect(notificationTime(ms / 1000)).toBe(ms);
    expect(notificationTime(String(ms * 1000))).toBe(ms);
    expect(notificationTime(new Date(ms).toISOString())).toBe(ms);
    expect(notificationTime(undefined, String(ms))).toBe(ms);
    expect(notificationTime('soon', '7')).toBe(null);
  });
});

describe('follow lists and mutuals (FollowersYouKnow, Following)', () => {
  test('parseFollows: unwraps GraphQL user timeline, deduplicates, drops non-users, stops on 0| cursor or empty page', () => {
    const d = new Drops();
    const res = followsResponse(reactorsTimeline([userNew(CARA), userOld(FINN), userNew(CARA), { __typename: 'UserUnavailable', reason: 'Suspended' }], 'DAAHfollowing-2'));
    const p1 = parseFollows(res, d);
    expect(p1.users.map((u) => [u.id, u.followedByMe, u.followsYou])).toEqual([
      [CARA.id, true, true],
      [FINN.id, true, false],
    ]);
    expect(p1.more).toBe('DAAHfollowing-2');
    expect(d.counts.get('user.UserUnavailable')).toBe(1);
    // A `0|...` Bottom cursor or empty page ends pagination cleanly.
    const last = parseFollows(followsResponse(reactorsTimeline([userNew(ANN)], '0|0')), new Drops());
    expect(last.users.map((u) => u.id)).toEqual([ANN.id]);
    expect(last.more).toBeNull();
    const empty = parseFollows(followsResponse(reactorsTimeline([], 'DAAHfollowing-3')), new Drops());
    expect(empty).toEqual({ users: [], more: null });
  });

  test('FeedTracker.updateFollows: partial sync emits identities & profiles without wiping relationships; complete sync emits relationships and persists ids only', () => {
    const t = new FeedTracker();
    const users = [parseUser(userNew(CARA), new Drops())!, parseUser(userNew(ANN), new Drops())!, parseUser(userOld(FINN), new Drops())!, parseUser(userNew(ME), new Drops())!];
    // Partial pass (stopped early): emits identities + personAbout, merges mutuals, NEVER emits a truncated relationships list.
    const partial = t.updateFollows(users.slice(0, 1), { selfId: ME.id, now: NOW, complete: false });
    expect(partial.following).toBe(1);
    expect(partial.mutuals).toBe(1);
    expect(partial.events.some((e) => e.t === 'relationships')).toBe(false);
    expect(t.followingAt).toBeNull();
    expect(t.mutuals).toEqual([CARA.id]);
    // Complete pass: excludes self, emits identities before personAbout before relationships, records following + mutuals.
    const full = t.updateFollows(users, { selfId: ME.id, now: NOW + 1000, complete: true });
    expect(full.following).toBe(3);
    expect(full.mutuals).toBe(2);
    const kinds = full.events.map((e) => e.t);
    expect(kinds.lastIndexOf('identity')).toBeLessThan(kinds.indexOf('personAbout'));
    expect(kinds.at(-1)).toBe('relationships');
    expect(full.events.find((e) => e.t === 'relationships')).toEqual({
      t: 'relationships',
      list: [
        { identity: CARA.id, relationship: 'following' },
        { identity: ANN.id, relationship: 'following' },
        { identity: FINN.id, relationship: 'following' },
      ],
    });
    expect(t.mutuals).toEqual([CARA.id, ANN.id]);
    expect(t.following).toEqual([CARA.id, ANN.id, FINN.id]);
    expect(t.followingAt).toBe(NOW + 1000);
    // Live unfollow removes from both following and mutuals; live follow adds to following.
    t.noteFollow(CARA.id, false);
    expect(t.following).toEqual([ANN.id, FINN.id]);
    expect(t.mutuals).toEqual([ANN.id]);
    t.noteFollow(DEV.id, true);
    expect(t.following).toEqual([ANN.id, FINN.id, DEV.id]);
    // Kept state stores only ids and timestamp (no names/handles/bios) and round-trips across restarts.
    const kept = t.kept();
    expect(JSON.stringify(kept)).not.toMatch(/Cara|cara_c|Ann|Finn/);
    const restored = new FeedTracker(JSON.parse(JSON.stringify(kept)));
    expect(restored.following).toEqual([ANN.id, FINN.id, DEV.id]);
    expect(restored.mutuals).toEqual([ANN.id]);
    expect(restored.followingAt).toBe(NOW + 1000);
    expect(restored.relationshipsEvent()).toEqual([
      {
        t: 'relationships',
        list: [
          { identity: ANN.id, relationship: 'following' },
          { identity: FINN.id, relationship: 'following' },
          { identity: DEV.id, relationship: 'following' },
        ],
      },
    ]);
  });

  test('parseArchiveJs and importArchive seed following and mutuals from an X Data Archive with zero network calls', () => {
    const followingJs = `window.YTD.following.part0 = [
      { "following": { "accountId": "${CARA.id}", "userLink": "https://twitter.com/intent/user?user_id=${CARA.id}" } },
      { "following": { "accountId": "${ANN.id}" } },
      { "following": { "accountId": "${ME.id}" } },
      { "following": { "accountId": "bad-id" } },
      { "following": { "accountId": "${CARA.id}" } }
    ];`;
    const followerJs = `window.YTD.follower.part0 = [
      { "follower": { "accountId": "${ANN.id}" } },
      { "follower": { "accountId": "${DEV.id}" } }
    ]`;
    expect(parseArchiveJs(followingJs)).toEqual([CARA.id, ANN.id, ME.id]);
    expect(parseArchiveJs(followerJs)).toEqual([ANN.id, DEV.id]);

    const t = new FeedTracker();
    const res = t.importArchive(parseArchiveJs(followingJs), parseArchiveJs(followerJs), { selfId: ME.id, now: NOW });
    expect(res.following).toBe(2);
    expect(res.mutuals).toBe(1);
    expect(t.following).toEqual([CARA.id, ANN.id]);
    expect(t.mutuals).toEqual([ANN.id]);
    expect(t.followingAt).toBe(NOW);
    expect(res.events.filter((e) => e.t === 'identity')).toEqual([
      { t: 'identity', identity: { nativeId: CARA.id } },
      { t: 'identity', identity: { nativeId: ANN.id } },
    ]);
    expect(res.events.at(-1)).toEqual({
      t: 'relationships',
      list: [
        { identity: CARA.id, relationship: 'following' },
        { identity: ANN.id, relationship: 'following' },
      ],
    });
  });

  test('passiveAbouts emits personAbout for Home authors with metadata at most once per day', () => {
    const t = new FeedTracker();
    const users = [parseUser(userNew(CARA), new Drops())!, parseUser(userNew(ME), new Drops())!];
    const first = t.passiveAbouts(users, { selfId: ME.id, now: NOW });
    expect(first).toHaveLength(1);
    expect(first[0]).toMatchObject({ t: 'personAbout', who: CARA.id, ts: NOW });
    // Second call within 24 h emits nothing.
    expect(t.passiveAbouts(users, { selfId: ME.id, now: NOW + 60_000 })).toEqual([]);
    // After 24 h emits again.
    expect(t.passiveAbouts(users, { selfId: ME.id, now: NOW + 25 * H })).toHaveLength(1);
  });
});
