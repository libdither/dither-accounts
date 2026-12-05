/**
 * hook.js's part in showing things in the client (reveal) and in the apps that run inside it (Activities): a channel or
 * a message opened with the client's own navigation and nothing marked read; the apps running in channels said from the
 * client's own store; one joined and left with the client's own launch and close; and where the client drew its frame,
 * in the screen's pixels.
 *
 * The replica client is shaped after the web build read on 2026-11-29:
 * - EmbeddedActivitiesStore keeps each channel's instances ({ applicationId, location: { id, kind, channel_id,
 *   guild_id }, userIds: Set }) from EMBEDDED_ACTIVITY_UPDATE_V2, and the ones this session is in.
 * - The launch function takes { channelId, applicationId, isStart, ... }, dispatches EMBEDDED_ACTIVITY_LAUNCH_START,
 *   and for a join in a voice channel it is not in CONNECTS TO VOICE first (handleVoiceConnect) before it posts the
 *   launch; it resolves true, or dispatches EMBEDDED_ACTIVITY_LAUNCH_FAIL and resolves false.
 * - The close function takes { location, applicationId, showFeedback } and dispatches EMBEDDED_ACTIVITY_CLOSE.
 * - A message list registers its channel for automatic acks when it mounts, as in hook-browse.test.ts.
 *
 * Timers run a thousand times faster than asked.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { markerName, stampMarkers } from '@dither-accounts/browser/markers';

const KEY = 'discord-hook-surface-test-key';
const UP = markerName(KEY, 'up');
const DOWN = markerName(KEY, 'down');
const HOOK = stampMarkers(readFileSync(process.env.HOOK_PATH ?? join(import.meta.dir, '../src/extension/hook.js'), 'utf8'), KEY);

const ME = '100000000000000001';
const ALICE = '400000000000000001';
const BOB = '400000000000000002';
const GUILD = '200000000000000001';
const TEXT = '300000000000000200';
const VOICE = '300000000000000400';
const OTHER_VOICE = '300000000000000500';
const DM = '600000000000000005';
const CHESS = '800000000000000001';
const POKER = '800000000000000002';
const MSG = '900000000000000123';
const WINDOW = 'DISCORD_MAIN';

type Instance = { applicationId: string; location: { id: string; kind: string; channel_id: string; guild_id?: string }; userIds: Set<string> };

function client(opts: { inVoice?: string | null; refuse?: string; neverOpens?: boolean; /** A build whose dispatcher takes no interceptors: acks cannot be held. */ noAckHold?: boolean } = {}) {
  const calls: any[] = [];
  const subs = new Map<string, Set<(a: any) => void>>();
  const interceptors: ((a: any) => boolean)[] = [];
  let selected: string | null = null;
  let voiceChannel: string | null = opts.inVoice ?? null;
  const loc = { origin: 'https://discord.com', href: 'https://discord.com/channels/@me', pathname: '/channels/@me', reload() {} };
  const channels: Record<string, any> = {
    [TEXT]: { id: TEXT, type: 0, guild_id: GUILD, name: 'general' },
    [VOICE]: { id: VOICE, type: 2, guild_id: GUILD, name: 'Voice' },
    [OTHER_VOICE]: { id: OTHER_VOICE, type: 2, guild_id: GUILD, name: 'Other voice' },
    [DM]: { id: DM, type: 1, recipients: [ALICE] },
  };
  const apps: Record<string, any> = { [CHESS]: { id: CHESS, name: 'Chess', icon: 'abc123' }, [POKER]: { id: POKER, name: 'Poker', icon: null } };
  const acked: Record<string, string | null> = { [TEXT]: '1', [DM]: '1', [VOICE]: '1' };
  const unread = new Set([TEXT, DM]);
  const autoAck = new Map<string, Set<string>>();
  /** Every channel's instances, and the ones this session is in (by application). */
  const byChannel = new Map<string, Instance[]>();
  const mine = new Map<string, Instance>();
  /** The frames in the page: where the client drew the app it is in. */
  const frames: { src: string; rect: { left: number; top: number; width: number; height: number } }[] = [];
  let frameAt = { left: 312, top: 48, width: 960, height: 600 };

  const maybeAck = (channel: string) => {
    if (selected === channel && autoAck.get(channel)?.size && unread.has(channel)) {
      acked[channel] = '999';
      unread.delete(channel);
      calls.push(['ack', channel]);
    }
  };
  const dispatcher: any = {
    _interceptors: interceptors,
    ...(opts.noAckHold ? {} : { addInterceptor: (f: (a: any) => boolean) => void interceptors.push(f) }),
    subscribe: (ev: string, fn: (a: any) => void) => void (subs.get(ev) ?? subs.set(ev, new Set()).get(ev)!).add(fn),
    unsubscribe: (ev: string, fn: (a: any) => void) => void subs.get(ev)?.delete(fn),
    isDispatching: () => false,
    dispatch(a: any) {
      calls.push(['dispatch', a.type, a.channelId ?? a.applicationId ?? null]);
      for (const f of interceptors) if (f(a)) return false;
      if (a.type === 'ENABLE_AUTOMATIC_ACK') {
        (autoAck.get(a.channelId) ?? autoAck.set(a.channelId, new Set()).get(a.channelId)!).add(a.windowId);
        maybeAck(a.channelId);
      }
      if (a.type === 'DISABLE_AUTOMATIC_ACK') autoAck.get(a.channelId)?.delete(a.windowId);
      // EmbeddedActivitiesStore's handlers.
      if (a.type === 'EMBEDDED_ACTIVITY_UPDATE_V2') {
        const i = a.instance;
        const channel = i.location.channel_id;
        const list = (byChannel.get(channel) ?? []).filter((x) => x.applicationId !== i.application_id);
        const users = (i.participants as { user_id: string }[]).map((p) => p.user_id);
        const inst: Instance = { applicationId: i.application_id, location: i.location, userIds: new Set(users) };
        if (users.length) list.push(inst);
        list.length ? byChannel.set(channel, list) : byChannel.delete(channel);
        if (users.includes(ME)) {
          mine.set(i.application_id, inst);
          frames.splice(0, frames.length, { src: `https://${i.application_id}.discordsays.com/?frame_id=f1&instance_id=i1&platform=desktop`, rect: frameAt });
        } else if (mine.get(i.application_id)?.location.id === i.location.id) {
          mine.delete(i.application_id);
          frames.length = 0;
        }
      }
      if (a.type === 'EMBEDDED_ACTIVITY_CLOSE') {
        mine.delete(a.applicationId);
        frames.length = 0;
      }
      for (const fn of subs.get(a.type) ?? []) fn(a);
    },
  };
  const location_ = (channel: string) => ({ id: `gc-${GUILD}-${channel}`, kind: 'gc', channel_id: channel, ...(channels[channel]?.guild_id ? { guild_id: GUILD } : {}) });
  /** The gateway says who is in an app in a channel now. */
  const gateway = (channel: string, application: string, users: string[]) =>
    dispatcher.dispatch({ type: 'EMBEDDED_ACTIVITY_UPDATE_V2', instance: { application_id: application, launch_id: 'L1', composite_instance_id: 'C1', location: location_(channel), participants: users.map((user_id) => ({ user_id, session_id: 's', nonce: null })) } });

  function transitionTo(path: string, _o?: unknown) {
    calls.push(['log', `transitionTo - Transitioning to ${path}`]);
    calls.push(['transitionTo', path]);
    if (opts.neverOpens) return;
    loc.pathname = path;
    const m = path.match(/^\/channels\/[^/]+\/(\d+)(?:\/(\d+))?$/);
    selected = m ? m[1] : null;
    if (!selected) return;
    const channel = selected;
    // The message list mounts and registers the channel for automatic acks.
    setTimeout(() => dispatcher.dispatch({ type: 'ENABLE_AUTOMATIC_ACK', channelId: channel, windowId: WINDOW }), 1);
  }

  // The client's own launch and close, under mangled names: found by the actions they dispatch.
  const activityActions = {
    su: async function (e: any) {
      const { channelId, applicationId, isStart } = e;
      calls.push(['launch', { channelId, applicationId, isStart }]);
      dispatcher.dispatch({ type: 'EMBEDDED_ACTIVITY_LAUNCH_START', applicationId, channelId });
      if ([1, 2, 3, 13].includes(channels[channelId]?.type) && voiceChannel !== channelId) {
        // handleVoiceConnect: the real client joins the call by itself here.
        calls.push(['voiceConnect', channelId]);
        voiceChannel = channelId;
      }
      if (opts.refuse) {
        dispatcher.dispatch({ type: 'EMBEDDED_ACTIVITY_LAUNCH_FAIL', applicationId, channelId, error: new Error(opts.refuse) });
        return false;
      }
      const now = [...(byChannel.get(channelId)?.find((x) => x.applicationId === applicationId)?.userIds ?? [])];
      gateway(channelId, applicationId, [...new Set([...now, ME])]);
      dispatcher.dispatch({ type: 'EMBEDDED_ACTIVITY_LAUNCH_SUCCESS', applicationId, channelId });
      return true;
    },
    _H: function (e: any) {
      const { location, applicationId, showFeedback = true } = e;
      calls.push(['close', { location, applicationId, showFeedback }]);
      dispatcher.dispatch({ type: 'EMBEDDED_ACTIVITY_CLOSE', applicationId, location });
      const channel = location.channel_id;
      const now = [...(byChannel.get(channel)?.find((x) => x.applicationId === applicationId)?.userIds ?? [])].filter((u) => u !== ME);
      gateway(channel, applicationId, now);
    },
    gk: function (mode: unknown) {
      dispatcher.dispatch({ type: 'EMBEDDED_ACTIVITY_SET_PANEL_MODE', activityPanelMode: mode });
    },
  };
  const store = (name: string, extra: Record<string, unknown>) => ({ getName: () => name, emitChange() {}, addChangeListener() {}, removeChangeListener() {}, ...extra });
  const modules = (_m: any, e: any) => {
    e.A = dispatcher;
    e.B = store('UserStore', { getCurrentUser: () => ({ id: ME, username: 'me' }), getUser: (id: string) => ({ id, username: `u${id.slice(-1)}` }) });
    e.C = store('ChannelStore', { getChannel: (id: string) => channels[id] ?? null, getMutablePrivateChannels: () => ({ [DM]: channels[DM] }) });
    e.D = store('GuildStore', { getGuilds: () => ({ [GUILD]: { id: GUILD, name: 'Rust' } }), getGuild: (id: string) => (id === GUILD ? { id: GUILD, name: 'Rust' } : null) });
    e.E = store('SelectedChannelStore', { getChannelId: () => selected, getVoiceChannelId: () => voiceChannel });
    e.F = store('MessageStore', { getMessages: () => ({ ready: true, loadingMore: false }) });
    e.G = store('ReadStateStore', {
      ackMessageId: (id: string) => acked[id] ?? null,
      getChannelIdsForWindowId: (w: string) => [...autoAck].filter(([, ws]) => ws.has(w)).map(([c]) => c),
      getAllReadStates: () => [],
    });
    e.H = store('WindowStore', { getFocusedWindowId: () => WINDOW, isFocused: () => true });
    e.I = { sendMessage() {}, editMessage() {}, fetchMessages: () => true };
    e.K = { EL() {}, JK() {}, MX() {}, PR() {}, xY: transitionTo };
    e.L = store('EmbeddedActivitiesStore', {
      getEmbeddedActivitiesByChannel: () => new Map(byChannel),
      getEmbeddedActivitiesForChannel: (id: string) => byChannel.get(id) ?? [],
      getSelfEmbeddedActivities: () => mine,
      getCurrentEmbeddedActivity: () => mine.values().next().value,
    });
    e.M = store('ApplicationStore', { getApplication: (id: string) => apps[id] });
    e.N = activityActions;
    e.O = store('AuthenticationStore', { getSessionId: () => 'session-1' });
    // The client's own voice button: it connects, and the gateway then says which voice server.
    e.P = {
      selectVoiceChannel(id: string | null) {
        calls.push(['selectVoiceChannel', id]);
        voiceChannel = id;
        if (id) setTimeout(() => dispatcher.dispatch({ type: 'VOICE_SERVER_UPDATE', guildId: GUILD, endpoint: 'voice.example:443', token: 't' }), 1);
      },
      disconnect() {
        voiceChannel = null;
      },
    };
  };
  return { /** Something of the client's own drawn over everything (a dialog), or null. */ over: null as object | null, calls, acked, unread, loc, modules, gateway, frames, mine, selected: () => selected, voiceChannel: () => voiceChannel, moveFrame: (r: typeof frameAt) => ((frameAt = r), frames.forEach((f) => (f.rect = r))), addFrame: (src: string, rect: typeof frameAt) => frames.push({ src, rect }) };
}

/** Each page made in a test, to stop its hook's timers when the test is over. */
const pages: (() => void)[] = [];
afterEach(() => {
  for (const stop of pages.splice(0)) stop();
});

function page(c: ReturnType<typeof client>) {
  const posted: any[] = [];
  const events = new EventTarget();
  const listeners: Record<string, ((e: any) => void)[]> = {};
  events.addEventListener(UP, (e: any) => {
    if (e.detail === null || e.detail === undefined) events.dispatchEvent(new CustomEvent(DOWN, { detail: null }));
    else posted.push(e.detail);
  });
  // A window of 1280 by 800 at the screen's corner, with 87 pixels of the browser's own bars above the page.
  const win: any = {
    innerWidth: 1280,
    innerHeight: 713,
    outerWidth: 1280,
    outerHeight: 800,
    screenX: 0,
    screenY: 0,
    devicePixelRatio: 1,
    screen: { width: 1280, height: 800 },
    GLOBAL_ENV: { ACTIVITY_APPLICATION_HOST: 'discordsays.com' },
    addEventListener: (type: string, fn: (e: any) => void) => {
      (listeners[type] ??= []).push(fn);
      events.addEventListener(type, fn);
    },
    dispatchEvent: (e: Event) => events.dispatchEvent(e),
    down: (payload: any) => events.dispatchEvent(new CustomEvent(DOWN, { detail: payload })),
  };
  const frameEls = new WeakMap<object, object>();
  const frameEl = (f: (typeof c.frames)[number]) => {
    if (!frameEls.has(f)) frameEls.set(f, { src: f.src, getBoundingClientRect: () => ({ ...f.rect, right: f.rect.left + f.rect.width, bottom: f.rect.top + f.rect.height }) });
    return frameEls.get(f)!;
  };
  const doc: any = {
    readyState: 'complete',
    addEventListener() {},
    querySelector: () => null,
    querySelectorAll: (sel: string) => (sel === 'iframe' ? c.frames.map(frameEl) : []),
    // What a click at this point would land on: the client's dialog when one is up, else the frame there.
    elementFromPoint: (x: number, y: number) => c.over ?? c.frames.filter((f) => x >= f.rect.left && y >= f.rect.top && x < f.rect.left + f.rect.width && y < f.rect.top + f.rect.height).map(frameEl)[0] ?? null,
    body: { innerText: '' },
  };
  const session = { getItem: () => null, setItem() {} };
  // The hook's timers, a thousand times faster, and none once the test is over: a hook left running would go on
  // polling at that speed for the rest of the run, and slow every test after it.
  const timers = new Set<ReturnType<typeof setTimeout>>();
  let over = false;
  const fast = (fn: () => void, ms?: number) => {
    if (over) return 0;
    const t = setTimeout(() => {
      timers.delete(t);
      if (!over) fn();
    }, Math.max(0, (ms ?? 0) / 1000));
    timers.add(t);
    return t;
  };
  pages.push(() => {
    over = true;
    for (const t of timers) clearTimeout(t);
    timers.clear();
  });
  new Function('window', 'document', 'location', 'navigator', 'sessionStorage', 'setTimeout', 'setInterval', 'clearInterval', 'clearTimeout', HOOK)(win, doc, c.loc, { webdriver: false }, session, fast, () => 0, () => {}, clearTimeout);
  const cache: Record<string, { exports: any }> = {};
  const T: any = (id: string) => cache[id]!.exports;
  T.c = cache;
  (win.webpackChunkdiscord_app = win.webpackChunkdiscord_app || []).push = function (this: any, chunkData: any) {
    const [, mods, run] = chunkData;
    for (const id in mods) {
      const m = (cache[id] = { exports: {} });
      mods[id](m, m.exports, T);
    }
    if (run) run(T);
  };
  win.webpackChunkdiscord_app.push([['700'], { client: c.modules }]);
  let n = 0;
  const cmd = async (command: unknown, tries = 400) => {
    const id = `c${n++}`;
    win.down({ t: 'cmd', id, cmd: command });
    for (let i = 0; i < tries; i++) {
      const r = posted.find((m) => m.t === 'reply' && m.id === id);
      if (r) return r;
      await Bun.sleep(5);
    }
    throw new Error(`no reply to ${JSON.stringify(command)}`);
  };
  const said = (event: string) => posted.filter((m) => m.t === 'dispatch' && m.event === event).map((m) => m.data);
  /** The next `event` the hook says that passes `test`, from `from` on in what it posted. */
  const next = async (event: string, test: (d: any) => boolean, from = 0) => {
    for (let i = 0; i < 400; i++) {
      const hit = posted.slice(from).find((m) => m.t === 'dispatch' && m.event === event && test(m.data));
      if (hit) return hit.data;
      await Bun.sleep(5);
    }
    throw new Error(`the hook never said ${event}: ${JSON.stringify(said(event))}`);
  };
  const input = (type = 'pointerdown') => (listeners[type] ?? []).forEach((fn) => fn({ isTrusted: true, type }));
  return { posted, cmd, said, next, input, win };
}

/** The channel's message list has mounted and asked for automatic acks (said before any interceptor sees it). */
async function mounted(c: ReturnType<typeof client>, channel: string) {
  for (let i = 0; i < 400; i++) {
    if (c.calls.some((x) => x[0] === 'dispatch' && x[1] === 'ENABLE_AUTOMATIC_ACK' && x[2] === channel)) return;
    await Bun.sleep(5);
  }
  throw new Error(`the message list of ${channel} never asked for automatic acks`);
}

async function ready(p: ReturnType<typeof page>) {
  for (let i = 0; i < 400 && !p.posted.some((m) => m.t === 'finders' && m.results.ActivityActions); i++) await Bun.sleep(5);
  return p.posted.filter((m) => m.t === 'finders').pop()?.results;
}

const channelSaid = (channel: string, apps: string[]) => (d: any) => d.channels.some((c: any) => c.channelId === channel && c.activities.map((a: any) => a.applicationId).join() === apps.join());

describe("hook.js's finders for activities", () => {
  test("finds the store, the apps' names and the launch module by the actions its functions dispatch", async () => {
    const p = page(client());
    expect(await ready(p)).toMatchObject({ EmbeddedActivitiesStore: true, ApplicationStore: true, ActivityActions: true, Router: true, SelectedChannelStore: true });
  });

  test('a module with only one of the two functions is not it', async () => {
    const c = client();
    const modules = c.modules;
    c.modules = (m: any, e: any) => {
      modules(m, e);
      delete e.N._H;
    };
    const p = page(c);
    for (let i = 0; i < 400 && !p.posted.some((m) => m.t === 'finders' && m.results.EmbeddedActivitiesStore); i++) await Bun.sleep(5);
    expect(p.posted.filter((m) => m.t === 'finders').pop()?.results).toMatchObject({ EmbeddedActivitiesStore: true, ActivityActions: false });
    expect((await p.cmd({ kind: 'activity', op: 'leave' })).ok).toBe(false);
  });
});

describe("hook.js says the apps running in channels", () => {
  test('each channel whose apps changed, with its whole list, names, icons and who is in them', async () => {
    const c = client();
    const p = page(c);
    await ready(p);
    c.gateway(VOICE, CHESS, [ALICE, BOB]);
    const d = await p.next('ACTIVITIES', channelSaid(VOICE, [CHESS]));
    expect(d.channels).toEqual([{ channelId: VOICE, activities: [{ applicationId: CHESS, name: 'Chess', icon: `https://cdn.discordapp.com/app-icons/${CHESS}/abc123.png?size=64`, userIds: [ALICE, BOB] }] }]);
    // The people in it are said as identities first, so the hub can name them.
    const at = p.posted.findIndex((m) => m.t === 'dispatch' && m.event === 'ACTIVITIES');
    const ids = p.posted.slice(0, at).filter((m) => m.t === 'identities').flatMap((m) => m.users.map((u: any) => u.id));
    expect(ids).toEqual(expect.arrayContaining([ALICE, BOB]));

    // A second app in the same channel: the whole list again, in a steady order. No icon: none said.
    const from = p.posted.length;
    c.gateway(VOICE, POKER, [BOB]);
    const d2 = await p.next('ACTIVITIES', channelSaid(VOICE, [CHESS, POKER]), from);
    expect(d2.channels[0].activities[1]).toEqual({ applicationId: POKER, name: 'Poker', userIds: [BOB] });
  });

  test('an app everyone left is said as gone, and nothing is said twice', async () => {
    const c = client();
    const p = page(c);
    await ready(p);
    c.gateway(TEXT, CHESS, [ALICE]);
    await p.next('ACTIVITIES', channelSaid(TEXT, [CHESS]));
    // The same people again: nothing new to say.
    const from = p.posted.length;
    c.gateway(TEXT, CHESS, [ALICE]);
    c.gateway(TEXT, CHESS, []);
    const d = await p.next('ACTIVITIES', channelSaid(TEXT, []), from);
    expect(d.channels).toEqual([{ channelId: TEXT, activities: [] }]);
    expect(p.said('ACTIVITIES').length).toBe(2);
  });

  test('activitySync says everything again from nothing', async () => {
    const c = client();
    const p = page(c);
    await ready(p);
    c.gateway(TEXT, CHESS, [ALICE]);
    await p.next('ACTIVITIES', channelSaid(TEXT, [CHESS]));
    const from = p.posted.length;
    expect((await p.cmd({ kind: 'activitySync' })).ok).toBe(true);
    // As all there are, so the adapter's side drops what ended while it was away.
    expect((await p.next('ACTIVITIES', channelSaid(TEXT, [CHESS]), from)).whole).toBe(true);
    // And where the client's own app is: none.
    expect((await p.next('ACTIVITY_SURFACE', () => true, from)).surface).toBeNull();
  });

  test('activitySync with nothing running says so: an empty whole list', async () => {
    const c = client();
    const p = page(c);
    await ready(p);
    expect((await p.cmd({ kind: 'activitySync' })).ok).toBe(true);
    const d = await p.next('ACTIVITIES', () => true);
    expect(d).toEqual({ channels: [], whole: true });
  });

  test('a change by itself is never said as whole', async () => {
    const c = client();
    const p = page(c);
    await ready(p);
    c.gateway(TEXT, CHESS, [ALICE]);
    expect((await p.next('ACTIVITIES', channelSaid(TEXT, [CHESS]))).whole).toBeUndefined();
  });
});

describe("hook.js joins and leaves an app with the client's own functions", () => {
  test('a join opens the channel, calls the launch as a join, and says where the frame is on the screen', async () => {
    const c = client();
    const p = page(c);
    await ready(p);
    c.gateway(TEXT, CHESS, [ALICE]);
    await p.next('ACTIVITIES', channelSaid(TEXT, [CHESS]));
    const r = await p.cmd({ kind: 'activity', op: 'join', channelId: TEXT, applicationId: CHESS });
    expect(r).toMatchObject({ ok: true, result: { joined: true } });
    expect(c.calls.filter((x) => x[0] === 'launch')).toEqual([['launch', { channelId: TEXT, applicationId: CHESS, isStart: false }]]);
    // The channel is the open one before the launch, so the client draws the app in its panel.
    const order = c.calls.map((x) => x[0]);
    expect(order.indexOf('transitionTo')).toBeGreaterThanOrEqual(0);
    expect(order.indexOf('transitionTo')).toBeLessThan(order.indexOf('launch'));
    expect(c.calls.find((x) => x[0] === 'transitionTo')![1]).toBe(`/channels/${GUILD}/${TEXT}`);
    // The frame's box in the page (312, 48), moved by the 87 pixels of browser above the page.
    const s = await p.next('ACTIVITY_SURFACE', (d) => !!d.surface?.rect);
    expect(s.surface).toEqual({ channelId: TEXT, applicationId: CHESS, name: 'Chess', icon: `https://cdn.discordapp.com/app-icons/${CHESS}/abc123.png?size=64`, rect: { x: 312, y: 135, width: 960, height: 600 }, screen: { width: 1280, height: 800 } });
    // The channel's list now has this account in it.
    await p.next('ACTIVITIES', (d) => d.channels.some((ch: any) => ch.channelId === TEXT && ch.activities[0]?.userIds.includes(ME)));
    await p.cmd({ kind: 'activity', op: 'leave' });
  });

  test('the frame moving is said again, cut to what the window shows; a frame from elsewhere is never it', async () => {
    const c = client();
    const p = page(c);
    await ready(p);
    c.gateway(TEXT, CHESS, [ALICE]);
    await p.next('ACTIVITIES', channelSaid(TEXT, [CHESS]));
    await p.cmd({ kind: 'activity', op: 'join', channelId: TEXT, applicationId: CHESS });
    await p.next('ACTIVITY_SURFACE', (d) => d.surface?.rect?.x === 312);
    // A bigger frame from another site (an embed, an ad) is not the app.
    c.addFrame('https://example.com/embed', { left: 0, top: 0, width: 1280, height: 713 });
    // The small floating one, partly past the window's right edge.
    c.moveFrame({ left: 1000, top: 500, width: 400, height: 225 });
    const s = await p.next('ACTIVITY_SURFACE', (d) => d.surface?.rect?.x === 1000);
    expect(s.surface.rect).toEqual({ x: 1000, y: 587, width: 280, height: 213 });
    // Out of sight altogether: no rect, but still in it.
    c.moveFrame({ left: 2000, top: 0, width: 400, height: 225 });
    const gone = await p.next('ACTIVITY_SURFACE', (d) => !!d.surface && !d.surface.rect);
    expect(gone.surface).toMatchObject({ channelId: TEXT, applicationId: CHESS });
    await p.cmd({ kind: 'activity', op: 'leave' });
  });

  test("a dialog of the client's own over the app is said, and said again once it is gone", async () => {
    const c = client();
    const p = page(c);
    await ready(p);
    c.gateway(TEXT, CHESS, [ALICE]);
    await p.next('ACTIVITIES', channelSaid(TEXT, [CHESS]));
    await p.cmd({ kind: 'activity', op: 'join', channelId: TEXT, applicationId: CHESS });
    const open = await p.next('ACTIVITY_SURFACE', (d) => !!d.surface?.rect);
    expect(open.surface.covered).toBeUndefined();
    // The dialog that asks to let the app see the account: over the frame, taking its clicks.
    c.over = { contains: () => false };
    const covered = await p.next('ACTIVITY_SURFACE', (d) => d.surface?.covered === true);
    expect(covered.surface.rect).toEqual(open.surface.rect);
    const from = p.posted.length;
    c.over = null;
    const clear = await p.next('ACTIVITY_SURFACE', (d) => !!d.surface?.rect && !d.surface.covered, from);
    expect(clear.surface.rect).toEqual(open.surface.rect);
    await p.cmd({ kind: 'activity', op: 'leave' });
  });

  test('what holds the frame, or is drawn inside it, does not cover it', async () => {
    const c = client();
    const p = page(c);
    await ready(p);
    c.gateway(TEXT, CHESS, [ALICE]);
    await p.next('ACTIVITIES', channelSaid(TEXT, [CHESS]));
    // A wrapper the frame is inside of (the client's panel, while the frame itself takes no clicks).
    c.over = { contains: () => true };
    await p.cmd({ kind: 'activity', op: 'join', channelId: TEXT, applicationId: CHESS });
    const s = await p.next('ACTIVITY_SURFACE', (d) => !!d.surface?.rect);
    expect(s.surface.covered).toBeUndefined();
    await p.cmd({ kind: 'activity', op: 'leave' });
  });

  test('a device pixel ratio above one is counted in', async () => {
    const c = client();
    const p = page(c);
    p.win.devicePixelRatio = 2;
    p.win.innerWidth = 640;
    p.win.innerHeight = 356;
    p.win.outerWidth = 640;
    p.win.outerHeight = 400;
    p.win.screen = { width: 640, height: 400 };
    await ready(p);
    c.moveFrame({ left: 100, top: 20, width: 480, height: 300 });
    c.gateway(TEXT, CHESS, [ALICE]);
    await p.next('ACTIVITIES', channelSaid(TEXT, [CHESS]));
    await p.cmd({ kind: 'activity', op: 'join', channelId: TEXT, applicationId: CHESS });
    const s = await p.next('ACTIVITY_SURFACE', (d) => !!d.surface?.rect);
    expect(s.surface.rect).toEqual({ x: 200, y: 128, width: 960, height: 600 });
    expect(s.surface.screen).toEqual({ width: 1280, height: 800 });
    await p.cmd({ kind: 'activity', op: 'leave' });
  });

  test('joining an app in an unread channel marks nothing read', async () => {
    const c = client();
    const p = page(c);
    await ready(p);
    c.gateway(TEXT, CHESS, [ALICE]);
    await p.next('ACTIVITIES', channelSaid(TEXT, [CHESS]));
    expect((await p.cmd({ kind: 'activity', op: 'join', channelId: TEXT, applicationId: CHESS })).ok).toBe(true);
    await mounted(c, TEXT);
    expect(c.calls.some((x) => x[0] === 'ack')).toBe(false);
    expect(c.unread.has(TEXT)).toBe(true);
    expect(c.acked[TEXT]).toBe('1');
    await p.cmd({ kind: 'activity', op: 'leave' });
  });

  test('in a direct message whose call the account is not in, the join is refused as in a voice channel', async () => {
    const c = client();
    const p = page(c);
    await ready(p);
    c.gateway(DM, CHESS, [ALICE]);
    await p.next('ACTIVITIES', channelSaid(DM, [CHESS]));
    const r = await p.cmd({ kind: 'activity', op: 'join', channelId: DM, applicationId: CHESS });
    expect(r.ok).toBe(false);
    expect(r.error).toContain('join the call there first');
    expect(c.calls.some((x) => x[0] === 'launch' || x[0] === 'voiceConnect' || x[0] === 'transitionTo')).toBe(false);
  });

  test('while a call is on elsewhere, an app in another channel is not joined: the window stays on the call', async () => {
    const c = client();
    const p = page(c);
    await ready(p);
    expect((await p.cmd({ kind: 'call', op: 'join', mode: 'direct', call: 'k1', channelId: VOICE })).ok).toBe(true);
    c.gateway(TEXT, CHESS, [ALICE]);
    await p.next('ACTIVITIES', channelSaid(TEXT, [CHESS]));
    const r = await p.cmd({ kind: 'activity', op: 'join', channelId: TEXT, applicationId: CHESS });
    expect(r.ok).toBe(false);
    expect(r.error).toContain('a call is on');
    expect(c.calls.some((x) => x[0] === 'launch' || x[0] === 'transitionTo')).toBe(false);
    // An app in the call's own channel is joined as before.
    c.gateway(VOICE, POKER, [ALICE]);
    await p.next('ACTIVITIES', channelSaid(VOICE, [POKER]));
    expect((await p.cmd({ kind: 'activity', op: 'join', channelId: VOICE, applicationId: POKER })).ok).toBe(true);
    await p.cmd({ kind: 'activity', op: 'leave' });
    await p.cmd({ kind: 'call', op: 'leave', call: 'k1' });
  });

  test("in a voice channel the account is not in, the join is refused: the client's own would join the call by itself", async () => {
    const c = client({ inVoice: OTHER_VOICE });
    const p = page(c);
    await ready(p);
    c.gateway(VOICE, CHESS, [ALICE]);
    await p.next('ACTIVITIES', channelSaid(VOICE, [CHESS]));
    const r = await p.cmd({ kind: 'activity', op: 'join', channelId: VOICE, applicationId: CHESS });
    expect(r.ok).toBe(false);
    expect(r.error).toContain('join the call there first');
    expect(c.calls.some((x) => x[0] === 'launch' || x[0] === 'voiceConnect')).toBe(false);
    expect(c.voiceChannel()).toBe(OTHER_VOICE);
  });

  test('in the voice channel the account is in, it joins, and never connects to voice again', async () => {
    const c = client({ inVoice: VOICE });
    const p = page(c);
    await ready(p);
    c.gateway(VOICE, CHESS, [ALICE]);
    await p.next('ACTIVITIES', channelSaid(VOICE, [CHESS]));
    const r = await p.cmd({ kind: 'activity', op: 'join', channelId: VOICE, applicationId: CHESS });
    expect(r.ok).toBe(true);
    expect(c.calls.some((x) => x[0] === 'voiceConnect')).toBe(false);
    expect(c.calls.find((x) => x[0] === 'transitionTo')![1]).toBe(`/channels/${GUILD}/${VOICE}`);
    await p.cmd({ kind: 'activity', op: 'leave' });
  });

  test('an app that is not running there, or a channel the client does not have, is refused before anything is called', async () => {
    const c = client();
    const p = page(c);
    await ready(p);
    c.gateway(TEXT, CHESS, [ALICE]);
    await p.next('ACTIVITIES', channelSaid(TEXT, [CHESS]));
    const a = await p.cmd({ kind: 'activity', op: 'join', channelId: TEXT, applicationId: POKER });
    expect(a).toMatchObject({ ok: false });
    expect(a.error).toContain('not running there');
    const b = await p.cmd({ kind: 'activity', op: 'join', channelId: '300000000000009999', applicationId: CHESS });
    expect(b.error).toContain('has not loaded this channel');
    const bad = await p.cmd({ kind: 'activity', op: 'join', channelId: 'x', applicationId: CHESS });
    expect(bad.error).toContain('which activity');
    expect(c.calls.some((x) => x[0] === 'launch' || x[0] === 'transitionTo')).toBe(false);
  });

  test("Discord's refusal comes back with its reason", async () => {
    const c = client({ refuse: 'Missing Permissions' });
    const p = page(c);
    await ready(p);
    c.gateway(TEXT, CHESS, [ALICE]);
    await p.next('ACTIVITIES', channelSaid(TEXT, [CHESS]));
    const r = await p.cmd({ kind: 'activity', op: 'join', channelId: TEXT, applicationId: CHESS });
    expect(r.ok).toBe(false);
    expect(r.error).toBe('Discord did not open it: Missing Permissions');
    // It was in no app before and is in none now: no surface was ever said.
    expect(p.said('ACTIVITY_SURFACE').filter((d) => d.surface)).toEqual([]);
  });

  test('joining the one it is already in opens its channel and launches nothing', async () => {
    const c = client();
    const p = page(c);
    await ready(p);
    c.gateway(TEXT, CHESS, [ALICE]);
    await p.next('ACTIVITIES', channelSaid(TEXT, [CHESS]));
    await p.cmd({ kind: 'activity', op: 'join', channelId: TEXT, applicationId: CHESS });
    const r = await p.cmd({ kind: 'activity', op: 'join', channelId: TEXT, applicationId: CHESS });
    expect(r).toMatchObject({ ok: true, result: { joined: true, already: true } });
    expect(c.calls.filter((x) => x[0] === 'launch').length).toBe(1);
    await p.cmd({ kind: 'activity', op: 'leave' });
  });

  test("a leave is the client's own close, without its feedback form; then no surface", async () => {
    const c = client();
    const p = page(c);
    await ready(p);
    c.gateway(TEXT, CHESS, [ALICE]);
    await p.next('ACTIVITIES', channelSaid(TEXT, [CHESS]));
    await p.cmd({ kind: 'activity', op: 'join', channelId: TEXT, applicationId: CHESS });
    await p.next('ACTIVITY_SURFACE', (d) => !!d.surface?.rect);
    const from = p.posted.length;
    const r = await p.cmd({ kind: 'activity', op: 'leave' });
    expect(r).toMatchObject({ ok: true, result: { left: true } });
    const close = c.calls.find((x) => x[0] === 'close')![1];
    expect(close).toMatchObject({ applicationId: CHESS, showFeedback: false, location: { channel_id: TEXT } });
    expect((await p.next('ACTIVITY_SURFACE', (d) => d.surface === null, from)).surface).toBeNull();
    // Leaving when in none is nothing.
    expect(await p.cmd({ kind: 'activity', op: 'leave' })).toMatchObject({ ok: true, result: { left: false } });
    expect(c.calls.filter((x) => x[0] === 'close').length).toBe(1);
  });

  test('joined in the live view by hand, the surface is said all the same', async () => {
    const c = client();
    const p = page(c);
    await ready(p);
    // The owner clicked Join in the client itself: the gateway says this account is in it.
    c.gateway(TEXT, CHESS, [ALICE, ME]);
    const s = await p.next('ACTIVITY_SURFACE', (d) => !!d.surface?.rect);
    expect(s.surface).toMatchObject({ channelId: TEXT, applicationId: CHESS, rect: { x: 312, y: 135, width: 960, height: 600 } });
    await p.cmd({ kind: 'activity', op: 'leave' });
  });
});

describe("hook.js shows a channel or a message in the client", () => {
  test('a channel opens by its path, a message by the path with its id, a DM under @me', async () => {
    const c = client();
    const p = page(c);
    await ready(p);
    expect(await p.cmd({ kind: 'reveal', channelId: TEXT })).toMatchObject({ ok: true, result: { path: `/channels/${GUILD}/${TEXT}`, held: true } });
    expect(c.selected()).toBe(TEXT);
    expect(await p.cmd({ kind: 'reveal', channelId: TEXT, messageId: MSG })).toMatchObject({ ok: true, result: { path: `/channels/${GUILD}/${TEXT}/${MSG}` } });
    expect(await p.cmd({ kind: 'reveal', channelId: DM })).toMatchObject({ ok: true, result: { path: `/channels/@me/${DM}` } });
    expect(c.calls.filter((x) => x[0] === 'transitionTo').map((x) => x[1])).toEqual([`/channels/${GUILD}/${TEXT}`, `/channels/${GUILD}/${TEXT}/${MSG}`, `/channels/@me/${DM}`]);
  });

  test('showing an unread channel marks nothing read', async () => {
    const c = client();
    const p = page(c);
    await ready(p);
    await p.cmd({ kind: 'reveal', channelId: TEXT });
    // Its message list has mounted and asked for automatic acks: that is when the client would have acked it.
    await mounted(c, TEXT);
    expect(c.calls.some((x) => x[0] === 'ack')).toBe(false);
    expect(c.unread.has(TEXT)).toBe(true);
    expect(c.acked[TEXT]).toBe('1');
    await p.cmd({ kind: 'reveal', channelId: DM });
    await mounted(c, DM);
    expect(c.calls.some((x) => x[0] === 'ack')).toBe(false);
    expect(c.unread.has(DM)).toBe(true);
  });

  test('a build whose acks cannot be held: it asks first and opens nothing; agreed, it opens and says they were not held', async () => {
    const c = client({ noAckHold: true });
    const p = page(c);
    await ready(p);
    const asked = await p.cmd({ kind: 'reveal', channelId: TEXT });
    expect(asked.ok).toBe(true);
    expect(asked.result.confirm).toContain('mark this channel read');
    expect(asked.result.path).toBeUndefined();
    expect(c.calls.some((x) => x[0] === 'transitionTo')).toBe(false);
    expect(c.unread.has(TEXT)).toBe(true);
    const shown = await p.cmd({ kind: 'reveal', channelId: TEXT, confirm: true });
    expect(shown).toMatchObject({ ok: true, result: { path: `/channels/${GUILD}/${TEXT}`, held: false } });
    expect(shown.result.confirm).toBeUndefined();
  });

  test('a voice channel the account is not in: it asks first and opens nothing; agreed, it opens; in that call, no question', async () => {
    const c = client();
    const p = page(c);
    await ready(p);
    const asked = await p.cmd({ kind: 'reveal', channelId: VOICE });
    expect(asked.ok).toBe(true);
    expect(asked.result.confirm).toContain('voice channel');
    expect(c.calls.some((x) => x[0] === 'transitionTo')).toBe(false);
    expect(await p.cmd({ kind: 'reveal', channelId: VOICE, confirm: true })).toMatchObject({ ok: true, result: { path: `/channels/${GUILD}/${VOICE}`, held: true } });

    const there = client({ inVoice: VOICE });
    const q = page(there);
    await ready(q);
    const r = await q.cmd({ kind: 'reveal', channelId: VOICE });
    expect(r).toMatchObject({ ok: true, result: { path: `/channels/${GUILD}/${VOICE}` } });
    expect(r.result.confirm).toBeUndefined();
  });

  test('while a call is on elsewhere nothing else is shown: the window stays on the call; its own channel is', async () => {
    const c = client();
    const p = page(c);
    await ready(p);
    expect((await p.cmd({ kind: 'call', op: 'join', mode: 'direct', call: 'k1', channelId: VOICE })).ok).toBe(true);
    const r = await p.cmd({ kind: 'reveal', channelId: TEXT });
    expect(r.ok).toBe(false);
    expect(r.error).toContain('a call is on');
    expect(c.calls.some((x) => x[0] === 'transitionTo')).toBe(false);
    expect(await p.cmd({ kind: 'reveal', channelId: VOICE })).toMatchObject({ ok: true, result: { path: `/channels/${GUILD}/${VOICE}` } });
    // The call over, it is shown as ever.
    await p.cmd({ kind: 'call', op: 'leave', call: 'k1' });
    expect(await p.cmd({ kind: 'reveal', channelId: TEXT })).toMatchObject({ ok: true, result: { path: `/channels/${GUILD}/${TEXT}` } });
  });

  test('reading like a person stays away while something is shown', async () => {
    const c = client();
    const p = page(c);
    await ready(p);
    await p.cmd({ kind: 'reveal', channelId: TEXT });
    const r = await p.cmd({ kind: 'browse', channelId: DM });
    expect(r.ok).toBe(true);
    expect(r.result.why).toBe('the live view is in use');
    expect(c.selected()).toBe(TEXT);
  });

  test('what is not a channel the client has, or not an id, is refused', async () => {
    const c = client();
    const p = page(c);
    await ready(p);
    expect((await p.cmd({ kind: 'reveal', channelId: '300000000000009999' })).error).toContain('has not loaded this channel');
    expect((await p.cmd({ kind: 'reveal', channelId: '../settings' })).error).toContain('what to show');
    expect((await p.cmd({ kind: 'reveal', channelId: TEXT, messageId: '1/../../x' })).error).toContain('what to show');
    expect(c.calls.some((x) => x[0] === 'transitionTo')).toBe(false);
  });

  test('a client that does not open it says so', async () => {
    const c = client({ neverOpens: true });
    const p = page(c);
    await ready(p);
    // The hook gives the client five seconds by the clock (its deadline is not one of the sped-up timers).
    const r = await p.cmd({ kind: 'reveal', channelId: TEXT }, 1600);
    expect(r.ok).toBe(false);
    expect(r.error).toContain('the channel did not open');
  }, 12_000);
});
