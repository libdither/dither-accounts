import { expect, test } from 'bun:test';
import * as M from '../src/map.ts';
import { CAPABILITIES, compute, type Facts } from '../src/status.ts';
import { ANN, ANN_CAMPAIGN, BEN, BEN_CAMPAIGN, CAL, DM_CID, LOUNGE_CID, ME, world } from './fixtures.ts';

const NOW = Date.parse('2030-05-01T12:00:00Z');
const ORIGIN = 'http://127.0.0.1:9';
const w = world(NOW, ORIGIN);
const fresh = (self: string | null = ME.id) => {
  const ctx = M.newCtx(new M.Drops(), ORIGIN);
  ctx.selfId = self;
  return ctx;
};

test('memberships: one space per creator, paid or free, with its creator known', () => {
  const ctx = fresh(null);
  const got = M.parseMemberships(w.memberships, ctx);
  expect(got.map((c) => [c.id, c.free, c.creator])).toEqual([
    [ANN_CAMPAIGN.id, false, ANN.id],
    [BEN_CAMPAIGN.id, true, BEN.id],
  ]);
  expect(M.spaceFact(got[0]!)).toEqual({ nativeId: `campaign:${ANN_CAMPAIGN.id}`, kind: 'community', name: ANN_CAMPAIGN.name, topic: `Welcome to ${ANN_CAMPAIGN.name}.`, iconUrl: `${ORIGIN}/__fake/media/c${ANN_CAMPAIGN.id}.png` });
});

test('a lapsed membership is no space', () => {
  const ctx = fresh();
  const raw = structuredClone(w.memberships) as any;
  raw.included[0].attributes.patron_status = 'former_patron';
  expect(M.parseMemberships(raw, ctx).map((c) => c.id)).toEqual([BEN_CAMPAIGN.id]);
});

test('self: the signed-in user, and the context learns who that is', () => {
  const ctx = fresh(null);
  const me = M.parseSelf(w.self, ctx)!;
  expect(me.id).toBe(ME.id);
  expect(ctx.selfId).toBe(ME.id);
  expect(M.identityFact(me, ctx.selfId)).toEqual({ nativeId: `user:${ME.id}`, handle: ME.vanity, displayName: ME.name, avatarUrl: `${ORIGIN}/__fake/media/u${ME.id}.png`, isSelf: true });
  expect(M.parseSelf({ errors: [] }, ctx)).toBeNull();
});

test('home: the Following page, open, locked and poll posts, and its next cursor', () => {
  const ctx = fresh();
  const page = M.parseStream(w.stream.first, ctx);
  expect(page.more).toBe('03:page-two');
  expect(page.items.map((i) => i.post.id)).toEqual(['90000001', '90000002', '90000003']);
  const [open, locked, poll] = page.items.map((i) => i.post);

  expect(open).toMatchObject({
    id: '90000001',
    url: 'https://www.patreon.com/posts/glazing-day-90000001',
    ts: NOW - 3 * 3600_000,
    author: `user:${ANN.id}`,
    title: 'Glazing day',
    text: 'Today we glazed the big bowls.\n\nMore soon.',
    place: { id: `campaign:${ANN_CAMPAIGN.id}`, name: ANN_CAMPAIGN.name, url: `https://www.patreon.com/${ANN_CAMPAIGN.vanity}` },
    counts: { likes: 12, replies: 4 },
    viewer: { liked: false },
    media: [{ kind: 'image', url: `${ORIGIN}/__fake/media/glaze.png`, width: 1200, height: 800 }],
    files: [{ name: 'glaze-notes.pdf', url: `${ORIGIN}/__fake/media/glaze-notes.png`, mime: 'application/pdf', bytes: 52000 }],
  });
  expect(open!.locked).toBeUndefined();
  expect(open!.article).toBeUndefined();

  // Locked: the teaser only, the tier that opens it, never the body.
  expect(locked!.text).toBe('How I fire at cone 6, step by step.');
  expect(locked!.locked).toEqual({ reason: 'Join Gold to unlock', minAmount: 500, currency: 'USD', url: 'https://www.patreon.com/posts/kiln-secrets-90000002' });
  expect(locked!.media).toBeUndefined();

  expect(poll!.poll).toEqual({
    question: 'Next sketch?',
    options: [
      { id: '97100001', text: 'A dragon' },
      { id: '97100002', text: 'A ship' },
    ],
    expires: NOW + 86_400_000,
    counts: { '97100001': 6, '97100002': 3 },
    voters: 9,
    mine: ['97100001'],
  });
  expect(poll!.viewer).toEqual({ liked: true });
  expect(poll!.author).toBe(`user:${BEN.id}`);
});

test('home, page two: the cursor runs out, and an audio post carries its file', () => {
  const ctx = fresh();
  const page = M.parseStream(w.stream['03:page-two'], ctx);
  expect(page.more).toBeNull();
  expect(page.items[0]!.post.files).toEqual([{ name: 'wheel.mp3', url: `${ORIGIN}/__fake/media/wheel-audio.png`, durationMs: 600_000 }]);
});

test('the next cursor also comes from links.next when meta has none', () => {
  const doc = M.docOf({ data: [], links: { next: 'https://www.patreon.com/api/stream?page%5Bcursor%5D=abc%3D' } })!;
  expect(doc.nextCursor()).toBe('abc=');
});

test('a lock with no tier names says the least a month, or who it is for', () => {
  const ctx = fresh();
  const p = structuredClone(w.posts['90000002']) as any;
  p.included = p.included.filter((x: any) => x.type !== 'reward');
  expect(M.parsePostPage(p, ctx)!.locked!.reason).toBe('For members at $5 a month or more');
  delete p.data.attributes.min_cents_pledged_to_view;
  p.included = p.included.filter((x: any) => x.type !== 'access-rule');
  expect(M.parsePostPage(p, ctx)!.locked).toEqual({ reason: `For members of ${ANN_CAMPAIGN.name}`, url: 'https://www.patreon.com/posts/kiln-secrets-90000002' });
});

test('a post page gives the whole post as an article', () => {
  const ctx = fresh();
  const post = M.parsePostPage(w.posts['90000001'], ctx)!;
  expect(post.article).toContain('**glazed**');
  expect(post.article).toContain('More soon.');
  // A locked post has no article: there is no body to give.
  expect(M.parsePostPage(w.posts['90000002'], ctx)!.article).toBeUndefined();
});

test('pictures from anywhere but Patreon and Stream are dropped', () => {
  expect(M.mediaUrl('https://c10.patreonusercontent.com/4/a.png', null)).toBe('https://c10.patreonusercontent.com/4/a.png');
  expect(M.mediaUrl('https://us-east.stream-io-cdn.com/a.png', null)).toBe('https://us-east.stream-io-cdn.com/a.png');
  expect(M.mediaUrl('https://example.com/a.png', null)).toBeNull();
  expect(M.mediaUrl('http://c10.patreonusercontent.com/a.png', null)).toBeNull();
  expect(M.mediaUrl('javascript:alert(1)', null)).toBeNull();
});

test('comments: each with the replies Patreon loaded, the rest to fetch, and a deleted one kept as gone', () => {
  const ctx = fresh();
  M.parseStream(w.stream.first, ctx);
  const got = M.parseConversations(w.conversations['90000001'], '90000001', ctx);
  expect(got.more).toBeNull();
  expect(got.moreReplies).toEqual([{ item: '91000001', cursor: null }]);
  expect(got.chains.map((c) => c.map((p) => p.id))).toEqual([['c-91000001', 'c-91000002'], ['c-91000004']]);
  const [head, reply] = got.chains[0]!;
  expect(head).toEqual({
    id: 'c-91000001',
    url: 'https://www.patreon.com/posts/glazing-day-90000001',
    ts: NOW - 90 * 60_000,
    author: `user:${CAL.id}`,
    text: 'Lovely glaze!',
    replyTo: { id: '90000001' },
    root: '90000001',
    counts: { likes: 3, replies: 2 },
    viewer: { liked: false },
  });
  expect(reply!.replyTo).toEqual({ id: 'c-91000001' });
  expect(got.chains[1]![0]).toMatchObject({ id: 'c-91000004', text: '', unavailable: 'This comment was deleted.' });
  expect(ctx.comments.get('91000002')).toBe('90000001');
});

test('more replies: every reply under the comment, yours marked as voted', () => {
  const ctx = fresh();
  const got = M.parseReplies(w.replies['91000001'], '90000001', ctx);
  expect(got.map((p) => [p.id, p.author, p.replyTo?.id, p.viewer?.liked])).toEqual([
    ['c-91000002', `user:${ANN.id}`, 'c-91000001', false],
    ['c-91000003', `user:${ME.id}`, 'c-91000001', true],
  ]);
});

test('a comment you made comes back as a reply where you put it', () => {
  const ctx = fresh();
  const made = { data: { id: '91000009', type: 'comment', attributes: { body: 'Nice', created: new Date(NOW).toISOString() }, relationships: { commenter: { data: { id: ME.id, type: 'user' } } } } };
  expect(M.parseCreated(made, '90000001', '91000001', ctx)).toMatchObject({ id: 'c-91000009', text: 'Nice', author: `user:${ME.id}`, replyTo: { id: 'c-91000001' }, root: '90000001' });
});

test('post and comment keys', () => {
  expect(M.parseKey('90000001')).toEqual({ on: 'post', id: '90000001' });
  expect(M.parseKey('c-91000001')).toEqual({ on: 'comment', id: '91000001' });
  for (const bad of ['c-', 'c-abc', 'x-1', '../1', 7, null, '1/2']) expect(M.parseKey(bad)).toBeNull();
});

test('notifications: Patreon’s own words, who it is about, reply or like, and where it leads', () => {
  const ctx = fresh();
  const got = M.parseNotifications(w.notifications, ctx);
  expect(got.more).toBeNull();
  expect(got.entries).toEqual([
    { nativeId: 'notif:n-1001', actor: `user:${ANN.id}`, ts: NOW - 50 * 60_000, body: `${ANN.name} replied to your comment`, type: 'reply', url: 'https://www.patreon.com/posts/glazing-day-90000001' },
    { nativeId: 'notif:n-1002', actor: `user:${ANN.id}`, ts: NOW - 40 * 60_000, body: `${ANN.name} liked your comment`, type: 'like' },
    { nativeId: 'notif:n-1003', actor: 'patreon', ts: NOW - 8 * 3600_000, body: `${BEN_CAMPAIGN.name}: posted What next?`, type: 'other', url: 'https://www.patreon.com/posts/what-next-90000003' },
  ]);
  expect(ctx.drops.summary()).toBe('notification mystery without words 1');
  expect(ctx.users.get(ANN.id)?.name).toBe(ANN.name);
  const m = M.feedMessage(got.entries[0]!);
  expect(m).toEqual({ nativeId: 'notif:n-1001', conversation: 'feed', author: `user:${ANN.id}`, ts: NOW - 50 * 60_000, kind: 'text', body: `${ANN.name} replied to your comment`, mentionsSelf: true, extra: { feed: { type: 'reply', text: `${ANN.name} replied to your comment`, url: 'https://www.patreon.com/posts/glazing-day-90000001' } } });
  expect(M.feedMessage(got.entries[1]!).kind).toBe('system');
  expect(M.feedConversation()).toEqual({ nativeId: 'feed', shape: 'channel', variant: 'feed', name: 'Notifications' });
});

test('a notification that includes the comments: yours as post, their reply as theirs', () => {
  const ctx = fresh();
  const at = new Date(NOW).toISOString();
  const c = (id: string, by: string, body: string, parent?: string) => ({ id, type: 'comment', attributes: { body, created: at }, relationships: { commenter: { data: { id: by, type: 'user' } }, ...(parent ? { parent: { data: { id: parent, type: 'comment' } } } : {}) } });
  const raw = {
    data: [
      { id: 'n-2001', type: 'notif', attributes: { intent_type: 'creator_comment_reply', body: 'replied', target_url: 'https://www.patreon.com/posts/glazing-day-90000001', created_at: at }, relationships: { comment: { data: { id: '91000012', type: 'comment' } }, parent_comment: { data: { id: '91000011', type: 'comment' } } } },
      { id: 'n-2002', type: 'notif', attributes: { intent_type: 'creator_like', body: 'liked', target_url: 'https://www.patreon.com/posts/90000001', created_at: at }, relationships: { comment: { data: { id: '91000011', type: 'comment' } } } },
    ],
    included: [c('91000011', ME.id, 'Mine'), c('91000012', ANN.id, 'Theirs', '91000011'), { id: ME.id, type: 'user', attributes: { full_name: ME.name } }],
  };
  const [reply, like] = M.parseNotifications(raw, ctx).entries;
  expect([reply!.post?.id, reply!.post?.root, reply!.theirs?.id, reply!.theirs?.replyTo]).toEqual(['c-91000011', '90000001', 'c-91000012', { id: 'c-91000011' }]);
  expect([like!.post?.id, like!.theirs]).toEqual(['c-91000011', undefined]);
  const m = M.feedMessage(reply!);
  expect(m.mentionsSelf).toBe(true);
  expect((m.extra as any).feed).toMatchObject({ type: 'reply', post: { id: 'c-91000011' }, theirs: { id: 'c-91000012', text: 'Theirs' } });
});

test('notifications in an answer that is not JSON:API fail the read, and odd items are dropped, not the page', () => {
  expect(() => M.parseNotifications({ results: [] }, fresh())).toThrow();
  const ctx = fresh();
  const got = M.parseNotifications({ data: [{ id: 'n-1', type: 'notif', attributes: { body: 'Hi' } }, { id: 'n-2', type: 'notification', attributes: { text: 'Hello', timestamp: NOW / 1000 } }] }, ctx);
  expect(got.entries.map((e) => [e.nativeId, e.body, e.ts])).toEqual([['notif:n-2', 'Hello', NOW]]);
  expect(ctx.drops.summary()).toBe('notification without id or time 1');
});

test('the bell: your notif-feed badge, or nothing', () => {
  expect(M.bellCount(w.badges(3), ME.id)).toBe(3);
  expect(M.bellCount(w.badges(0), ME.id)).toBe(0);
  expect(M.bellCount(w.badges(3), '1')).toBeNull();
  expect(M.bellCount({ data: [] }, ME.id)).toBeNull();
});

test('profiles: a person, and a creator with their page and tiers', () => {
  const ctx = fresh();
  const ann = M.parseUser(w.users[ANN.id], ctx)!;
  const page = M.parseCampaign(w.campaigns[ANN_CAMPAIGN.id], ctx)!;
  expect(page.tiers.map((t) => [t.title, t.cents])).toEqual([
    ['Silver', 300],
    ['Gold', 500],
  ]);
  expect(M.personAbout(ann, page)).toEqual({
    displayName: ANN.name,
    handle: ANN.vanity,
    avatar: `${ORIGIN}/__fake/media/u${ANN.id}.png`,
    bio: `About ${ANN.name}.\n\nWelcome to ${ANN_CAMPAIGN.name}.\n\nTiers: Silver ($3 a month), Gold ($5 a month).`,
    links: [
      { label: 'Patreon', value: ANN.vanity, url: `https://www.patreon.com/${ANN.vanity}` },
      { label: 'Creator page', value: ANN_CAMPAIGN.name, url: `https://www.patreon.com/${ANN_CAMPAIGN.vanity}` },
    ],
    facts: [
      { label: 'Creates', value: ANN_CAMPAIGN.name },
      { label: 'Tier', value: 'Silver: $3 a month' },
      { label: 'Tier', value: 'Gold: $5 a month' },
    ],
  });
});

test('a direct chat with a creator: the creator (not their campaign) and you, its messages and reactions', () => {
  const ctx = fresh();
  M.parseMemberships(w.memberships, ctx);
  const got = M.streamChannel(w.channels[0], ctx)!;
  expect(got.conv).toEqual({ nativeId: DM_CID, shape: 'direct', participants: [`user:${ANN.id}`, `user:${ME.id}`], lastMessageAt: NOW - 20 * 60_000 });
  expect(got.messages.map((m) => [m.nativeId, m.author, m.body])).toEqual([
    ['dm-0001', `user:${ANN.id}`, 'Thanks for joining the studio!'],
    ['dm-0002', `user:${ME.id}`, 'Happy to be here'],
  ]);
  expect(got.messages[0]!.reactions).toEqual([{ key: '❤️', authors: [`user:${ME.id}`], at: { [`user:${ME.id}`]: NOW - 25 * 60_000 } }]);
  expect(got.threads).toEqual([]);
});

test('before the memberships are read, a creator writing as their campaign is the campaign', () => {
  const ctx = fresh();
  const got = M.streamChannel(w.channels[0], ctx)!;
  expect(got.conv.participants).toEqual([`campaign:${ANN_CAMPAIGN.id}`, `user:${ME.id}`]);
  expect(M.streamIdentity(`campaign:${ANN_CAMPAIGN.id}`, ctx)).toEqual({ nativeId: `campaign:${ANN_CAMPAIGN.id}` });
});

test("a creator's community chat: a channel in the creator's space, and its threads", () => {
  const ctx = fresh();
  const got = M.streamChannel(w.channels[1], ctx)!;
  expect(got.conv).toEqual({ nativeId: LOUNGE_CID, shape: 'channel', variant: 'text', name: 'Studio chat', spaces: [{ nativeId: `campaign:${ANN_CAMPAIGN.id}` }], lastMessageAt: NOW - 10 * 60_000 });
  expect(got.messages[0]!.threadRoot).toBe(`${LOUNGE_CID}|lg-0001`);
  expect(got.threads).toEqual([{ nativeId: `${LOUNGE_CID}|lg-0001`, shape: 'thread', variant: 'text', name: 'Kiln day!', parentConversation: LOUNGE_CID, spaces: [{ nativeId: `campaign:${ANN_CAMPAIGN.id}` }] }]);
  // Replies in a thread live in the thread's conversation.
  const reply = M.streamMessage(w.threadReplies['lg-0001']![0], LOUNGE_CID, ctx)!;
  expect(reply.conversation).toBe(`${LOUNGE_CID}|lg-0001`);
  expect(reply.threadRoot).toBeUndefined();
});

test('chat ids: a cid, or a cid and a message for a thread; anything else is refused', () => {
  expect(M.parseConv(DM_CID)).toEqual({ type: 'dm_creator_to_fan', id: DM_CID.split(':')[1]!, cid: DM_CID, parent: null });
  expect(M.parseConv(`${LOUNGE_CID}|lg-0001`)!.parent).toBe('lg-0001');
  for (const bad of ['messaging:abc', 'dm_creator_to_fan:', `${LOUNGE_CID}|a|b`, `${LOUNGE_CID}|../x`, 'feed', 3]) expect(M.parseConv(bad)).toBeNull();
});

test('a deleted chat message is no message, and a channel of another type is dropped', () => {
  const ctx = fresh();
  expect(M.streamMessage({ id: 'x1', type: 'deleted', user: { id: CAL.id }, created_at: new Date(NOW).toISOString() }, LOUNGE_CID, ctx)).toBeNull();
  expect(M.streamChannel({ channel: { type: 'livestream', id: 'abc' } }, ctx)).toBeNull();
  expect(ctx.drops.summary()).toBe('chat of type livestream 1');
});

test('reactions by person: one each, as Patreon keeps them', () => {
  const ctx = fresh();
  const by = M.reactionsByPerson({ latest_reactions: [{ type: '👍', user: { id: CAL.id } }, { type: '🔥', user: { id: ME.id } }] }, ctx);
  expect([...by]).toEqual([
    [`user:${CAL.id}`, '👍'],
    [`user:${ME.id}`, '🔥'],
  ]);
});

test('shapes for the log: names and types, never a value', () => {
  const shape = JSON.stringify(M.shapeOf(w.notifications));
  for (const value of [ANN.name, 'n-1001', 'replied', 'glazing']) expect(shape).not.toContain(value);
  expect(shape).toContain('"type":"type notif"');
  expect(shape).toContain('"intent_type":"string"');
  expect(M.shapeOf({ [ME.id]: 1, abcdef123456ghij: 2, ok: true })).toEqual({ '<id>': ['number', '×2'], ok: 'boolean' });
});

// --------------------------------------------------------------------- status
const facts = (over: Partial<Facts> = {}): Facts => ({
  now: NOW,
  sandbox: { started: true, error: null, browserAlive: true, display: 99, liveView: true, startedAt: NOW - 10_000 },
  extensionAttached: true,
  tab: 'https://www.patreon.com/home',
  page: { state: 'ready', path: '/home', since: NOW },
  self: { id: ME.id },
  hookVersion: 1,
  blocked: null,
  chat: { state: 'open', chats: 2, lastError: null },
  feed: { items: 3, lastFetch: NOW, lastError: null, nextAt: null, dropped: null, marksSeen: false },
  lastCommand: null,
  ...over,
});

test('status: online when signed in; a check for people or a sign-in asks you, in the live view', () => {
  expect(compute(facts()).status).toBe('online');
  const challenge = compute(facts({ page: { state: 'challenge', path: '/home', since: NOW } }));
  expect(challenge.status).toBe('attention');
  expect(challenge.attention).toMatchObject({ kind: 'captcha', liveView: true });
  const blocked = compute(facts({ blocked: { kind: 'check', at: NOW } }));
  expect(blocked.attention).toMatchObject({ kind: 'captcha', liveView: true });
  expect(compute(facts({ page: { state: 'login', path: '/login', since: NOW } })).attention).toMatchObject({ kind: 'login', liveView: true });
  const slow = compute(facts({ blocked: { kind: 'slow', at: NOW, until: NOW + 60_000 } }));
  expect(slow.attention).toMatchObject({ kind: 'rate_limited' });
});

test('status: when reading the bell clears it, the list is not read and the status says so', () => {
  const c = compute(facts({ feed: { items: 0, lastFetch: null, lastError: null, nextAt: null, dropped: null, marksSeen: true } }));
  expect(c.layers.find((l) => l.name === 'notifications')!.note).toContain('cleared the bell');
  expect(c.details.notificationsMarkSeen).toBe(true);
});

test('the capabilities never offer marking read', () => {
  expect(CAPABILITIES).not.toContain('markRead' as never);
});
