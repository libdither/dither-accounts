/**
 * hook.js against X's chat as the hook sees it, without a browser: a plain object standing in for `window`, the fake
 * server (test/fake-x.ts) answering over loopback, the fake Kotlin core (fake-page/dm-core.js) as its own module, and
 * in place of the embed's React a few lines that do what fake-page/embed.js does with it: the same components made
 * from the same graph, held in a fiber tree of the same shape (a context provider with the graph, function components
 * whose useMemo holds `{ component, cancellation }`), each commit told to React's DevTools hook before its effects
 * run, and, as the real UI, whatever is on screen reported as read (VisibleReadableItemsChanged) from an effect.
 * test/x-browser.test.ts runs the hook with the real React in a real Chromium.
 *
 * As on the fake x.com: leaving /i/chat unmounts the chat, and coming back mounts it anew (a new graph, a new root).
 *
 * The hook's timers run SPEED times faster than asked, and are kept by what was asked: a test can tell that the hook
 * set a conversation's close (a timer of KEEP_MS) or that it set none, without waiting it out.
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { markerName, stampMarkers } from '@dither-accounts/browser/markers';
import { type FakeX, SELF, startFakeX } from '../../../test/fake-x.ts';

const KEY = 'x-hook-test-marker-key';
const UP = markerName(KEY, 'up');
const DOWN = markerName(KEY, 'down');
const HOOK = stampMarkers(readFileSync(join(import.meta.dir, '../src/extension/hook.js'), 'utf8'), KEY);
const CORE = readFileSync(join(import.meta.dir, 'fake-page/dm-core.js'), 'utf8');
const SPEED = 200;
/** How long the hook keeps a conversation it opened before it closes it again (hook.js withConversation). */
export const KEEP_MS = 8000;

/** What each core module instance reaches the network through, by the module's own URL. */
const ENVS: Map<string, { fetch: typeof fetch; EventSource: unknown }> = ((globalThis as any)[Symbol.for('dither.x-hook-test')] ??= new Map());
const PROLOGUE = "const { fetch, EventSource } = globalThis[Symbol.for('dither.x-hook-test')].get(import.meta.url);\n";
let made = 0;

type Fiber = { tag: number; memoizedProps: any; memoizedState: any; updateQueue: null; child: Fiber | null; sibling: Fiber | null; return: Fiber | null };
/** A fiber as React keeps it: `memo` are its useMemo hooks, in order. */
function fiber(tag: number, props: unknown, memo: unknown[] = [], children: Fiber[] = []): Fiber {
  let state: unknown = null;
  for (const v of [...memo].reverse()) state = { memoizedState: [v, []], next: state };
  const f: Fiber = { tag, memoizedProps: props, memoizedState: state, updateQueue: null, child: children[0] ?? null, sibling: null, return: null };
  children.forEach((c, i) => {
    c.return = f;
    c.sibling = children[i + 1] ?? null;
  });
  return f;
}
const HOST_ROOT = 3;
const FUNCTION = 0;
const PROVIDER = 10;

export async function until<T>(f: () => T | undefined | null | false, ms: number, what: string): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = f();
    if (v) return v;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await Bun.sleep(5);
  }
}

export async function harness() {
  const fake: FakeX = await startFakeX();
  const dir = mkdtempSync(join(tmpdir(), 'x-hook-test-'));
  const coreFile = join(dir, `dm-core-T${++made}.js`);
  writeFileSync(coreFile, PROLOGUE + CORE);
  const coreUrl = pathToFileURL(coreFile).href;

  // ------------------------------------------------------------ the network
  let stopped = false;
  const never = () => new Promise<never>(() => {});
  const net = (path: string | URL | Request, init?: RequestInit) =>
    stopped ? never() : fetch(`${fake.url}${String(path)}`, { ...init, headers: { ...(init?.headers as Record<string, string> | undefined), cookie: 'auth_token=fake-session' } }).catch((e) => (stopped ? never() : Promise.reject(e)));
  const streams = new Set<AbortController>();
  /** As much of EventSource as the core uses: `onmessage` for each `data:` frame. */
  class Stream {
    onmessage: ((e: { data: string }) => void) | null = null;
    private ctl = new AbortController();
    constructor(path: string) {
      streams.add(this.ctl);
      void (async () => {
        const res = await fetch(`${fake.url}${path}`, { headers: { cookie: 'auth_token=fake-session' }, signal: this.ctl.signal });
        const dec = new TextDecoder();
        let buf = '';
        for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
          buf += dec.decode(chunk, { stream: true });
          for (let at = buf.indexOf('\n\n'); at >= 0; at = buf.indexOf('\n\n')) {
            const frame = buf.slice(0, at);
            buf = buf.slice(at + 2);
            if (frame.startsWith('data: ') && !stopped) this.onmessage?.({ data: frame.slice(6) });
          }
        }
      })().catch(() => {});
    }
    close() {
      this.ctl.abort();
    }
  }
  ENVS.set(coreUrl, { fetch: net as typeof fetch, EventSource: Stream });
  const mod = await import(coreUrl);
  // The embed knows its own imports (mangled names); the hook does not, and finds them otherwise.
  const core = { WebDmObjectGraph: mod.a, DmEvent: mod.b, ConversationListEvent: mod.d, KtList: mod.e };

  // ------------------------------------------------------------ the window
  const posted: any[] = [];
  const events = new EventTarget();
  events.addEventListener(UP, (e: any) => {
    if (e.detail === null || e.detail === undefined) events.dispatchEvent(new CustomEvent(DOWN, { detail: null }));
    else posted.push(e.detail);
  });
  const origin = 'https://x.com';
  const loaded: string[] = [];
  const loc = {
    origin,
    hostname: 'x.com',
    pathname: '/i/chat',
    href: `${origin}/i/chat`,
    /** A full load of an address: only recorded. */
    assign(path: string) {
      loaded.push(path);
    },
  };
  const hist = {
    state: null as unknown,
    pushState(state: unknown, _title: string, path: string) {
      this.state = state;
      loc.pathname = path;
      loc.href = origin + path;
    },
    replaceState(state: unknown, title: string, path: string) {
      this.pushState(state, title, path);
    },
  };
  const win: any = {
    addEventListener: (type: string, fn: (e: any) => void) => events.addEventListener(type, fn),
    dispatchEvent: (e: Event) => events.dispatchEvent(e),
  };
  const doc = { readyState: 'complete', cookie: `twid=u%3D${SELF.id}`, addEventListener() {}, querySelector: () => null, querySelectorAll: () => [], documentElement: { getAttribute: () => 'en' } };
  const perf = { setResourceTimingBufferSize() {}, getEntriesByType: () => [{ name: coreUrl }] };
  class NoObserver {
    observe() {}
  }
  class PopState extends Event {
    state: unknown;
    constructor(type: string, init?: { state?: unknown }) {
      super(type);
      this.state = init?.state;
    }
  }
  /** The hook's timers that have neither fired nor been cleared, by the delay it asked for. */
  const live = new Map<Timer, number>();
  /** Every delay the hook asked a timer for, in order. */
  const asked: number[] = [];
  const intervals: Timer[] = [];
  const st = (fn: () => void, ms = 0) => {
    asked.push(ms);
    const t: Timer = setTimeout(() => {
      live.delete(t);
      fn();
    }, ms / SPEED);
    live.set(t, ms);
    return t;
  };
  const ct = (t: Timer) => {
    clearTimeout(t);
    live.delete(t);
  };
  const si = (fn: () => void, ms: number) => {
    const t = setInterval(fn, Math.max(1, ms / SPEED));
    intervals.push(t);
    return t;
  };
  new Function('window', 'document', 'location', 'history', 'navigator', 'performance', 'PerformanceObserver', 'PopStateEvent', 'setTimeout', 'setInterval', 'clearTimeout', HOOK)(win, doc, loc, hist, { webdriver: false }, perf, NoObserver, PopState, st, si, ct);
  const devtools = () => win.__REACT_DEVTOOLS_GLOBAL_HOOK__;
  devtools().inject({ version: '19.3.1', rendererPackageName: 'react-dom' });

  // ------------------------------------------------------------ the chat, as the embed draws it
  const pathId = (id: string) => id.replaceAll(':', '-');
  type Pane = { conv: string; container: any; dm: any; sub: { cancel(): void }; reported: string };
  type Surface = { graph: any; list: any; pane: Pane | null; requests: any; route(): void; unmount(): void; dropPane(): void };
  let surface: Surface | null = null;
  const go = (path: string, replace?: boolean) => {
    hist[replace ? 'replaceState' : 'pushState'](hist.state, '', path);
    navigated();
  };

  function mount(): Surface {
    const graph = new core.WebDmObjectGraph(SELF.id);
    const root: { current: Fiber } = { current: fiber(HOST_ROOT, null) };
    let gone = false;
    const s: Surface = { graph, list: null, pane: null, requests: null, route, unmount, dropPane };
    s.list = graph.conversationListComponent({ onConversationClicked: (cid: { id: string }) => go(`/i/chat/${pathId(cid.id)}`), onLocalKeysMissing() {} }, { cancel() {} }, false);
    const listSub = s.list.state.subscribe(() => render());

    function convOfPath(seg: string): string {
      for (const id of graph.a2k_1.convs.keys()) if (id === seg || pathId(id) === seg) return id;
      return /^\d+-\d+$/.test(seg) ? seg.replace('-', ':') : seg;
    }
    function closePane() {
      const p = s.pane;
      if (!p) return;
      s.pane = null;
      p.sub.cancel();
      queueMicrotask(() => p.container.dispose());
    }
    function route() {
      const parts = loc.pathname.slice('/i/chat'.length).split('/').filter(Boolean);
      const onRequests = parts[0] === 'requests';
      if (onRequests) parts.shift();
      if (onRequests && !s.requests) s.requests = graph.messageRequestsComponent({ onConversationCtaActivated() {}, onLinkClicked() {}, onOtherClicked() {} }, { subscribe() {}, cancel() {} }, false);
      if (!onRequests) s.requests = null;
      const conv = parts.length ? convOfPath(decodeURIComponent(parts[0]!)) : null;
      if (s.pane && s.pane.conv !== conv) closePane();
      let shown = false;
      if (conv && !s.pane) {
        const container = graph.convComponentContainer(conv);
        const dm = container.dmComponent({ onFinished: () => go('/i/chat'), onNoLocalKeypair() {} }, { cancel() {} }, null, null);
        s.pane = { conv, container, dm, sub: dm.state.subscribe(() => render()), reported: '' };
        shown = true;
      }
      render();
      if (shown) s.pane?.dm.onEvent(core.DmEvent.UiShown);
    }
    function render() {
      if (gone) return;
      const p = s.pane;
      const left = s.requests ? fiber(FUNCTION, {}, [{ component: s.requests, cancel: {} }]) : fiber(FUNCTION, {}, [{ component: s.list, cancellation: {} }]);
      const right = p ? [fiber(FUNCTION, { convId: p.conv }, [p.container], [fiber(PROVIDER, { value: p.container }, [], [fiber(FUNCTION, {}, [{ component: p.dm, cancellation: {} }])])])] : [];
      root.current = fiber(HOST_ROOT, null, [], [fiber(PROVIDER, { value: graph }, [], [fiber(FUNCTION, {}, [], [left, ...right])])]);
      // React tells its DevTools hook of the commit, then runs the effects.
      devtools().onCommitFiberRoot(1, root);
      if (!p || s.pane !== p) return;
      // As the real UI: what is on screen counts as read.
      const seqs = p.dm.state.state.chatItems.items.asJsReadonlyArrayView().filter((i: object) => 'sequenceNumberForReadState' in i).map((i: any) => i.sequenceNumberForReadState);
      const last = seqs.length ? String(seqs[seqs.length - 1]) : '';
      if (last && last !== p.reported) {
        p.reported = last;
        p.dm.onEvent(new core.DmEvent.VisibleReadableItemsChanged(true, core.KtList.fromJsArray(seqs)));
      }
    }
    /** The open conversation's component thrown away and the tree committed without it; `route` makes a new one. */
    function dropPane() {
      closePane();
      render();
    }
    function unmount() {
      closePane();
      listSub.cancel();
      root.current = fiber(HOST_ROOT, null);
      devtools().onCommitFiberRoot(1, root);
      gone = true;
    }
    return s;
  }
  /** The host's router: the chat on /i/chat and under it, something else of X's anywhere else. */
  function navigated() {
    const onChat = loc.pathname === '/i/chat' || loc.pathname.startsWith('/i/chat/');
    if (!onChat) {
      surface?.unmount();
      surface = null;
    } else if (surface) surface.route();
    else {
      // The host loads the embed, which draws a moment later.
      queueMicrotask(() => {
        if (stopped || surface) return;
        surface = mount();
        surface.route();
      });
    }
  }
  events.addEventListener('popstate', () => navigated());
  navigated();

  // ------------------------------------------------------------ what a test does
  let seq = 0;
  /** A command to the hook, as the extension delivers it; resolves with its result, or rejects with its error. */
  function cmd<T = any>(c: Record<string, unknown>, ms = 20_000): Promise<T> {
    const id = `t${++seq}`;
    events.dispatchEvent(new CustomEvent(DOWN, { detail: { t: 'cmd', id, cmd: c } }));
    return until(() => posted.find((p) => p.t === 'reply' && p.id === id), ms, `the reply to ${String(c.kind)}`).then((r: any) => {
      if (!r.ok) throw new Error(r.error);
      return r.result as T;
    });
  }
  const all = (t: string) => posted.filter((p) => p.t === t);
  const last = (t: string) => all(t).at(-1);
  /** The hook has found the chat's objects and classes, and the inbox has loaded. */
  async function ready() {
    await until(() => {
      const t = last('selftest');
      const inbox = last('inbox');
      return t && t.hooks.inbox.ok && t.hooks.read.ok && t.hooks.send.ok && inbox && !inbox.loading && inbox.conversations.length >= 3;
    }, 15_000, 'the hook to find the chat');
  }
  function stop() {
    stopped = true;
    for (const t of live.keys()) clearTimeout(t);
    for (const t of intervals) clearInterval(t);
    for (const c of streams) c.abort();
    ENVS.delete(coreUrl);
    fake.stop();
    rmSync(dir, { recursive: true, force: true });
  }

  return {
    fake,
    posted,
    cmd,
    all,
    last,
    ready,
    stop,
    /** Where the window is. */
    path: () => loc.pathname,
    /** The conversation the chat shows, or null. */
    open: () => surface?.pane?.conv ?? null,
    /** Whether the chat is drawn at all (it is not on X's other pages). */
    chat: () => !!surface,
    /** Addresses the hook loaded in full (location.assign). */
    loaded,
    /** The delays of the hook's timers still to fire. */
    timers: () => [...live.values()],
    /** How many timers of this delay the hook has asked for so far. */
    asked: (ms: number) => asked.filter((x) => x === ms).length,
    /** Reads the server was sent, in order. */
    reads: () => fake.calls.filter((c) => c.op === 'read').map((c) => ({ conv: c.conv, seq: c.seq })),
    /** Someone in the live view clicks a conversation's row. */
    click(conv: string) {
      const row = surface!.list.state.state.previews.asJsReadonlyArrayView().find((p: any) => p.conversationId.id === conv);
      if (!row) throw new Error(`no row for ${conv}`);
      surface!.list.onEvent(new core.ConversationListEvent.RowClicked(row));
    },
    /** Someone in the live view presses the open conversation's back button. */
    back() {
      surface!.pane!.dm.onEvent(core.DmEvent.BackButtonClicked);
    },
    /**
     * The UI draws the open conversation anew without the address changing, as React does when a parent remounts:
     * `drop` commits the tree without its component, `again` makes a new one for the same address.
     */
    redraw: { drop: () => surface!.dropPane(), again: () => surface!.route() },
    /** Someone in the live view goes to another address of X's. */
    go,
  };
}
export type Harness = Awaited<ReturnType<typeof harness>>;
