/**
 * The patreon extractor: one Patreon account from the patron's side (the creators you support or follow), from
 * www.patreon.com signed in in a sandboxed browser (packages/browser: Xvfb, an ordinary Chromium with a persistent
 * profile and our extension, x11vnc for the live view), answering the `chat` interface for dither-chat
 * (docs/patreon.md). You sign in once in the live view; the profile keeps the session.
 *
 * Patreon has no API for patrons. The page's hook (src/extension/hook.js) makes the calls patreon.com's own pages make,
 * with its session; this side paces them like a person, checks and maps what comes back (map.ts), and:
 *   - keeps the chats: `feed` (the bell's notifications, read-only), one space per creator you are a member of, your
 *     direct messages with creators and their community chats (Stream Chat), read every few minutes and kept up over
 *     Stream's socket, connected invisibly; a message's replies are a thread;
 *   - answers `home` (Following: your creators' posts, newest first), `post` (a post, whole, with its comments and
 *     replies), `profile`;
 *   - writes only when asked: a post's like, a comment's vote, a comment or a reply, deleting your comment, and in the
 *     chats sending, editing, deleting and reacting.
 * It never marks anything read or seen (Stream's read mark, the bell), never joins or leaves a chat, never shows you
 * online, never sends the home feed's feedback, and never answers a check for people: that is the owner's, in the
 * live view.
 *
 * Config: { testOrigin?, noSandbox?, feedFirstMs?, feedEveryMs? (tests), logShapes? }. Keeps patreon-state.json (ids
 * and times of what it announced, whether reading the bell clears it) in the account directory. Logs ids, counts and
 * statuses: never words, names or tokens. With `logShapes`, the first answer of each read is logged as its field
 * names and types alone (values never), to settle what Patreon sends.
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { BridgeServer, displayName, type FreeDisplay, pickFreeDisplay, Sandbox } from '@dither-accounts/browser';
import type * as P from '@dither-chat/protocol';
import { POST_ACTS } from '@dither-chat/protocol';
import { linkHub } from '@dither-chat/protocol/client';
import * as M from './map.ts';
import { CAPABILITIES, compute, type Facts, type PageState } from './status.ts';

const WIDTH = 1280;
const HEIGHT = 800;
/** Longest comment (Patreon states none: the hub's PATREON_RULES allows this many) or chat message sent from here. */
export const MAX_COMMENT = 100_000;
export const MAX_CHAT = 5000;

const hub = linkHub({ onCommand: onCommandCounted, onConnect, onShutdown: () => cleanup() });
const log = (level: 'debug' | 'info' | 'warn' | 'error', msg: string, data?: unknown) => hub.log(level, msg, data);

const cfg = hub.config;
const testOrigin: string | null = typeof cfg.testOrigin === 'string' && cfg.testOrigin ? cfg.testOrigin.replace(/\/$/, '') : null;
const origin = testOrigin ?? M.SITE;
const STATE_FILE = join(hub.accountDir, 'patreon-state.json');

interface Kept {
  v?: number;
  newestNotice?: number;
  ids?: string[];
  /** Per conversation, the newest message time announced. */
  convs?: Record<string, number>;
  /** What reading the notifications did to the bell: unknown yet, cleared it (so it is not read), or left it. */
  bell?: 'clears' | 'keeps';
}
function readKept(): Kept {
  try {
    return existsSync(STATE_FILE) ? JSON.parse(readFileSync(STATE_FILE, 'utf8')) : {};
  } catch {
    return {};
  }
}
const kept = readKept();

const drops = new M.Drops();
const ctx = M.newCtx(drops, testOrigin);
let display: FreeDisplay | null = null;
let vncSocket: string | null = null;
let sandbox: Sandbox | null = null;
let sandboxError: string | null = null;
let startedAt = 0;
let tab: string | null = null;
let page: Facts['page'] = null;
let hookVersion: number | null = null;
let lastCommand: Facts['lastCommand'] = null;
let blocked: Facts['blocked'] = null;
let bell: Kept['bell'] = kept.bell;
const chat: Facts['chat'] = { state: 'off', chats: 0, lastError: null };
const timers: Timer[] = [];

const bridgeToken = Buffer.from(crypto.getRandomValues(new Uint8Array(24))).toString('base64url');
type Up = { t: string; [k: string]: any };
type Down = { kind: string; [k: string]: unknown };
const READS = ['currentUser', 'memberships', 'home', 'post', 'comments', 'replies', 'notifications', 'badges', 'user', 'campaign', 'chatSelf', 'chats', 'chat', 'thread', 'media', 'self'];
const bridge = new BridgeServer<Up, Down>({
  token: bridgeToken,
  onMessage: onBridge,
  onConnect: () => status(),
  onDisconnect: () => {
    chat.state = 'off';
    status();
  },
  log,
  silence: { name: 'patreon.com', tab: true, page: true },
  // Reads the page has not said it has after 3 s are sent again; never a write.
  resend: { kinds: READS },
});

/** A person's pace: writes a little apart, reads (paging, opening posts) a little slower. */
class Pace {
  private last = 0;
  private chain: Promise<unknown> = Promise.resolve();
  constructor(
    private readonly min: number,
    private readonly jitter: number,
  ) {}
  run<T>(f: () => Promise<T>): Promise<T> {
    const r = this.chain.then(async () => {
      const wait = this.last + this.min + Math.floor(Math.random() * this.jitter) - Date.now();
      if (wait > 0) await Bun.sleep(wait);
      try {
        return await f();
      } finally {
        this.last = Date.now();
      }
    });
    this.chain = r.catch(() => {});
    return r;
  }
}
const fast = Number(cfg.feedEveryMs) > 0;
const pace = fast ? new Pace(20, 20) : new Pace(1200, 900);
const readPace = fast ? new Pace(20, 20) : new Pace(1500, 2500);
/** After a 429, nothing is read for this long, then twice that after another, up to an hour. */
let slowFor = fast ? 2_000 : 10 * 60_000;

// ------------------------------------------------------------------- status
function facts(): Facts {
  return {
    now: Date.now(),
    sandbox: { started: !!sandbox && !sandboxError && display !== null && startedAt > 0, error: sandboxError, browserAlive: !!sandbox?.browserAlive, screen: sandbox?.screenHealth, display, liveView: vncSocket !== null, startedAt },
    extensionAttached: bridge.connected,
    tab,
    page,
    self: ctx.selfId ? { id: ctx.selfId } : null,
    hookVersion,
    blocked,
    chat,
    feed: { items: noticeCount, lastFetch: feedLastFetch, lastError: feedLastError, nextAt: feedNextAt, dropped: drops.summary(3), marksSeen: bell === 'clears' },
    lastCommand,
  };
}

let lastSent = '';
let onlineSince = 0;
function status(force = false) {
  const c = compute(facts());
  if (page?.state === 'ready' && !onlineSince) {
    onlineSince = Date.now();
    feedOnline();
  }
  if (page?.state !== 'ready') onlineSince = 0;
  const me = ctx.selfId ? ctx.users.get(ctx.selfId) : undefined;
  const selfFact = me ? M.identityFact(me, ctx.selfId) : undefined;
  const ev: P.AdapterEvent = {
    t: 'status',
    status: c.status,
    attention: c.attention,
    liveView: vncSocket !== null ? { vncSocket, width: WIDTH, height: HEIGHT } : null,
    ...(selfFact ? { self: selfFact } : {}),
    details: c.details,
    layers: c.layers,
  };
  const s = JSON.stringify(ev);
  if (s === lastSent && !force) return;
  lastSent = s;
  hub.emit(ev);
}

// ------------------------------------------------------------------- bridge
function onBridge(msg: Up) {
  switch (msg.t) {
    case 'ready':
      log('info', 'extension service worker ready');
      break;
    case 'log':
      log(['debug', 'info', 'warn', 'error'].includes(msg.level) ? msg.level : 'debug', `[hook] ${String(msg.msg).slice(0, 200)}`);
      break;
    case 'tabs': {
      const list = Array.isArray(msg.tabs) ? msg.tabs : [];
      const active = list.find((t: any) => t.active) ?? list[0];
      const was = tab;
      tab = typeof active?.url === 'string' ? active.url.slice(0, 200) : null;
      if (tab !== was) log('info', `tab on ${tab ?? 'nothing'}`);
      break;
    }
    case 'hook':
      hookVersion = typeof msg.version === 'number' ? msg.version : null;
      log('info', `hook ${hookVersion} up`);
      break;
    case 'page':
      onPage(msg);
      break;
    case 'chatSocket':
      chat.state = msg.state === 'open' ? 'open' : msg.state === 'connecting' ? 'connecting' : 'closed';
      log('info', `chat socket ${chat.state}`);
      break;
    case 'stream':
      try {
        onStream(msg.ev);
      } catch (e) {
        log('warn', 'a chat event could not be read', { error: String((e as Error).message).slice(0, 160) });
      }
      return;
  }
  status();
}

function onPage(msg: Up) {
  const state: PageState = (['loading', 'login', 'ready', 'challenge'] as const).includes(msg.state) ? msg.state : 'loading';
  const path = typeof msg.path === 'string' ? msg.path.slice(0, 200) : '';
  if (page?.state !== state) log('info', `page: ${state}`);
  page = { state, path, since: page?.state === state ? page.since : Date.now() };
  if (state === 'ready' && msg.self) {
    const was = ctx.selfId;
    const u = M.parseSelf(msg.self, ctx);
    if (u && u.id !== was) log('info', `signed in as user ${u.id}`);
    // The page can read again after a check for people was cleared there.
    if (blocked?.kind === 'check') blocked = null;
  } else if (state === 'login') {
    ctx.selfId = null;
  }
}

// ------------------------------------------------------------- announcing
/** What the hub has been told, so each read gives only what is new. */
const announced = new Set<string>((Array.isArray(kept.ids) ? kept.ids : []).filter((x): x is string => typeof x === 'string').slice(-3000));
const convNewest = new Map<string, number>(Object.entries(kept.convs ?? {}).filter(([, v]) => typeof v === 'number'));
const peopleSent = new Map<string, string>();
const convSent = new Map<string, string>();
const spaceSent = new Map<string, string>();
/** Each chat's conversation fact as last read, for its threads. */
const convFacts = new Map<string, P.ConversationFact>();
/** Who has which reaction on a message (Patreon keeps one each): message id → person → emoji. */
const reacts = new Map<string, Map<string, string>>();
let noticeNewest = typeof kept.newestNotice === 'number' ? kept.newestNotice : 0;
let noticeCount = 0;
const LIVE_MS = 15 * 60_000;

function keepSoon() {
  clearTimeout(keepTimer);
  keepTimer = setTimeout(writeKept, 3000);
}
let keepTimer: Timer | undefined;
function writeKept() {
  try {
    while (announced.size > 3000) announced.delete(announced.values().next().value!);
    const state: Kept = { v: 1, newestNotice: noticeNewest, ids: [...announced], convs: Object.fromEntries(convNewest), ...(bell ? { bell } : {}) };
    writeFileSync(STATE_FILE, JSON.stringify(state), { mode: 0o600 });
  } catch {}
}

/** Identity facts for everyone the answers so far named, when new or changed. */
function people() {
  for (const u of ctx.users.values()) {
    const fact = M.identityFact(u, ctx.selfId);
    const fp = JSON.stringify(fact);
    if (peopleSent.get(fact.nativeId) === fp) continue;
    peopleSent.set(fact.nativeId, fp);
    hub.emit({ t: 'identity', identity: fact });
  }
}
/** Bare identities (or a campaign speaking for itself, or Patreon) for ids no answer described. */
function stubs(ids: Iterable<string | undefined>) {
  for (const id of ids) {
    if (!id || peopleSent.has(id)) continue;
    const fact = id === M.PATREON_ACTOR ? M.patreonIdentity() : M.streamIdentity(id, ctx);
    if (!fact) continue;
    peopleSent.set(id, JSON.stringify(fact));
    hub.emit({ t: 'identity', identity: fact });
  }
}
function space(s: P.SpaceFact) {
  const fp = JSON.stringify(s);
  if (spaceSent.get(s.nativeId) === fp) return;
  spaceSent.set(s.nativeId, fp);
  hub.emit({ t: 'space', space: s });
}
function conversation(c: P.ConversationFact) {
  if (c.shape !== 'thread') convFacts.set(c.nativeId, c);
  // A creator's chat needs its space first.
  for (const s of c.spaces ?? []) {
    const cid = s.nativeId.startsWith('campaign:') ? s.nativeId.slice(9) : null;
    const camp = cid ? ctx.campaigns.get(cid) : null;
    if (camp) space(M.spaceFact(camp));
    else if (cid && !spaceSent.has(s.nativeId)) space({ nativeId: s.nativeId, kind: 'community', name: `Creator ${cid}` });
  }
  stubs(c.participants ?? []);
  const fp = JSON.stringify(c);
  if (convSent.get(c.nativeId) === fp) return;
  convSent.set(c.nativeId, fp);
  hub.emit({ t: 'conversation', conversation: c });
}
/** The thread conversation a message sits in, told before the message. */
function threadOf(m: P.MessageFact) {
  const k = M.parseConv(m.conversation);
  if (!k?.parent || convSent.has(m.conversation)) return;
  const parent = convFacts.get(k.cid) ?? { nativeId: k.cid, shape: k.type === M.DM_TYPE ? 'direct' : 'channel' };
  conversation(M.threadFact(parent as P.ConversationFact, { nativeId: k.parent, body: '' }));
}
/**
 * Messages, oldest first, people first. Live (they may notify) only when newer than the newest announced in their
 * conversation, under 15 minutes old, not seen before, and not on the first read of it.
 */
function messages(list: P.MessageFact[], backfill: boolean) {
  people();
  stubs(list.flatMap((m) => [m.author, ...(m.reactions ?? []).flatMap((r) => r.authors)]));
  const now = Date.now();
  for (const m of [...list].sort((a, b) => a.ts - b.ts)) {
    threadOf(m);
    const conv = m.conversation;
    const before = convNewest.get(conv);
    const key = `${conv}|${m.nativeId}`;
    const live = !backfill && before !== undefined && m.ts > before && now - m.ts < LIVE_MS && !announced.has(key);
    announced.add(key);
    hub.emit({ t: 'message', message: m, live });
    if (m.ts > (convNewest.get(conv) ?? 0)) convNewest.set(conv, m.ts);
  }
  for (const m of list) if (!convNewest.has(m.conversation)) convNewest.set(m.conversation, 0);
  keepSoon();
}
function noteReactions(raw: Record<string, any>[]) {
  for (const m of raw) {
    if (typeof m.id !== 'string') continue;
    reacts.set(m.id, M.reactionsByPerson(m, ctx));
    if (reacts.size > 5000) reacts.delete(reacts.keys().next().value!);
  }
}
/** One person's reaction on a message, as Patreon keeps it (one each): the one they had before goes first. */
function reactionEvent(conv: string, message: string, who: string, key: string, remove: boolean, ts?: number) {
  const mine = reacts.get(message) ?? new Map<string, string>();
  reacts.set(message, mine);
  const had = mine.get(who);
  if (!remove && had && had !== key) hub.emit({ t: 'reaction', conversation: conv, message, author: who, key: had, remove: true, ...(ts ? { ts } : {}) });
  if (remove) {
    if (had === key) mine.delete(who);
  } else mine.set(who, key);
  hub.emit({ t: 'reaction', conversation: conv, message, author: who, key, ...(remove ? { remove: true } : {}), ...(ts ? { ts } : {}) });
}

// ------------------------------------------------------------- the socket
const eventShapes = new Set<string>();
/** One event from Stream's socket: a message, an edit, a delete, a reaction. */
function onStream(ev: any) {
  if (!ev || typeof ev !== 'object' || typeof ev.type !== 'string') return;
  if (cfg.logShapes === true && !eventShapes.has(ev.type)) {
    eventShapes.add(ev.type);
    log('info', `shape of chat event ${ev.type}`, { shape: M.shapeOf(ev) });
  }
  const cid = typeof ev.cid === 'string' ? ev.cid : typeof ev.channel_type === 'string' ? `${ev.channel_type}:${ev.channel_id}` : '';
  if (!M.parseConv(cid)) return;
  const msg = ev.message;
  const convOfMsg = (m: any) => (typeof m?.parent_id === 'string' && M.isMessageId(m.parent_id) ? M.threadConv(cid, m.parent_id) : cid);
  switch (ev.type) {
    case 'message.new':
    case 'notification.message_new': {
      if (!convSent.has(cid)) {
        const got = ev.channel ? M.streamChannel({ channel: ev.channel, members: [] }, ctx) : null;
        if (got) conversation(got.conv);
        else void readChats().catch(() => {});
      }
      const m = M.streamMessage(msg, cid, ctx);
      if (!m) return;
      noteReactions([msg]);
      messages([m], false);
      return;
    }
    case 'message.updated': {
      const m = M.streamMessage(msg, cid, ctx);
      if (m) messages([m], true);
      return;
    }
    case 'message.deleted':
      if (msg && M.isMessageId(msg.id)) hub.emit({ t: 'delete', conversation: convOfMsg(msg), nativeId: msg.id });
      return;
    case 'reaction.new':
    case 'reaction.updated':
    case 'reaction.deleted': {
      const r = ev.reaction;
      const message = typeof r?.message_id === 'string' ? r.message_id : msg?.id;
      const who = M.streamPerson(r?.user ?? ev.user ?? { id: r?.user_id }, ctx);
      if (!M.isMessageId(message) || !who || typeof r?.type !== 'string') return;
      people();
      stubs([who]);
      reactionEvent(convOfMsg(msg), message, who, r.type, ev.type === 'reaction.deleted', M.ptTime(r.created_at) ?? undefined);
      return;
    }
  }
}

// ------------------------------------------------------------------ reading
const span = (v: unknown, lo: number, hi: number): [number, number] => (Number(v) > 0 ? [Number(v), Number(v)] : [lo, hi]);
const FEED_FIRST = span(cfg.feedFirstMs, 30_000, 60_000);
const FEED_EVERY = span(cfg.feedEveryMs, 4 * 60_000, 8 * 60_000);
const FEED_BUSY: [number, number] = fast ? FEED_EVERY : [20_000, 40_000];
/** Memberships (the spaces) are read again this often. */
const SPACES_EVERY = fast ? 0 : 6 * 3600_000;
let feedTimer: Timer | undefined;
let feedNextAt: number | null = null;
let feedStarted = false;
let feedLastFetch: number | null = null;
let feedLastError: string | null = null;
let spacesAt = 0;
let busy = 0;

class Slowed extends Error {}
const shapesLogged = new Set<string>();
/** A read through the page, paced; a 429 slows every read down, a check for people is said in the status. */
async function read<T>(cmd: Down, ms = 90_000): Promise<T> {
  if (blocked?.kind === 'slow' && blocked.until && blocked.until > Date.now()) throw new Slowed(`Patreon asked us to slow down; reading again after ${new Date(blocked.until).toISOString().slice(11, 19)}`);
  try {
    const r = await readPace.run(() => bridge.request<T>(cmd, ms));
    if (cfg.logShapes === true && !shapesLogged.has(cmd.kind) && cmd.kind !== 'media') {
      shapesLogged.add(cmd.kind);
      log('info', `shape of ${cmd.kind}`, { shape: M.shapeOf(r) });
    }
    if (blocked) {
      blocked = null;
      slowFor = fast ? 2_000 : 10 * 60_000;
      status();
    }
    return r;
  } catch (e) {
    noteBlock(e);
    throw e;
  }
}
const write = <T>(cmd: Down, ms = 60_000) =>
  pace.run(() => bridge.request<T>(cmd, ms)).catch((e) => {
    noteBlock(e);
    throw e;
  });
function noteBlock(e: unknown) {
  const m = String((e as Error)?.message ?? e);
  if (/answered 429/.test(m)) {
    blocked = { kind: 'slow', at: Date.now(), until: Date.now() + slowFor };
    slowFor = Math.min(slowFor * 2, 60 * 60_000);
    log('warn', 'Patreon answered 429: slowing down');
    status();
  } else if (/check for people/.test(m)) {
    blocked = { kind: 'check', at: Date.now() };
    log('warn', 'Patreon asked for a check for people');
    status();
  }
}

function scheduleFeed([lo, hi]: [number, number]) {
  clearTimeout(feedTimer);
  const ms = lo + Math.floor(Math.random() * (hi - lo + 1));
  feedNextAt = Date.now() + ms;
  feedTimer = setTimeout(() => void feedTick(), ms);
}
function feedOnline() {
  if (feedStarted) return;
  feedStarted = true;
  scheduleFeed(FEED_FIRST);
}
async function feedTick() {
  feedNextAt = null;
  if (!bridge.connected || page?.state !== 'ready') return scheduleFeed(FEED_EVERY);
  if (busy) return scheduleFeed(FEED_BUSY);
  try {
    const sp = Date.now() - spacesAt >= SPACES_EVERY || !spacesAt ? await readSpaces() : null;
    let n = 0;
    if (bell !== 'clears') {
      try {
        n = await readNotifications();
        feedLastFetch = Date.now();
        feedLastError = null;
      } catch (e) {
        if (e instanceof Slowed) throw e;
        feedLastError = String((e as Error).message ?? e).slice(0, 160);
        log('warn', 'notifications read failed', { error: feedLastError });
      }
    }
    const ch = await readChats().catch((e) => {
      if (e instanceof Slowed) throw e;
      chat.lastError = String((e as Error).message).slice(0, 160);
      log('warn', 'chats read failed', { error: chat.lastError });
      return 0;
    });
    log('info', `read: ${n} notifications, ${ch} chats${sp !== null ? `, ${sp} creators` : ''}`);
  } catch (e) {
    log('warn', 'periodic read failed', { error: String((e as Error).message ?? e).slice(0, 160) });
  }
  scheduleFeed(FEED_EVERY);
  status();
}

/** Your memberships: a space for each creator. */
async function readSpaces(): Promise<number> {
  const list = M.parseMemberships(await read<unknown>({ kind: 'memberships' }), ctx);
  spacesAt = Date.now();
  people();
  for (const c of list) space(M.spaceFact(c));
  return list.length;
}

async function bellNow(): Promise<number | null> {
  try {
    return M.bellCount(await read<unknown>({ kind: 'badges' }), ctx.selfId);
  } catch (e) {
    if (e instanceof Slowed) throw e;
    return null;
  }
}

/**
 * The bell's list, newest page; a fresh account's first read announces nothing as new. Until it is known whether
 * reading the list clears the bell (unconfirmed), the bell's count is looked at before and after: a count that drops
 * to nothing means it does, and the list is not read again (the status says so).
 */
async function readNotifications(): Promise<number> {
  const before = bell ? null : await bellNow();
  const r = await read<unknown>({ kind: 'notifications' });
  if (!bell && before !== null && before > 0) {
    const after = await bellNow();
    if (after === 0) {
      bell = 'clears';
      log('warn', 'reading the notifications cleared the bell on Patreon: they are not read again');
    } else if (after !== null) bell = 'keeps';
    keepSoon();
  }
  const pg = M.parseNotifications(r, ctx);
  const fresh = !noticeNewest;
  const now = Date.now();
  people();
  stubs(pg.entries.map((e) => e.actor));
  conversation(M.feedConversation());
  for (const e of [...pg.entries].sort((a, b) => a.ts - b.ts)) {
    if (announced.has(`feed|${e.nativeId}`)) continue;
    const live = !fresh && e.ts > noticeNewest && now - e.ts < LIVE_MS;
    announced.add(`feed|${e.nativeId}`);
    noticeCount++;
    hub.emit({ t: 'message', message: M.feedMessage(e), live });
    if (e.ts > noticeNewest) noticeNewest = e.ts;
  }
  if (!noticeNewest) noticeNewest = now;
  keepSoon();
  return pg.entries.length;
}

/** Stream's socket, opened once signed in (invisibly), so reactions, edits and deletes come as they happen. */
async function socketUp() {
  if (chat.state === 'open' || chat.state === 'connecting') return;
  try {
    await read<unknown>({ kind: 'chatConnect' });
    if (chat.state === 'off' || chat.state === 'closed') chat.state = 'connecting';
  } catch (e) {
    if (e instanceof Slowed) throw e;
    chat.lastError = String((e as Error).message).slice(0, 160);
  }
}

/** Your chats with each one's latest messages, as the Messages page lists them; new ones announced. */
async function readChats(): Promise<number> {
  await socketUp();
  const r = await read<{ channels?: unknown[] }>({ kind: 'chats' });
  const channels = Array.isArray(r?.channels) ? r.channels : [];
  let n = 0;
  for (const ch of channels) {
    const got = M.streamChannel(ch, ctx);
    if (!got) continue;
    n++;
    people();
    conversation(got.conv);
    for (const t of got.threads) conversation(t);
    noteReactions(got.raw);
    const fresh = !convNewest.has(got.conv.nativeId);
    messages(
      got.messages.filter((m) => !announced.has(`${m.conversation}|${m.nativeId}`)),
      fresh,
    );
  }
  chat.chats = n;
  chat.lastError = null;
  return n;
}

// --------------------------------------------------------------- commands
function need() {
  if (!bridge.connected) throw new Error('the sandbox browser is not attached yet');
  if (!page || page.state === 'loading') throw new Error('patreon.com has not loaded yet');
  if (page.state === 'challenge') throw new Error('Patreon is showing a check for people (live view)');
  if (page.state !== 'ready') throw new Error('Patreon is not signed in (live view)');
}

async function run<T>(kind: string, f: () => Promise<T>): Promise<T> {
  try {
    const r = await f();
    lastCommand = { kind, ok: true, at: Date.now() };
    return r;
  } catch (e) {
    const error = String((e as Error).message ?? e).slice(0, 200);
    lastCommand = { kind, ok: false, at: Date.now(), error };
    log('warn', `${kind} failed`, { error });
    throw e;
  } finally {
    status();
  }
}

async function onCommandCounted(cmd: P.AdapterCommand): Promise<unknown> {
  busy++;
  try {
    return await onCommand(cmd);
  } finally {
    busy--;
  }
}

async function onCommand(cmd: P.AdapterCommand): Promise<unknown> {
  switch (cmd.t) {
    case 'home':
      return home(cmd.feed, cmd.cursor);
    case 'post':
      return thread(cmd.post, cmd.cursor);
    case 'profile':
      return profile(cmd.who);
    case 'postAct':
      return postAct(cmd.post, cmd.act);
    case 'publish':
      return publish(cmd.text, cmd.replyTo, cmd.quote, cmd.media);
    case 'unpublish':
      return unpublish(cmd.post);
    case 'history':
      return history(cmd.conversation, cmd.beforeTs, cmd.limit, cmd.cursor);
    case 'send':
      return send(cmd.conversation, cmd.body, cmd.replyTo, cmd.attachments);
    case 'edit':
      return edit(cmd.conversation, cmd.message, cmd.body);
    case 'redact':
      return redact(cmd.conversation, cmd.message, !!cmd.moderator);
    case 'react':
      return react(cmd.conversation, cmd.message, cmd.key, !!cmd.remove);
    case 'markRead':
      // Never marked on Patreon: Stream's read mark and the bell stay as they were.
      return {};
    case 'fetchMedia': {
      if (!M.mediaUrl(cmd.url, testOrigin)) throw new Error('not a Patreon picture');
      if (!bridge.connected) throw new Error('the sandbox browser is not attached yet');
      return run('media', () => read<{ mime: string; base64: string }>({ kind: 'media', url: cmd.url }, 120_000));
    }
    case 'action':
      if (cmd.action === 'resync') {
        peopleSent.clear();
        convSent.clear();
        spaceSent.clear();
        spacesAt = 0;
        return { note: 'creators, chats and people are announced again at the next read' };
      }
      return { note: `no such action: ${cmd.action} (resync)` };
    default:
      throw new Error(`patreon does not support ${cmd.t}`);
  }
}

const CURSOR = /^[\w\-.:=+/%]{1,2000}$/;
function checkCursor(c: unknown): string | undefined {
  if (c === undefined || c === null || c === '') return undefined;
  if (typeof c !== 'string' || !CURSOR.test(c)) throw new Error('not a Patreon cursor');
  return c;
}

/** Following: your creators' posts, newest first, a page; only when asked, nothing marked seen. */
async function home(which: P.HomeFeed, cursor?: string): Promise<P.HomePage> {
  if (which !== 'following') throw new Error('Patreon has only Following here: the posts of the creators you support or follow');
  const c = checkCursor(cursor);
  need();
  return run('home', async () => {
    const pg = M.parseStream(await read<unknown>({ kind: 'home', ...(c ? { cursor: c } : {}) }), ctx);
    people();
    stubs(pg.items.map((i) => i.post.author));
    return pg;
  });
}

/**
 * A post's thread: the post, whole (its body as `article`), and its comments, newest first, each with its replies as
 * a chain; `cursor` for more comments. A comment's id opens the thread of the post it is on.
 */
async function thread(key: string, cursor?: string): Promise<P.PostThread> {
  const k = M.parseKey(key);
  if (!k) throw new Error('not a Patreon post id (digits) or comment id (c-…)');
  const postId = k.on === 'post' ? k.id : ctx.comments.get(k.id);
  if (!postId) throw new Error('this comment’s post is not known here: open the post first');
  const c = checkCursor(cursor);
  need();
  return run('post', async () => {
    const focal = c ? null : M.parsePostPage(await read<unknown>({ kind: 'post', id: postId }), ctx);
    if (!c && !focal) throw new Error('Patreon did not give this post');
    const page_ = M.parseConversations(await read<unknown>({ kind: 'comments', id: postId, ...(c ? { cursor: c } : {}) }), postId, ctx);
    // More replies under the first few comments that have more than Patreon loaded with them.
    for (const more of page_.moreReplies.slice(0, 3)) {
      const got = M.parseReplies(await read<unknown>({ kind: 'replies', id: postId, item: more.item }), postId, ctx);
      const chain = page_.chains.find((ch) => ch[0]?.id === M.commentKey(more.item)) ?? page_.chains.find((ch) => ch.some((p) => got.some((g) => g.replyTo?.id === p.id)));
      if (!chain) continue;
      for (const p of got) if (!chain.some((x) => x.id === p.id)) chain.push(p);
    }
    people();
    stubs([focal?.author, ...page_.chains.flat().map((p) => p.author)]);
    return { ...(focal ? { focal } : {}), ancestors: [], replies: page_.chains, more: page_.more };
  });
}

/** Someone's profile: their name, picture and about; a creator's page and tiers. Only when asked. */
async function profile(who: string): Promise<P.PersonAbout> {
  const user = typeof who === 'string' && who.startsWith('user:') && M.isId(who.slice(5)) ? who.slice(5) : null;
  const camp = typeof who === 'string' && who.startsWith('campaign:') && M.isId(who.slice(9)) ? who.slice(9) : null;
  if (!user && !camp) throw new Error('not a Patreon person (user:<id>)');
  need();
  return run('profile', async () => {
    const campaignId = camp ?? [...ctx.campaigns.values()].find((c) => c.creator === user)?.id ?? null;
    const creatorOf = campaignId ? M.parseCampaign(await read<unknown>({ kind: 'campaign', id: campaignId }), ctx) : null;
    const uid = user ?? creatorOf?.campaign.creator ?? null;
    const u = uid ? M.parseUser(await read<unknown>({ kind: 'user', id: uid }), ctx) : null;
    if (!u && !creatorOf) throw new Error('Patreon did not give this profile');
    const about = u ? M.personAbout(u, creatorOf) : { displayName: creatorOf!.campaign.name, ...(creatorOf!.campaign.avatar ? { avatar: creatorOf!.campaign.avatar } : {}), links: creatorOf!.campaign.url ? [{ label: 'Creator page', value: creatorOf!.campaign.name, url: creatorOf!.campaign.url }] : [] };
    people();
    hub.emit({ t: 'personAbout', who, about, ts: Date.now() });
    return about;
  });
}

/** A post's like, or a comment's vote, and taking it back. Answers how it stands after. */
async function postAct(key: string, act: P.PostAct): Promise<P.PostViewer> {
  const k = M.parseKey(key);
  if (!k) throw new Error('not a Patreon post id (digits) or comment id (c-…)');
  if (!POST_ACTS.includes(act)) throw new Error(`not a post action: ${String(act)}`);
  if (act !== 'like' && act !== 'unlike') throw new Error('Patreon has likes only: no reposts or bookmarks');
  need();
  const remove = act === 'unlike';
  await run(`postAct.${act}`, () => write(k.on === 'post' ? { kind: 'likePost', id: k.id, remove } : { kind: 'voteComment', id: k.id, remove }));
  return { liked: !remove };
}

/** A comment on a post, or a reply to a comment: a patron never writes a post. */
async function publish(text: string, replyTo?: string, quote?: string, media?: P.OutgoingAttachment[]): Promise<P.PostFact> {
  if (typeof text !== 'string' || !text.trim()) throw new Error('nothing to post');
  if (text.length > MAX_COMMENT) throw new Error(`too long to post from here: ${text.length} of ${MAX_COMMENT} characters`);
  if (quote !== undefined) throw new Error('Patreon has no quoting');
  if (Array.isArray(media) && media.length) throw new Error('pictures on a comment are not sent from here');
  const to = replyTo !== undefined ? M.parseKey(replyTo) : null;
  if (!to) throw new Error('on Patreon you comment on a post or reply to a comment: say which');
  const postId = to.on === 'post' ? to.id : ctx.comments.get(to.id);
  if (!postId) throw new Error('this comment’s post is not known here: open the post first');
  const parent = to.on === 'comment' ? to.id : null;
  need();
  const r = await run('publish', () => write<unknown>({ kind: 'comment', post: postId, text, ...(parent ? { parent } : {}) }, 90_000));
  const made = M.parseCreated(r, postId, parent, ctx);
  if (!made) throw new Error('Patreon did not say what it made: look on Patreon before posting again');
  people();
  stubs([made.author]);
  return made;
}

/** Delete a comment of yours. One Patreon says is gone already counts as deleted. */
async function unpublish(key: string): Promise<{ deleted: true }> {
  const k = M.parseKey(key);
  if (!k || k.on !== 'comment') throw new Error('only a comment of yours can be deleted from here');
  need();
  try {
    await run('unpublish', () => write({ kind: 'uncomment', id: k.id }));
  } catch (e) {
    if (/answered 404/.test(String((e as Error).message))) return { deleted: true };
    throw e;
  }
  return { deleted: true };
}

function chatOf(conversation: string) {
  if (conversation === M.FEED_CONV) return null;
  const k = M.parseConv(conversation);
  if (!k) throw new Error('not a Patreon conversation');
  return k;
}

/** Older messages of a chat or a thread, a page back from `cursor` (the oldest message id read). */
async function history(convId: string, beforeTs?: number, limit = 50, cursor?: string): Promise<P.HistoryResult> {
  const k = chatOf(convId);
  if (!k) return { count: 0, done: true };
  if (cursor !== undefined && !M.isMessageId(cursor)) throw new Error('not a Patreon chat cursor');
  need();
  const n = Math.min(Math.max(Number(limit) || 50, 1), 100);
  if (k.parent) {
    return run('history.thread', async () => {
      const r = await read<{ messages?: unknown[] }>({ kind: 'thread', parent: k.parent, limit: n, ...(cursor ? { before: cursor } : {}) });
      const raw = (Array.isArray(r?.messages) ? r.messages : []).filter((m): m is Record<string, any> => !!m && typeof m === 'object');
      noteReactions(raw);
      const list = raw
        .map((m) => M.streamMessage(m, k.cid, ctx))
        .filter((m): m is P.MessageFact => !!m && m.conversation === convId)
        .filter((m) => beforeTs === undefined || m.ts < beforeTs);
      messages(list, true);
      const oldest = list.reduce<P.MessageFact | null>((o, m) => (!o || m.ts < o.ts ? m : o), null);
      return { count: list.length, done: raw.length < n, ...(oldest ? { oldest: oldest.ts, next: oldest.nativeId } : {}) };
    });
  }
  return run('history.chat', async () => {
    const r = await read<unknown>({ kind: 'chat', type: k.type, id: k.id, limit: n, ...(cursor ? { before: cursor } : {}) });
    const got = M.streamChannel(r, ctx);
    if (!got) throw new Error('Patreon did not give this chat');
    conversation(got.conv);
    for (const t of got.threads) conversation(t);
    noteReactions(got.raw);
    const list = got.messages.filter((m) => m.conversation === convId && (beforeTs === undefined || m.ts < beforeTs));
    messages(list, true);
    const oldest = got.raw.length ? got.raw[0] : null;
    const oldestTs = oldest ? M.ptTime(oldest.created_at) : null;
    return { count: list.length, done: got.raw.length < n, ...(oldest && M.isMessageId(oldest.id) ? { next: oldest.id } : {}), ...(oldestTs ? { oldest: oldestTs } : {}) };
  });
}

/** A message to a chat; in a thread, or answering a message (Patreon's chats answer in a thread), with its parent. */
async function send(conversation: string, body: string, replyTo?: string, attachments?: P.OutgoingAttachment[]): Promise<{ nativeId?: string }> {
  const k = chatOf(conversation);
  if (!k) throw new Error('notifications are read-only');
  if (Array.isArray(attachments) && attachments.length) throw new Error('files are not sent to Patreon from here: words only');
  if (typeof body !== 'string' || !body.trim()) throw new Error('nothing to send');
  if (body.length > MAX_CHAT) throw new Error(`too long to send from here: ${body.length} of ${MAX_CHAT} characters`);
  if (replyTo !== undefined && !M.isMessageId(replyTo)) throw new Error('not a Patreon chat message to answer');
  const parent = k.parent ?? replyTo;
  need();
  const r = await run('send', () => write<{ message?: unknown }>({ kind: 'chatSend', type: k.type, id: k.id, text: body, ...(parent ? { parent } : {}) }, 90_000));
  const m = M.streamMessage(r?.message, k.cid, ctx);
  if (m) messages([m], true);
  return m ? { nativeId: m.nativeId } : {};
}

async function edit(conversation: string, message: string, body: string): Promise<Record<string, never>> {
  const k = chatOf(conversation);
  if (!k) throw new Error('notifications are read-only');
  if (!M.isMessageId(message)) throw new Error('not a Patreon chat message');
  if (typeof body !== 'string' || !body.trim()) throw new Error('nothing to send');
  if (body.length > MAX_CHAT) throw new Error(`too long to send from here: ${body.length} of ${MAX_CHAT} characters`);
  need();
  const r = await run('edit', () => write<{ message?: unknown }>({ kind: 'chatEdit', message, text: body }));
  const m = M.streamMessage(r?.message, k.cid, ctx);
  if (m) messages([m], true);
  return {};
}

async function redact(conversation: string, message: string, moderator: boolean): Promise<Record<string, never>> {
  const k = chatOf(conversation);
  if (!k) throw new Error('notifications are read-only');
  if (moderator) throw new Error('only your own messages are deleted from here');
  if (!M.isMessageId(message)) throw new Error('not a Patreon chat message');
  need();
  await run('redact', () => write({ kind: 'chatDelete', message }));
  hub.emit({ t: 'delete', conversation, nativeId: message });
  return {};
}

/** A reaction, as the chat's reaction button sends it: one each (enforce_unique), so it takes the place of yours. */
async function react(conversation: string, message: string, key: string, remove: boolean): Promise<Record<string, never>> {
  const k = chatOf(conversation);
  if (!k) throw new Error('notifications are read-only');
  if (!M.isMessageId(message)) throw new Error('not a Patreon chat message');
  if (typeof key !== 'string' || !key || key.length > 32) throw new Error('not a reaction');
  need();
  await run('react', () => write({ kind: 'chatReact', message, type: key, remove }));
  if (ctx.selfId) reactionEvent(conversation, message, M.userNativeId(ctx.selfId), key, remove, Date.now());
  return {};
}

// --------------------------------------------------------------------- boot
/** Tests only: let the extension's scripts and permissions cover the fake Patreon's origin too. */
function addTestOrigin(dir: string) {
  const path = join(dir, 'manifest.json');
  const m = JSON.parse(readFileSync(path, 'utf8'));
  const pattern = `${testOrigin}/*`;
  m.host_permissions = [...(m.host_permissions ?? []), pattern];
  for (const cs of m.content_scripts ?? []) cs.matches = [...cs.matches, pattern];
  writeFileSync(path, JSON.stringify(m, null, 2));
}

async function boot() {
  bridge.start();
  status();
  const tried: number[] = [];
  for (let attempt = 0; attempt < 3; attempt++) {
    let free: FreeDisplay;
    try {
      free = await pickFreeDisplay(undefined, tried);
    } catch (e) {
      sandboxError = String((e as Error).message ?? e);
      break;
    }
    if (free.display !== null) tried.push(free.display);
    display = free;
    sandbox = new Sandbox({
      accountDir: hub.accountDir,
      display: free,
      width: WIDTH,
      height: HEIGHT,
      extensionSrc: join(import.meta.dir, 'extension'),
      config: { wsUrl: bridge.wsUrl, token: bridgeToken, testOrigin },
      prepareExtension: testOrigin ? addTestOrigin : undefined,
      // Your memberships' settings: a page that shows no feed and opens no chat, so it marks nothing seen.
      startUrl: `${origin}/settings/memberships`,
      noSandbox: !!cfg.noSandbox || process.env.DITHER_CHROMIUM_NO_SANDBOX === '1',
      log,
      onScreenHealth: () => status(true),
    });
    try {
      await sandbox.start();
      startedAt = Date.now();
      vncSocket = sandbox.vncSocket;
      sandboxError = null;
      break;
    } catch (e) {
      sandboxError = String((e as Error).message ?? e).slice(0, 300);
      log('warn', `sandbox on ${displayName(free)} failed`, sandboxError);
      await sandbox.stop();
      sandbox = null;
      display = null;
    }
  }
  status();
  if (!sandbox) return;
  timers.push(setInterval(() => bridge.ping(), 20_000));
  timers.push(setInterval(() => status(), 15_000));
  timers.push(
    setInterval(() => {
      if (sandbox && !sandbox.browserAlive) {
        log('warn', 'chromium exited; exiting for a supervised restart');
        void cleanup().then(() => process.exit(1));
      }
    }, 5000),
  );
}

// ---------------------------------------------------------------- lifecycle
function onConnect() {
  hub.emit({ t: 'hello', network: 'patreon', version: '1', capabilities: CAPABILITIES });
  peopleSent.clear();
  convSent.clear();
  spaceSent.clear();
  status(true);
}

let cleaning: Promise<void> | null = null;
function cleanup(): Promise<void> {
  cleaning ??= (async () => {
    for (const t of timers) clearTimeout(t);
    clearTimeout(keepTimer);
    clearTimeout(feedTimer);
    writeKept();
    try {
      bridge.stop();
    } catch {}
    try {
      await sandbox?.stop();
    } catch {}
  })();
  return cleaning;
}

process.on('SIGTERM', () => void cleanup().then(() => process.exit(0)));
process.on('SIGINT', () => void cleanup().then(() => process.exit(0)));

boot().catch((e) => {
  log('error', 'boot failed', String(e?.message ?? e));
  void cleanup().then(() => process.exit(1));
});
