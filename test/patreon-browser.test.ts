/**
 * extractors/patreon end to end: a real manager runs the extractor, which runs a real Chromium on Xvfb (and x11vnc)
 * with its extension, against the fake www.patreon.com (fake-patreon.ts). Skipped when Xvfb, chromium or x11vnc cannot
 * be found. Every process it starts is gone at the end.
 *
 * The account starts signed out (the status asks for a sign-in), then signs in as someone would in the live view.
 */
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AccountsClient, register } from '@dither-accounts/client';
import { chat } from '@dither-accounts/interfaces';
import { createManager, kindOf, type Manager } from '@dither-accounts/manager';
import { ANN, ANN_CAMPAIGN, BEN_CAMPAIGN, CAL, DM_CID, LOUNGE_CID, ME } from '../extractors/patreon/test/fixtures.ts';
import { type FakePatreon, startFakePatreon } from './fake-patreon.ts';
import { browserBins } from './needs.ts';

const ROOT = join(import.meta.dir, '..');
const bins = browserBins('patreon-browser');
const it = test.skipIf(!bins);
/** What would mark something read, seen or joined, on Patreon or on Stream: never called. */
const MARKS = /\/(read|unread|delivered)$|mark|\/(join|leave)$|channel_action|seen|feedback|launcher/i;

let fake: FakePatreon;
let m: Manager | null = null;
let dir: string;
let app: AccountsClient;
let acc = '';
const made: string[] = [];
const events: Record<string, any[]> = {};
/** The periodic read soon after signing in, then every few seconds (on a real account: a minute or two, then minutes). */
const SOON = { feedFirstMs: 1000, feedEveryMs: 3000 };

const until = async <T>(f: () => T | Promise<T>, ms: number, what: string): Promise<NonNullable<T>> => {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const v = await f();
    if (v) return v as NonNullable<T>;
    await Bun.sleep(100);
  }
  throw new Error(`timed out waiting for ${what}`);
};
const evs = (a: string) => events[a] ?? [];
const statusOf = (a: string) => evs(a).filter((e) => e.t === 'status').at(-1);
const call = (op: string, input: any) => app.call(chat, acc, op as any, input) as Promise<any>;
const msg = (id: string) => evs(acc).find((e) => e.t === 'message' && e.message.nativeId === id);

function processesOf(ids: string[]): number[] {
  const needles = ids.map((id) => `DITHER_ACCOUNT_ID=${id}`);
  const found: number[] = [];
  for (const d of readdirSync('/proc')) {
    if (!/^\d+$/.test(d) || Number(d) === process.pid) continue;
    try {
      const env = readFileSync(`/proc/${d}/environ`, 'utf8').split('\0');
      if (needles.some((n) => env.includes(n))) found.push(Number(d));
    } catch {}
  }
  return found;
}

beforeAll(async () => {
  if (!bins) return;
  fake = startFakePatreon({ signedIn: false, bell: 2 });
  dir = mkdtempSync(join(tmpdir(), 'dacc-patreon-'));
  m = await createManager({ openPage: true, dataDir: dir, port: 0 });
  m.kinds.set('patreon', kindOf((await import(join(ROOT, 'extractors/patreon/manifest.ts'))).default, join(ROOT, 'extractors/patreon')));
  const reg = await register(m.url, {
    name: 'patreon-app',
    requests: [
      { interface: 'accounts', level: 'manage', kinds: ['patreon'] },
      { interface: 'chat', level: 'manage', accounts: '*' },
    ],
  });
  for (const r of reg.requests) expect((await fetch(`${m.url}/api/requests/${r.id}/approve`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })).status).toBe(200);
  app = new AccountsClient({ url: m.url, app: reg.app, token: reg.token, onEvents: (a, list) => (events[a] ??= []).push(...list) });
  await until(() => app.connected, 5000, 'the app connected');
}, 60_000);

afterAll(async () => {
  if (!bins) return;
  app?.close();
  await m?.stop();
  const left = processesOf(made);
  for (const pid of left) {
    try {
      process.kill(pid, 'SIGKILL');
    } catch {}
  }
  fake?.stop();
  rmSync(dir, { recursive: true, force: true });
  expect(left).toEqual([]);
}, 30_000);

it(
  'signed out: it asks to sign in in the live view, and offers no read mark',
  async () => {
    acc = ((await app.admin({ do: 'create', kind: 'patreon', label: 'Patreon (test)', config: { testOrigin: fake.url, ...SOON } } as any)) as { id: string }).id;
    made.push(acc);
    await until(() => statusOf(acc)?.status === 'attention', 60_000, 'the sign-in attention');
    expect(statusOf(acc).attention).toMatchObject({ kind: 'login', message: 'Sign in to Patreon in the live view', liveView: true });
    const hello = evs(acc).find((e) => e.t === 'hello');
    expect(hello).toMatchObject({ network: 'patreon' });
    expect(hello.capabilities).not.toContain('markRead');
    await expect(call('home', { feed: 'following' })).rejects.toThrow('not signed in');
  },
  120_000,
);

it(
  'signing in: online, the creators as spaces, the notifications, the chats and their threads; the socket invisible',
  async () => {
    fake.signIn();
    await until(() => statusOf(acc)?.status === 'online', 60_000, 'online');
    expect(statusOf(acc).self).toMatchObject({ nativeId: `user:${ME.id}`, isSelf: true });
    await until(() => msg('lg-0002') && msg('notif:n-1001'), 60_000, 'the first read');
    const spaces = evs(acc).filter((e) => e.t === 'space').map((e) => e.space.nativeId);
    expect(spaces).toEqual([`campaign:${ANN_CAMPAIGN.id}`, `campaign:${BEN_CAMPAIGN.id}`]);
    const convs = evs(acc).filter((e) => e.t === 'conversation').map((e) => e.conversation);
    expect(convs.find((c) => c.nativeId === 'feed')).toEqual({ nativeId: 'feed', shape: 'channel', variant: 'feed', name: 'Notifications' });
    expect(convs.find((c) => c.nativeId === DM_CID)).toMatchObject({ shape: 'direct', participants: [`user:${ANN.id}`, `user:${ME.id}`] });
    expect(convs.find((c) => c.nativeId === LOUNGE_CID)).toMatchObject({ shape: 'channel', name: 'Studio chat', spaces: [{ nativeId: `campaign:${ANN_CAMPAIGN.id}` }] });
    expect(convs.find((c) => c.nativeId === `${LOUNGE_CID}|lg-0001`)).toMatchObject({ shape: 'thread', parentConversation: LOUNGE_CID });
    expect(msg('dm-0001')).toMatchObject({ message: { conversation: DM_CID, author: `user:${ANN.id}`, reactions: [{ key: '❤️', authors: [`user:${ME.id}`] }] } });
    expect(msg('notif:n-1001')).toMatchObject({ message: { conversation: 'feed', author: `user:${ANN.id}`, kind: 'text', extra: { feed: { type: 'reply' } } }, live: false });
    // Each author's identity came before their first message.
    const order = evs(acc).map((e) => (e.t === 'identity' ? `id:${e.identity.nativeId}` : e.t === 'message' ? `m:${e.message.nativeId}` : ''));
    expect(order.indexOf(`id:user:${ANN.id}`)).toBeLessThan(order.indexOf('m:dm-0001'));
    expect(order.indexOf(`id:user:${CAL.id}`)).toBeLessThan(order.indexOf('m:lg-0001'));
    // The chat socket: connected as you, invisibly.
    await until(() => fake.sockets.length > 0, 30_000, 'the chat socket');
    expect(fake.sockets[0]!.connect).toMatchObject({ user_id: ME.id, user_details: { id: ME.id, invisible: true } });
    // Reading the bell's list left it as it was: it is read again.
    expect(fake.bell).toBe(2);
    expect(statusOf(acc).details.notificationsMarkSeen).toBe(false);
  },
  120_000,
);

it(
  'a message on the socket comes in live; a read mark from elsewhere changes nothing',
  async () => {
    await until(() => statusOf(acc)?.details?.chatSocket === 'open', 30_000, 'the socket open');
    fake.push({ type: 'notification.mark_read', cid: DM_CID, user: { id: ME.id } });
    fake.push({ type: 'message.new', cid: DM_CID, channel_type: 'dm_creator_to_fan', channel_id: DM_CID.split(':')[1], message: { id: 'dm-0050', text: 'New pots this week', type: 'regular', user: { id: `campaign-${ANN_CAMPAIGN.id}`, name: ANN_CAMPAIGN.name }, created_at: new Date().toISOString() } });
    const got = await until(() => msg('dm-0050'), 15_000, 'the live message');
    expect(got).toMatchObject({ live: true, message: { conversation: DM_CID, author: `user:${ANN.id}`, body: 'New pots this week' } });
  },
  60_000,
);

it(
  'Following: the posts a page at a time, a locked one with its lock and no body; For you is refused',
  async () => {
    const one = await call('home', { feed: 'following' });
    expect(one.items.map((i: any) => i.post.id)).toEqual(['90000001', '90000002', '90000003']);
    expect(one.items[1].post.locked).toMatchObject({ reason: 'Join Gold to unlock', minAmount: 500 });
    expect(one.more).toBe('03:page-two');
    const two = await call('home', { feed: 'following', cursor: one.more });
    expect([two.items.length, two.more]).toEqual([1, null]);
    await expect(call('home', { feed: 'foryou' })).rejects.toThrow('only Following');
  },
  60_000,
);

it(
  'a post: whole, with its comments, the replies Patreon loaded, and the rest fetched',
  async () => {
    const t = await call('post', { post: '90000001' });
    expect(t.focal).toMatchObject({ id: '90000001', article: expect.stringContaining('**glazed**') });
    expect(t.replies.map((chain: any[]) => chain.map((p) => p.id))).toEqual([['c-91000001', 'c-91000002', 'c-91000003'], ['c-91000004']]);
  },
  60_000,
);

it(
  'writes on posts: a like and back, a vote and back, a reply to a comment, and deleting it, each with the CSRF header',
  async () => {
    const from = fake.api.length;
    expect(await call('postAct', { post: '90000001', act: 'like' })).toEqual({ liked: true });
    await call('postAct', { post: '90000001', act: 'unlike' });
    await call('postAct', { post: 'c-91000001', act: 'like' });
    await call('postAct', { post: 'c-91000001', act: 'unlike' });
    await expect(call('postAct', { post: '90000001', act: 'repost' })).rejects.toThrow('likes only');
    const made = await call('publish', { text: 'So good', replyTo: 'c-91000001' });
    const id: string = made.id;
    expect(id).toMatch(/^c-\d+$/);
    expect(made).toMatchObject({ text: 'So good', author: `user:${ME.id}`, replyTo: { id: 'c-91000001' }, root: '90000001' });
    await expect(call('publish', { text: 'A post of my own' })).rejects.toThrow('comment on a post or reply');
    expect(await call('unpublish', { post: id })).toEqual({ deleted: true });
    const writes = fake.api.slice(from).filter((c) => c.method !== 'GET');
    expect(writes.map((c) => [c.method, c.path])).toEqual([
      ['POST', '/posts/90000001/likes'],
      ['DELETE', '/posts/90000001/likes'],
      ['POST', '/comments/91000001/votes'],
      ['POST', '/comments/91000001/votes'],
      ['POST', '/comments'],
      ['DELETE', `/comments/${id.slice(2)}`],
    ]);
    expect(writes.every((c) => c.csrf)).toBe(true);
  },
  60_000,
);

it(
  'chats: older messages, a thread, sending into it, an edit, a reaction (one each), deleting; markRead does nothing',
  async () => {
    const from = fake.stream.length;
    const h = await call('history', { conversation: DM_CID, limit: 50 });
    expect(h).toMatchObject({ count: 2, done: true, next: 'dm-0001' });
    const th = await call('history', { conversation: `${LOUNGE_CID}|lg-0001`, limit: 50 });
    expect(th).toMatchObject({ count: 2, done: true });
    expect(msg('lg-0101')).toMatchObject({ message: { conversation: `${LOUNGE_CID}|lg-0001`, author: `user:${ANN.id}` } });
    const sent = await call('send', { conversation: `${LOUNGE_CID}|lg-0001`, body: 'Gloves packed' });
    expect(sent.nativeId).toMatch(/^made-\d+$/);
    await call('edit', { conversation: LOUNGE_CID, message: sent.nativeId, body: 'Gloves packed!' });
    // Yours on lg-0002 is replaced: Patreon keeps one reaction each.
    await call('react', { conversation: LOUNGE_CID, message: 'lg-0002', key: '🔥' });
    await call('react', { conversation: LOUNGE_CID, message: 'lg-0002', key: '💯' });
    const mine = evs(acc).filter((e) => e.t === 'reaction' && e.message === 'lg-0002' && e.author === `user:${ME.id}`);
    expect(mine.map((e) => [e.key, !!e.remove])).toEqual([
      ['🔥', false],
      ['🔥', true],
      ['💯', false],
    ]);
    await call('redact', { conversation: LOUNGE_CID, message: sent.nativeId });
    expect(await call('markRead', { conversation: DM_CID, upTo: 'dm-0002' })).toEqual({});
    await expect(call('send', { conversation: 'feed', body: 'hi' })).rejects.toThrow('read-only');
    const calls = fake.stream.slice(from);
    expect(calls.map((c) => [c.method, c.path])).toEqual([
      ['POST', `/channels/dm_creator_to_fan/${DM_CID.split(':')[1]}/query`],
      ['GET', '/messages/lg-0001/replies'],
      ['POST', `/channels/community_chat_lounge/${LOUNGE_CID.split(':')[1]}/message`],
      ['POST', `/messages/${sent.nativeId}`],
      ['POST', '/messages/lg-0002/reaction'],
      ['POST', '/messages/lg-0002/reaction'],
      ['DELETE', `/messages/${sent.nativeId}`],
    ]);
    expect(calls[2]!.body).toEqual({ message: { text: 'Gloves packed', parent_id: 'lg-0001' } });
    expect(calls.every((c) => c.token)).toBe(true);
  },
  60_000,
);

it(
  'a profile: a creator with their page and tiers in the bio',
  async () => {
    const about = await call('profile', { who: `user:${ANN.id}` });
    expect(about).toMatchObject({ displayName: ANN.name, handle: ANN.vanity, bio: expect.stringContaining('Tiers: Silver ($3 a month), Gold ($5 a month).') });
  },
  60_000,
);

it(
  'a check for people (error 115): the status asks you to clear it in the live view; once cleared, reads go on',
  async () => {
    fake.set({ challenge115: true });
    try {
      await expect(call('home', { feed: 'following' })).rejects.toThrow('check for people');
      await until(() => statusOf(acc)?.attention?.kind === 'captcha', 10_000, 'the check in the status');
      expect(statusOf(acc).attention.liveView).toBe(true);
    } finally {
      fake.set({ challenge115: false });
    }
    await call('home', { feed: 'following' });
    await until(() => statusOf(acc)?.status === 'online', 10_000, 'online again');
  },
  60_000,
);

it(
  'never: no read, delivered or seen mark, no join or leave, no feedback; the state file keeps no words or names',
  async () => {
    expect(fake.stream.filter((c) => MARKS.test(c.path))).toEqual([]);
    expect(fake.api.filter((c) => MARKS.test(c.path) || (c.path === '/notifications' && c.method !== 'GET'))).toEqual([]);
    expect(fake.sockets.every((s) => s.connect?.user_details?.invisible === true)).toBe(true);
    const f = join(dir, 'accounts', acc, 'patreon-state.json');
    await until(() => existsSync(f), 10_000, 'the state file');
    const s = readFileSync(f, 'utf8');
    for (const word of [ANN.name, 'Glazing', 'Kiln day']) expect(s).not.toContain(word);
    expect(s).toContain('newestNotice');
  },
  30_000,
);
