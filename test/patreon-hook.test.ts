/**
 * extractors/patreon's hook.js, run in Bun against the fake www.patreon.com (fake-patreon.ts): the page's own calls,
 * as the page makes them (JSON:API parameters and headers, the CSRF header on writes, the chat token on Stream), the
 * chat socket connected invisibly, the checks on what it is asked, and the never-do list: no read or delivered mark,
 * no joining or leaving, nothing that marks the bell seen. No browser: the hook gets a stand-in window whose fetch
 * goes to the fake with the session cookie, as the page's own would.
 */
import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { markerName, stampMarkers } from '../packages/browser/src/markers.ts';
import { ANN, CSRF, DM_CID, DM_ID, LOUNGE_ID, ME, streamToken } from '../extractors/patreon/test/fixtures.ts';
import { type FakePatreon, startFakePatreon } from './fake-patreon.ts';

const KEY = 'patreon-hook-test-key';
const UP = markerName(KEY, 'up');
const DOWN = markerName(KEY, 'down');
const HOOK = stampMarkers(readFileSync(join(import.meta.dir, '../extractors/patreon/src/extension/hook.js'), 'utf8'), KEY);
/** What would mark something read, seen or joined, on Patreon or on Stream: never called. */
const MARKS = /\/(read|unread|delivered)$|mark|\/(join|leave)$|channel_action|seen|feedback|launcher/i;

let fake: FakePatreon;
beforeAll(() => {
  fake = startFakePatreon({ signedIn: true, bell: 2 });
});
afterAll(() => fake.stop());

interface Page {
  posted: any[];
  cmd: (c: Record<string, unknown>) => Promise<any>;
  next: (pred: (m: any) => boolean) => Promise<any>;
  doc: any;
  /** Runs the hook's interval timers once (its sign-in check, the socket's health check). */
  tick: () => void;
  close: () => Promise<void>;
}
const pages: Page[] = [];
afterEach(async () => {
  for (const p of pages.splice(0)) await p.close();
});

/** A patreon.com page with the hook in it, told the fake's origin as the extractor tells it. */
function page(o: { path?: string; title?: string; cookie?: string } = {}): Page {
  const posted: any[] = [];
  const waiters: { pred: (m: any) => boolean; done: (m: any) => void }[] = [];
  const events = new EventTarget();
  events.addEventListener(UP, (e: any) => {
    if (e.detail === null || e.detail === undefined) {
      events.dispatchEvent(new CustomEvent(DOWN, { detail: null }));
      return;
    }
    posted.push(e.detail);
    for (const w of waiters.splice(0)) {
      if (w.pred(e.detail)) w.done(e.detail);
      else waiters.push(w);
    }
  });
  const sockets: WebSocket[] = [];
  class PageWS extends WebSocket {
    constructor(u: string) {
      super(u);
      sockets.push(this);
    }
  }
  const win: any = {
    addEventListener: (type: string, fn: (e: any) => void) => events.addEventListener(type, fn),
    dispatchEvent: (e: Event) => events.dispatchEvent(e),
    // The page's fetch: same-origin paths on the fake, with the session cookie the browser would send.
    fetch: (input: string, init: RequestInit = {}) => {
      const u = new URL(input, fake.url);
      const same = u.origin === fake.url;
      return fetch(u, { ...init, headers: { ...(init.headers as Record<string, string>), ...(same && init.credentials !== 'omit' ? { cookie: 'session_id=fake-session-1' } : {}) } });
    },
    WebSocket: PageWS,
  };
  const doc: any = {
    readyState: 'complete',
    title: o.title ?? 'Patreon',
    cookie: o.cookie ?? '',
    addEventListener() {},
    querySelector: (sel: string) => (sel === 'meta[name="csrf-token"]' ? { getAttribute: () => CSRF } : null),
  };
  const loc = { origin: 'https://www.patreon.com', pathname: o.path ?? '/home', href: `https://www.patreon.com${o.path ?? '/home'}` };
  const intervals: (() => void)[] = [];
  new Function('window', 'document', 'location', 'setInterval', 'clearInterval', HOOK)(win, doc, loc, (f: () => void) => intervals.push(f), () => {});
  const next = (pred: (m: any) => boolean) => {
    const had = posted.find(pred);
    return had ? Promise.resolve(had) : new Promise<any>((done) => waiters.push({ pred, done }));
  };
  // As the extractor does once the extension is attached: where the fake site is.
  events.dispatchEvent(new CustomEvent(DOWN, { detail: { t: 'settings', settings: { testOrigin: fake.url } } }));
  let n = 0;
  const cmd = async (command: Record<string, unknown>) => {
    const id = `c${n++}`;
    const reply = next((m) => m.t === 'reply' && m.id === id);
    events.dispatchEvent(new CustomEvent(DOWN, { detail: { t: 'cmd', id, cmd: command } }));
    return reply;
  };
  const p: Page = {
    posted,
    cmd,
    next,
    doc,
    tick: () => intervals.forEach((f) => f()),
    close: async () => {
      await cmd({ kind: 'chatClose' });
      await Promise.all(sockets.filter((s) => s.readyState !== WebSocket.CLOSED).map((s) => new Promise((r) => s.addEventListener('close', r, { once: true }))));
    },
  };
  pages.push(p);
  return p;
}
const ok = (r: any) => {
  if (!r.ok) throw new Error(`command failed: ${r.error}`);
  return r.result;
};
const since = (n: number) => fake.api.slice(n);

describe("patreon's hook", () => {
  test('finds who is signed in with the page’s own call, and says the page is ready', async () => {
    const before = fake.api.length;
    const p = page();
    const pg = await p.next((m) => m.t === 'page' && m.state === 'ready');
    expect(pg.self).toEqual({ data: { id: ME.id, type: 'user', attributes: expect.objectContaining({ full_name: ME.name }) } });
    const [me] = since(before);
    expect(me).toMatchObject({ method: 'GET', path: '/current_user', query: { 'fields[user]': 'full_name,image_url,url,vanity', 'json-api-version': '1.0', 'json-api-use-default-includes': 'false' } });
    expect(me!.headers.accept).toBe('application/vnd.api+json');
    expect(me!.csrf).toBe(false);
  });

  test('reads as the page reads: the Following timeline a page at a time, a post, its comments and replies', async () => {
    const p = page();
    await p.next((m) => m.t === 'page' && m.state === 'ready');
    const before = fake.api.length;
    const one = ok(await p.cmd({ kind: 'home' }));
    expect(one.data.map((x: any) => x.id)).toEqual(['90000001', '90000002', '90000003']);
    ok(await p.cmd({ kind: 'home', cursor: one.meta.pagination.cursors.next }));
    ok(await p.cmd({ kind: 'post', id: '90000001' }));
    ok(await p.cmd({ kind: 'comments', id: '90000001' }));
    ok(await p.cmd({ kind: 'replies', id: '90000001', item: '91000001' }));
    const calls = since(before);
    expect(calls.map((c): (string | null)[] => [c.method, c.path, c.query['page[cursor]'] ?? null])).toEqual([
      ['GET', '/stream', null],
      ['GET', '/stream', '03:page-two'],
      ['GET', '/posts/90000001', null],
      ['GET', '/posts/90000001/conversations', null],
      ['GET', '/posts/90000001/conversations/91000001', null],
    ]);
    expect(calls[0]!.query).toMatchObject({ 'filter[is_following]': 'true', sort: '-published_at', 'json-api-version': '1.0', 'json-api-use-default-includes': 'false' });
    expect(calls[0]!.query.include).toContain('poll.choices');
    expect(calls[3]!.query).toMatchObject({ sort: '-created', 'page[size]': '10' });
    expect(calls[3]!.headers['conversation-capabilities']).toBe('single_thread_conversation,media_comments');
    expect(calls.every((c) => !c.csrf && c.body === null)).toBe(true);
  });

  test('the bell: the list and the count are reads, and nothing marks them seen', async () => {
    const p = page();
    await p.next((m) => m.t === 'page' && m.state === 'ready');
    const before = fake.api.length;
    const bell = ok(await p.cmd({ kind: 'badges' }));
    expect(bell.data[0].id).toBe(`member:${ME.id}:notif-feed`);
    const list = ok(await p.cmd({ kind: 'notifications' }));
    expect(list.data.length).toBe(4);
    expect(since(before).map((c) => [c.method, c.path])).toEqual([
      ['GET', '/badges'],
      ['GET', '/notifications'],
    ]);
  });

  test('writes as the page writes: with the CSRF header, one at a time, ids checked first', async () => {
    const p = page();
    await p.next((m) => m.t === 'page' && m.state === 'ready');
    const before = fake.api.length;
    ok(await p.cmd({ kind: 'likePost', id: '90000001' }));
    ok(await p.cmd({ kind: 'likePost', id: '90000001', remove: true }));
    ok(await p.cmd({ kind: 'voteComment', id: '91000001' }));
    ok(await p.cmd({ kind: 'voteComment', id: '91000001', remove: true }));
    const made = ok(await p.cmd({ kind: 'comment', post: '90000001', parent: '91000001', text: 'Lovely, thank you' }));
    ok(await p.cmd({ kind: 'uncomment', id: made.data.id }));
    const calls = since(before);
    expect(calls.map((c) => [c.method, c.path])).toEqual([
      ['POST', '/posts/90000001/likes'],
      ['DELETE', '/posts/90000001/likes'],
      ['POST', '/comments/91000001/votes'],
      ['POST', '/comments/91000001/votes'],
      ['POST', '/comments'],
      ['DELETE', `/comments/${made.data.id}`],
    ]);
    expect(calls.every((c) => c.csrf)).toBe(true);
    expect(calls[2]!.body).toEqual({ data: { type: 'comment-vote', attributes: { vote: '1' }, relationships: { comment: { data: { type: 'comment', id: '91000001' } } } } });
    expect(calls[3]!.body.data.attributes.vote).toBe('0');
    expect(calls[4]!.body).toEqual({ data: { type: 'comment', attributes: { body: 'Lovely, thank you' }, relationships: { post: { data: { type: 'post', id: '90000001' } }, parent: { data: { type: 'comment', id: '91000001' } } } } });
    expect(calls[4]!.headers['content-type']).toBe('application/vnd.api+json');

    // Nothing that is not an id goes into a path; nothing goes out.
    const n = fake.api.length;
    for (const bad of [{ kind: 'likePost', id: '../users' }, { kind: 'comment', post: '1', parent: 'x', text: 'hi' }, { kind: 'comment', post: '1', text: '' }, { kind: 'replies', id: '1', item: 'a/b' }, { kind: 'nope' }]) expect((await p.cmd(bad)).ok).toBe(false);
    expect(fake.api.length).toBe(n);
  });

  test('a check for people (error 115) stops the call with words that say so', async () => {
    const p = page();
    await p.next((m) => m.t === 'page' && m.state === 'ready');
    fake.set({ challenge115: true });
    try {
      const r = await p.cmd({ kind: 'home' });
      expect(r).toMatchObject({ ok: false, status: 403 });
      expect(r.error).toContain('check for people');
    } finally {
      fake.set({ challenge115: false });
    }
  });

  test('Cloudflare’s check on the page: the page says challenge, and nothing is called until it is cleared', async () => {
    const p = page({ title: 'Just a moment...' });
    await p.next((m) => m.t === 'page' && m.state === 'challenge');
    const n = fake.api.length;
    const r = await p.cmd({ kind: 'home' });
    expect(r.ok).toBe(false);
    expect(r.error).toContain('check for people');
    expect(fake.api.slice(n).filter((c) => c.path !== '/current_user')).toEqual([]);
  });

  test('signed out: the page says login, and reads are refused', async () => {
    const p = page({ path: '/login' });
    await p.next((m) => m.t === 'page' && m.state === 'login');
    const r = await p.cmd({ kind: 'home' });
    expect(r).toMatchObject({ ok: false, error: 'Patreon is not signed in (live view)' });
  });

  test('chats: the socket connects invisibly, the reads and writes are Stream’s own, and nothing is marked read', async () => {
    const p = page();
    await p.next((m) => m.t === 'page' && m.state === 'ready');
    const s0 = fake.stream.length;
    const a0 = fake.api.length;
    const k0 = fake.sockets.length;
    ok(await p.cmd({ kind: 'chatConnect' }));
    await p.next((m) => m.t === 'chatSocket' && m.state === 'open');
    // The chat token came from Patreon as the page asks for it (no cookie here), with the CSRF header.
    expect(since(a0).map((c) => [c.method, c.path, c.csrf])).toEqual([['POST', '/stream-chat/user-token', true]]);
    const sock = fake.sockets[k0]!;
    expect(sock.connect).toMatchObject({ user_id: ME.id, user_details: { id: ME.id, invisible: true } });

    // The SDK's health check, every 25 s.
    p.tick();
    await fake.socketSent(k0, 1);
    expect(sock.sent[0]).toEqual([{ type: 'health.check', client_id: expect.stringMatching(new RegExp(`^${ME.id}--`)) }]);

    const list = ok(await p.cmd({ kind: 'chats' }));
    expect(list.channels.map((c: any) => c.channel.cid)).toEqual([DM_CID, `community_chat_lounge:${LOUNGE_ID}`]);
    ok(await p.cmd({ kind: 'chat', type: 'dm_creator_to_fan', id: DM_ID, limit: 25, before: 'dm-0002' }));
    ok(await p.cmd({ kind: 'thread', parent: 'lg-0001', limit: 10 }));
    const sent = ok(await p.cmd({ kind: 'chatSend', type: 'community_chat_lounge', id: LOUNGE_ID, text: 'See you there', parent: 'lg-0001' }));
    ok(await p.cmd({ kind: 'chatEdit', message: sent.message.id, text: 'See you there!' }));
    ok(await p.cmd({ kind: 'chatReact', message: 'lg-0002', type: '🔥' }));
    ok(await p.cmd({ kind: 'chatReact', message: 'lg-0002', type: '🔥', remove: true }));
    ok(await p.cmd({ kind: 'chatDelete', message: sent.message.id }));
    const calls = fake.stream.slice(s0);
    expect(calls.map((c) => [c.method, c.path])).toEqual([
      ['POST', '/channels'],
      ['POST', `/channels/dm_creator_to_fan/${DM_ID}/query`],
      ['GET', '/messages/lg-0001/replies'],
      ['POST', `/channels/community_chat_lounge/${LOUNGE_ID}/message`],
      ['POST', `/messages/${sent.message.id}`],
      ['POST', '/messages/lg-0002/reaction'],
      ['DELETE', `/messages/lg-0002/reaction/${encodeURIComponent('🔥')}`],
      ['DELETE', `/messages/${sent.message.id}`],
    ]);
    expect(calls.every((c) => c.token && c.query.api_key && c.query.user_id === ME.id && c.query.connection_id === `conn-${k0}`)).toBe(true);
    // Listed with the socket open: watched, as the Messages page does, but presence never asked for.
    expect(calls[0]!.body).toMatchObject({ filter_conditions: { $and: [{ type: { $in: ['dm_creator_to_fan', 'community_chat_lounge'] } }, { members: { $in: [ME.id] } }, { last_message_at: { $exists: true } }] }, watch: true, presence: false, state: true });
    expect(calls[1]!.body).toEqual({ state: true, watch: false, presence: false, messages: { limit: 25, id_lt: 'dm-0002' } });
    expect(calls[2]!.query.limit).toBe('10');
    expect(calls[3]!.body).toEqual({ message: { text: 'See you there', parent_id: 'lg-0001' } });
    expect(calls[4]!.body).toEqual({ message: { id: sent.message.id, text: 'See you there!' } });
    expect(calls[5]!.body).toEqual({ reaction: { type: '🔥' }, enforce_unique: true });

    // What the socket brings: messages and reactions, not read marks or anyone's presence.
    fake.push({ type: 'notification.mark_read', cid: DM_CID });
    fake.push({ type: 'user.presence.changed', user: { id: ANN.id } });
    fake.push({ type: 'message.new', cid: DM_CID, channel_type: 'dm_creator_to_fan', channel_id: DM_ID, message: { id: 'dm-0009', text: 'Hello', user: { id: `campaign-x`, name: 'x' }, created_at: new Date().toISOString() } });
    const ev = await p.next((m) => m.t === 'stream');
    expect(ev.ev).toMatchObject({ type: 'message.new', cid: DM_CID, message: { id: 'dm-0009' } });
    expect(p.posted.filter((m) => m.t === 'stream').map((m) => m.ev.type)).toEqual(['message.new']);
  });

  test('the chat token the page keeps in its cookie is used as it is', async () => {
    const cookie = `stream_user_token=${encodeURIComponent(JSON.stringify({ token: streamToken(), expiresAt: new Date(Date.now() + 3600_000).toISOString() }))}`;
    const p = page({ cookie });
    await p.next((m) => m.t === 'page' && m.state === 'ready');
    const a0 = fake.api.length;
    const r = ok(await p.cmd({ kind: 'chatSelf' }));
    expect(r).toEqual({ user: ME.id });
    ok(await p.cmd({ kind: 'chats' }));
    expect(since(a0).filter((c) => c.path === '/stream-chat/user-token')).toEqual([]);
  });

  test('chat ids are checked before anything is sent', async () => {
    const p = page();
    await p.next((m) => m.t === 'page' && m.state === 'ready');
    const n = fake.stream.length;
    for (const bad of [
      { kind: 'chat', type: 'messaging', id: 'abc' },
      { kind: 'chat', type: 'dm_creator_to_fan', id: 'a/b' },
      { kind: 'chatSend', type: 'dm_creator_to_fan', id: DM_ID, text: 'x'.repeat(5001) },
      { kind: 'chatEdit', message: '../read', text: 'x' },
      { kind: 'chatReact', message: 'lg-0002', type: 'a b' },
      { kind: 'thread', parent: 'x/../read' },
    ])
      expect((await p.cmd(bad)).ok).toBe(false);
    expect(fake.stream.length).toBe(n);
  });
});

test('never: no read, delivered or seen mark, no join or leave, no feedback, in any call the hook made here', () => {
  expect(fake.stream.length).toBeGreaterThan(0);
  expect(fake.stream.filter((c) => MARKS.test(c.path))).toEqual([]);
  expect(fake.api.filter((c) => MARKS.test(c.path) || (c.path === '/notifications' && c.method !== 'GET'))).toEqual([]);
  expect(fake.sockets.every((s) => s.connect?.user_details?.invisible === true)).toBe(true);
});

