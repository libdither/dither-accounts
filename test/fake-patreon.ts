/**
 * A fake of the parts of www.patreon.com the patreon extractor reaches (docs/patreon.md), on 127.0.0.1, answered from
 * extractors/patreon/test/fixtures.ts (invented people, creators and posts):
 *   - a page at any path with the `<meta name="csrf-token">` the page's writes send back; it reloads when someone signs
 *     in (`signIn()`, as in the live view), and shows Cloudflare's "Just a moment…" while `challenge` is on;
 *   - its JSON:API under /api, needing the session (signed in) and, on a write, the CSRF header; error 115 (a check
 *     for people) on every call while `challenge115` is on;
 *   - Stream Chat's REST under /__stream (chat.stream-io-api.com), needing the chat token /api/stream-chat/user-token
 *     gave, and its socket at /__stream/connect, which answers connection.ok and sends what `push()` is given.
 *
 * Every call is recorded (method, path, query, body, whether the CSRF or chat token went with it), and so is every
 * socket's connect payload, so a test can tell the hook made the page's own calls, and which were never made.
 */
import type { ServerWebSocket } from 'bun';
import { CSRF, ME, STREAM_KEY, streamToken, world, type World } from '../extractors/patreon/test/fixtures.ts';

export interface ApiCall {
  method: string;
  path: string;
  query: Record<string, string>;
  body: any;
  csrf: boolean;
  headers: Record<string, string>;
}
export interface StreamCall {
  method: string;
  path: string;
  query: Record<string, string>;
  body: any;
  token: boolean;
}
export interface FakePatreon {
  url: string;
  api: ApiCall[];
  stream: StreamCall[];
  /** Each socket's `json` connect payload, parsed, and the health checks it sent. */
  sockets: { connect: any; sent: any[] }[];
  world: World;
  /** The bell's count (`/api/badges`). */
  bell: number;
  signIn(): void;
  set(o: { challenge?: boolean; challenge115?: boolean; notificationsClearBell?: boolean; rateLimit?: boolean }): void;
  /** Resolves once socket `i` has sent `n` messages. */
  socketSent(i: number, n: number): Promise<void>;
  /** Sends a Stream event to every open socket. */
  push(ev: unknown): void;
  stop(): void;
}

export const PIXEL = Uint8Array.from(atob('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=='), (c) => c.charCodeAt(0));
const SESSION = 'session_id=fake-session-1';

export function startFakePatreon(o: { signedIn?: boolean; notificationsClearBell?: boolean; bell?: number } = {}): FakePatreon {
  let signedIn = o.signedIn ?? true;
  let challenge = false;
  let challenge115 = false;
  let rateLimit = false;
  let clearsBell = o.notificationsClearBell ?? false;
  let bell = o.bell ?? 2;
  const api: ApiCall[] = [];
  const stream: StreamCall[] = [];
  const sockets: FakePatreon['sockets'] = [];
  const open = new Set<ServerWebSocket<{ i: number }>>();
  const sentWaiters: { i: number; n: number; done: () => void }[] = [];
  const wake = () => {
    for (const w of sentWaiters.splice(0)) {
      if ((sockets[w.i]?.sent.length ?? 0) >= w.n) w.done();
      else sentWaiters.push(w);
    }
  };
  const now = Date.now();
  let url = '';
  let w: World;
  const made: Record<string, any[]> = {};
  const chatMade: Record<string, any[]> = {};
  const gone = new Set<string>();
  let n = 0;

  const json = (v: unknown, status = 200, type = 'application/vnd.api+json') => new Response(JSON.stringify(v), { status, headers: { 'content-type': `${type}; charset=utf-8` } });
  const apiError = (status: number, code: number, title: string, extra: Record<string, unknown> = {}) => json({ errors: [{ code, code_name: title, status: String(status), title, detail: title, ...extra }] }, status);
  const at = () => new Date().toISOString();

  const page = (path: string) => {
    if (challenge) return `<!doctype html><html><head><title>Just a moment...</title></head><body><div id="challenge-form">Checking your browser</div></body></html>`;
    return `<!doctype html><html><head><title>Patreon</title><meta name="csrf-token" content="${CSRF}"></head><body>
<main>${signedIn ? 'Home' : 'Log in'} ${path.replace(/[<>&]/g, '')}</main>
<script>
  const signedIn = ${JSON.stringify(signedIn)};
  setInterval(async () => {
    const s = await (await fetch('/__fake/state')).json();
    if (s.signedIn !== signedIn || s.challenge) location.reload();
  }, 500);
</script></body></html>`;
  };

  /** The JSON:API, as Patreon's backend answers the page's helper. */
  function patreon(req: Request, path: string, query: Record<string, string>, body: any): Response {
    const csrf = req.headers.get('x-csrf-signature') === CSRF;
    api.push({ method: req.method, path, query, body, csrf, headers: Object.fromEntries(req.headers) });
    if (challenge115) return apiError(403, 115, 'Verification Required', { challenge_metadata: { kind: 'recaptcha' } });
    if (rateLimit) return apiError(429, 429, 'Too Many Requests');
    if (!signedIn || !(req.headers.get('cookie') ?? '').includes(SESSION)) return apiError(401, 1, 'LoginRequired');
    if (req.method !== 'GET' && !csrf) return apiError(403, 2, 'CSRF Signature Invalid');
    if (query['json-api-version'] !== '1.0') return apiError(400, 3, 'json-api-version');
    let m: RegExpExecArray | null;
    const get = req.method === 'GET';
    if (get && path === '/current_user') return json(query.include?.includes('active_memberships') ? w.memberships : w.self);
    if (get && path === '/stream') {
      if (query['filter[is_following]'] !== 'true') return apiError(400, 3, 'filter');
      const pg = (w.stream as Record<string, unknown>)[query['page[cursor]'] ?? 'first'];
      return pg ? json(pg) : apiError(400, 3, 'cursor');
    }
    if (get && (m = /^\/posts\/(\d+)$/.exec(path))) return w.posts[m[1]!] ? json(w.posts[m[1]!]) : apiError(404, 4, 'Not Found');
    if (get && (m = /^\/posts\/(\d+)\/conversations$/.exec(path))) {
      const base = (w.conversations[m[1]!] as any) ?? { data: [], included: [], meta: { pagination: { cursors: { next: null } } } };
      const mine = (made[m[1]!] ?? []).filter((c) => !gone.has(c.id));
      return json({ ...base, data: [...mine, ...base.data], included: [...base.included, (w.users[ME.id] as any).data] });
    }
    if (get && (m = /^\/posts\/(\d+)\/conversations\/([\w:.-]+)$/.exec(path))) return json(w.replies[m[2]!] ?? { data: [] });
    if (get && path === '/notifications') {
      if (clearsBell) bell = 0;
      return json(w.notifications);
    }
    if (get && path === '/badges') return json(w.badges(bell));
    if (get && (m = /^\/user\/(\d+)$/.exec(path))) return w.users[m[1]!] ? json(w.users[m[1]!]) : apiError(404, 4, 'Not Found');
    if (get && (m = /^\/campaigns\/(\d+)$/.exec(path))) return w.campaigns[m[1]!] ? json(w.campaigns[m[1]!]) : apiError(404, 4, 'Not Found');
    if (req.method === 'POST' && path === '/stream-chat/user-token') return json({ data: { type: 'stream-chat-user-token', id: ME.id, attributes: { token: streamToken(), expires_at: new Date(Date.now() + 3600_000).toISOString() } } });
    if ((m = /^\/posts\/(\d+)\/likes$/.exec(path)) && (req.method === 'POST' || req.method === 'DELETE')) return req.method === 'POST' ? json({ data: { type: 'like', id: `like-${m[1]}` } }) : new Response(null, { status: 204 });
    if (req.method === 'POST' && (m = /^\/comments\/(\d+)\/votes$/.exec(path))) return json({ data: { type: 'comment-vote', id: `vote-${m[1]}`, attributes: { vote: body?.data?.attributes?.vote } } });
    if (req.method === 'POST' && path === '/comments') {
      const post = body?.data?.relationships?.post?.data?.id;
      const parent = body?.data?.relationships?.parent?.data?.id;
      const c = { id: String(91500000 + ++n), type: 'comment', attributes: { body: body?.data?.attributes?.body, created: at(), vote_sum: 0, reply_count: 0, current_user_vote: 0 }, relationships: { commenter: { data: { id: ME.id, type: 'user' } }, post: { data: { id: post, type: 'post' } }, ...(parent ? { parent: { data: { id: parent, type: 'comment' } } } : {}) } };
      (made[post] ??= []).push(c);
      return json({ data: c, included: [(w.users[ME.id] as any).data] }, 201);
    }
    if (req.method === 'DELETE' && (m = /^\/comments\/(\d+)$/.exec(path))) {
      const mine = Object.values(made).flat().find((c) => c.id === m![1]);
      if (!mine || gone.has(mine.id)) return apiError(404, 4, 'Not Found');
      gone.add(mine.id);
      return new Response(null, { status: 204 });
    }
    return apiError(404, 4, `no fake for ${req.method} ${path}`);
  }

  /** Stream Chat's REST, as the Stream client calls it. */
  function sc(req: Request, path: string, query: Record<string, string>, body: any): Response {
    const token = req.headers.get('authorization') === streamToken() && req.headers.get('stream-auth-type') === 'jwt';
    stream.push({ method: req.method, path, query, body, token });
    const sj = (v: unknown, status = 200) => json(v, status, 'application/json');
    if (!token || query.api_key !== STREAM_KEY || query.user_id !== ME.id) return sj({ code: 5, message: 'unauthorized' }, 401);
    let m: RegExpExecArray | null;
    const withMade = (c: any) => ({ ...c, messages: [...c.messages, ...(chatMade[c.channel.cid] ?? [])].filter((x) => !gone.has(x.id)) });
    if (req.method === 'POST' && path === '/channels') return sj({ channels: w.channels.map(withMade) });
    if (req.method === 'POST' && (m = /^\/channels\/([\w]+)\/([\w!@.-]+)\/query$/.exec(path))) {
      const c = w.channels.find((x) => x.channel.type === m![1] && x.channel.id === m![2]);
      if (!c) return sj({ message: 'no such channel' }, 404);
      const all = withMade(c).messages;
      const before = body?.messages?.id_lt;
      const end = before ? all.findIndex((x: any) => x.id === before) : all.length;
      return sj({ ...c, messages: all.slice(Math.max(0, end - (body?.messages?.limit ?? 50)), end) });
    }
    if (req.method === 'GET' && (m = /^\/messages\/([\w-]+)\/replies$/.exec(path))) {
      const all = [...(w.threadReplies[m[1]!] ?? []), ...Object.values(chatMade).flat().filter((x) => x.parent_id === m![1])];
      const end = query.id_lt ? all.findIndex((x) => x.id === query.id_lt) : all.length;
      return sj({ messages: all.slice(Math.max(0, end - Number(query.limit ?? 50)), end) });
    }
    if (req.method === 'POST' && (m = /^\/channels\/([\w]+)\/([\w!@.-]+)\/message$/.exec(path))) {
      const cid = `${m[1]}:${m[2]}`;
      const msg = { id: `made-${++n}`, text: body?.message?.text, type: 'regular', user: { id: ME.id, name: ME.name }, created_at: at(), latest_reactions: [], reply_count: 0, ...(body?.message?.parent_id ? { parent_id: body.message.parent_id } : {}) };
      (chatMade[cid] ??= []).push(msg);
      return sj({ message: msg });
    }
    if (req.method === 'POST' && (m = /^\/messages\/([\w-]+)$/.exec(path))) return sj({ message: { id: m[1], text: body?.message?.text, type: 'regular', user: { id: ME.id, name: ME.name }, created_at: new Date(now - 20 * 60_000).toISOString(), message_text_updated_at: at(), latest_reactions: [] } });
    if (req.method === 'DELETE' && (m = /^\/messages\/([\w-]+)$/.exec(path))) {
      gone.add(m[1]!);
      return sj({ message: { id: m[1], type: 'deleted', deleted_at: at() } });
    }
    if (req.method === 'POST' && /^\/messages\/[\w-]+\/reaction$/.test(path)) return sj({ reaction: body?.reaction });
    if (req.method === 'DELETE' && /^\/messages\/[\w-]+\/reaction\/[^/]+$/.test(path)) return sj({});
    // The marks a client could make (read, delivered, join, leave): answered, so a test sees one if it ever came.
    return sj({ message: `no fake for ${req.method} ${path}` }, 404);
  }

  const server = Bun.serve<{ i: number }, never>({
    port: 0,
    hostname: '127.0.0.1',
    async fetch(req, srv) {
      const u = new URL(req.url);
      const p = u.pathname;
      const query = Object.fromEntries(u.searchParams);
      if (p === '/__fake/state') return json({ signedIn, challenge }, 200, 'application/json');
      if (p.startsWith('/__fake/media/')) return new Response(PIXEL, { headers: { 'content-type': 'image/png' } });
      if (p === '/__stream/connect') {
        let connect: any = null;
        try {
          connect = JSON.parse(query.json ?? 'null');
        } catch {}
        const ok = query.authorization === streamToken() && query.api_key === STREAM_KEY && query['stream-auth-type'] === 'jwt';
        sockets.push({ connect, sent: [] });
        if (!ok) return new Response('unauthorized', { status: 401 });
        return srv.upgrade(req, { data: { i: sockets.length - 1 } }) ? undefined : new Response('no upgrade', { status: 400 });
      }
      if (p.startsWith('/__stream/')) {
        const body = req.method === 'GET' || req.method === 'DELETE' ? null : await req.json().catch(() => null);
        return sc(req, p.slice(9), query, body);
      }
      if (p.startsWith('/api/')) {
        const body = req.method === 'GET' || req.method === 'DELETE' ? null : await req.json().catch(() => null);
        return patreon(req, p.slice(4), query, body);
      }
      // A page: the session cookie as patreon.com keeps it once signed in.
      return new Response(page(p), { headers: { 'content-type': 'text/html; charset=utf-8', ...(signedIn ? { 'set-cookie': `${SESSION}; Path=/; HttpOnly` } : {}) } });
    },
    websocket: {
      open(ws) {
        open.add(ws);
        ws.send(JSON.stringify({ type: 'connection.ok', connection_id: `conn-${ws.data.i}`, me: { id: ME.id, invisible: sockets[ws.data.i]?.connect?.user_details?.invisible === true } }));
      },
      message(ws, msg) {
        try {
          sockets[ws.data.i]?.sent.push(JSON.parse(String(msg)));
        } catch {}
        wake();
      },
      close(ws) {
        open.delete(ws);
      },
    },
  });
  url = `http://127.0.0.1:${server.port}`;
  w = world(now, url);

  return {
    url,
    api,
    stream,
    sockets,
    get world() {
      return w;
    },
    get bell() {
      return bell;
    },
    set bell(v: number) {
      bell = v;
    },
    signIn() {
      signedIn = true;
    },
    set(s) {
      if (s.challenge !== undefined) challenge = s.challenge;
      if (s.challenge115 !== undefined) challenge115 = s.challenge115;
      if (s.notificationsClearBell !== undefined) clearsBell = s.notificationsClearBell;
      if (s.rateLimit !== undefined) rateLimit = s.rateLimit;
    },
    socketSent(i, n) {
      return new Promise((done) => {
        sentWaiters.push({ i, n, done });
        wake();
      });
    },
    push(ev) {
      for (const ws of open) ws.send(JSON.stringify(ev));
    },
    stop() {
      for (const ws of open) ws.close();
      server.stop(true);
    },
  };
}

