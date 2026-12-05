/*
 * MAIN-world content script on x.com, at document_start. Signed in, x.com is X's own client, "responsive-web" (webpack,
 * React, Redux); signed out it is "x-web" (ES modules built by Vite and Rolldown). Either way its DMs are XChat, a Module
 * Federation "embed" whose logic is a Kotlin/JS core (@x-clients/dm-core, shared with X's phone apps) that keeps legacy
 * DMs and encrypted XChat conversations in one SQLite database (a worker on OPFS) and decrypts in the page. The embed's
 * own React (19) draws it into shadow roots. docs/x.md has what this was read from. The notifications and profiles
 * are read through responsive-web's own endpoints ("the feed", below).
 *
 * So this hooks where the client holds plaintext, as the Discord hook does, by other means:
 *
 *   - React's DevTools hook (__REACT_DEVTOOLS_GLOBAL_HOOK__), installed before React loads: both React copies (the
 *     host's and the embed's) register with it and report every commit. Fallback: React's own container keys
 *     (__reactContainer$…) on the page and in open shadow roots.
 *   - In the fiber trees, the Kotlin objects the UI holds: the object graph (WebDmObjectGraph), the inbox's
 *     conversation list component, the open conversation's DM component and its composer. Found by their Kotlin class
 *     names (Kotlin/JS keeps them as $metadata$.simpleName), or failing that by the names of what they export.
 *   - Kotlin's event classes (DmEvent, ChatComposerEvent, ConversationListEvent, with their subclasses as statics),
 *     from the dm-core module's exports: the chunk the page already loaded is imported again (the module map gives the
 *     same instance, no request). Fallback: the classes of the events the UI itself sends.
 *
 * Reading is subscribing to the components' state flows (`{ state, subscribe }`) and forwarding a whitelisted copy.
 * Commands are the events the UI sends for the same click: open a row, scroll to the top, type and press send, pick a
 * reaction, delete for everyone. It never makes a request itself, except reading a media file the page would show
 * (a blob it already has, or a twimg URL with the page's cookies, as an <img> would).
 *
 * Conversations this hook opens to read are "quiet": the UI's own read marking (VisibleReadableItemsChanged, sent for
 * whatever is on screen) is held back for them, so reading history does not mark anything read. markRead sends that
 * same event on purpose. `reveal` opens a conversation the same way and leaves it open, for whoever looks at the live
 * view ("shown in the client", below).
 *
 * Diagnostics (`diagnose`) give shapes only: Kotlin class names, key names, value types, counts. Never values.
 * It talks to content.js over the channel in main-world.js (put in below when the extension is copied), which also
 * keeps the DevTools hook's functions and the onEvent wrappers looking native or like what they wrap. Plain JS on
 * purpose (no build step).
 */
(() => {
  'use strict';
  /*@include main-world@*/
  /*@include command-watch@*/
  const HOOK_VERSION = 1;
  const settings = { testOrigin: null };

  const post = (payload) => cloak.send(payload); // a value that does not clone is dropped on the way
  const log = (level, msg) => post({ t: 'log', level, msg: String(msg).slice(0, 300) });
  // Each command's `got`, page.state and a command still open after 20 s (packages/browser's command-watch.js).
  const watch = commandWatch({ post, log });
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const human = (lo, hi) => lo + Math.floor(Math.random() * (hi - lo));

  // ------------------------------------------------------------------ counters
  // Numbers only: what the self-test and the diagnostics report.
  const counts = { commits: 0, scans: 0, fibers: 0, readsHeld: 0, readsSent: 0, modulesScanned: 0, events: 0, dropped: {} };
  const drop = (kind) => {
    counts.dropped[kind] = (counts.dropped[kind] || 0) + 1;
  };

  // --------------------------------------------------------------- hook points
  // Each is found or missing, and how it was found. Names are stable: the extractor's status shows them.
  const HOOKS = ['react', 'graph', 'classes', 'inbox', 'open', 'history', 'read', 'quietReads', 'send', 'reply', 'edit', 'unsend', 'reactions', 'attach', 'self', 'requests', 'answer', 'openDirect', 'createGroup', 'addMembers', 'groupInfo', 'typing', 'forward'];
  const hooks = {};
  for (const n of HOOKS) hooks[n] = { ok: false, via: null };
  // Checked only once a conversation is open (its component, its composer): pending until then, not missing.
  hooks.quietReads.via = 'pending';
  hooks.attach.via = 'pending';
  let reportTimer = null;
  function mark(name, ok, via) {
    const h = hooks[name];
    if (!h || (h.ok === ok && h.via === (ok ? via : null))) return;
    h.ok = ok;
    h.via = ok ? via : null;
    if (!reportTimer) reportTimer = setTimeout(reportSelfTest, 250);
  }
  function selfTest() {
    const out = {};
    for (const n of Object.keys(hooks)) out[n] = { ok: hooks[n].ok, via: hooks[n].via };
    return {
      version: HOOK_VERSION,
      hooks: out,
      counts: {
        renderers: renderers.length,
        roots: rootCount(),
        modules: chunkUrls.size,
        modulesScanned: counts.modulesScanned,
        conversationsOpen: dms.size,
        readsHeld: counts.readsHeld,
        dropped: Object.assign({}, counts.dropped),
      },
    };
  }
  function reportSelfTest() {
    reportTimer = null;
    post({ t: 'selftest', ...selfTest() });
  }

  // ------------------------------------------------------------- value helpers
  const fn = (v) => typeof v === 'function';
  function get(o, k) {
    try {
      return o == null ? undefined : o[k];
    } catch (e) {
      return undefined;
    }
  }
  function first(o, keys) {
    for (const k of keys) {
      const v = get(o, k);
      if (v !== undefined && v !== null) return v;
    }
    return null;
  }
  /** The Kotlin class name of an object (Kotlin/JS keeps $metadata$.simpleName in production builds). */
  function kname(o) {
    try {
      const m = o && typeof o === 'object' && o.constructor && o.constructor.$metadata$;
      return m && typeof m.simpleName === 'string' ? m.simpleName : null;
    } catch (e) {
      return null;
    }
  }
  const kclassName = (f) => {
    try {
      return (f && f.$metadata$ && f.$metadata$.simpleName) || null;
    } catch (e) {
      return null;
    }
  };
  /** Kotlin class names up the prototype chain: an event's own class, then its sealed parent. */
  function knames(o) {
    const out = [];
    try {
      let p = Object.getPrototypeOf(o);
      for (let i = 0; p && p !== Object.prototype && i < 6; i++) {
        const n = kclassName(p.constructor);
        if (n) out.push(n);
        p = Object.getPrototypeOf(p);
      }
    } catch (e) {}
    return out;
  }
  /** A Kotlin StateFlow as the embed exports it: `{ state, subscribe(cb) -> { cancel() } }`. */
  const isFlow = (x) => !!x && typeof x === 'object' && fn(get(x, 'subscribe')) && 'state' in x;
  const valueOf = (x) => (isFlow(x) ? get(x, 'state') : x);
  /** Kotlin lists, sets, arrays and iterables as an array. */
  function arr(x) {
    if (x == null || typeof x === 'string') return [];
    if (Array.isArray(x)) return x;
    for (const m of ['asJsReadonlyArrayView', 'asJsReadonlySetView']) {
      try {
        if (fn(x[m])) return Array.from(x[m]());
      } catch (e) {}
    }
    try {
      if (fn(x.toArray)) {
        const a = x.toArray();
        if (Array.isArray(a)) return a;
      }
    } catch (e) {}
    try {
      if (fn(x[Symbol.iterator])) return Array.from(x);
    } catch (e) {}
    return [];
  }
  function entries(x) {
    if (!x || typeof x !== 'object') return [];
    try {
      if (fn(x.asJsReadonlyMapView)) return Array.from(x.asJsReadonlyMapView().entries());
    } catch (e) {}
    try {
      if (x instanceof Map) return Array.from(x.entries());
    } catch (e) {}
    return [];
  }
  /** An id from whatever holds it: a string, a number or bigint, or a Kotlin value class (`id`, `str`, `userIdString`, …). */
  function idOf(v, depth) {
    depth = depth || 0;
    if (v == null) return null;
    if (typeof v === 'string') return v.trim() ? v : null;
    if (typeof v === 'number') return Number.isFinite(v) ? String(v) : null;
    if (typeof v === 'bigint') return String(v);
    if (typeof v !== 'object' || depth > 3) return null;
    for (const k of ['id', 'str', 'value', 'userIdString', 'idString', 'stringValue', 'conversationId', 'convId', 'rawValue']) {
      const r = idOf(get(v, k), depth + 1);
      if (r) return r;
    }
    return null;
  }
  const seqOf = (v) => (typeof v === 'bigint' || typeof v === 'number' ? String(v) : idOf(v));
  /** Milliseconds since the epoch from a number (s, ms or µs), a bigint, a Date, an ISO string or a Kotlin Instant. */
  function msOf(v, depth) {
    depth = depth || 0;
    if (v == null) return null;
    if (typeof v === 'bigint') return msOf(Number(v));
    if (typeof v === 'number') {
      if (!Number.isFinite(v) || v <= 0) return null;
      return Math.round(v > 1e14 ? v / 1000 : v > 1e11 ? v : v * 1000);
    }
    if (typeof v === 'string') {
      if (/^\d+$/.test(v)) return msOf(Number(v));
      const t = Date.parse(v);
      return Number.isFinite(t) ? t : null;
    }
    if (v instanceof Date) return v.getTime();
    if (typeof v !== 'object' || depth > 2) return null;
    try {
      if (fn(v.toEpochMilliseconds)) return msOf(Number(v.toEpochMilliseconds()));
    } catch (e) {}
    const s = get(v, 'epochSeconds');
    if (s != null) return Number(s) * 1000 + Math.floor(Number(get(v, 'nanosecondsOfSecond') || 0) / 1e6);
    const w = get(v, 'inWholeMilliseconds');
    if (w != null) return msOf(Number(w));
    for (const k of ['instant', 'value', 'timestamp', 'timestampValue', 'millis']) {
      const r = msOf(get(v, k), depth + 1);
      if (r) return r;
    }
    return null;
  }
  const strOf = (v) => (typeof v === 'string' ? v : v && typeof v === 'object' && typeof get(v, 'text') === 'string' ? get(v, 'text') : null);
  const boolOf = (v) => (typeof v === 'boolean' ? v : null);
  const numOf = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : typeof v === 'bigint' ? Number(v) : null);
  const enumName = (v) => (v && typeof v === 'object' && typeof get(v, 'name') === 'string' ? get(v, 'name') : typeof v === 'string' ? v : null);
  /**
   * Which case of a Kotlin enum or sealed class a value is, by name. X writes some states as enums (their entry's
   * `name`) and others as sealed classes of objects (the composer's `rightButton` is a `RightButtonState`:
   * `SendActive`, `SendInactive`, `VoiceButton`), and has moved one to the other between builds: either way the name
   * is the same word.
   */
  const stateName = (v) => enumName(v) || (v && typeof v === 'object' ? kname(v) : null);
  /**
   * A length of time in ms: a number or bigint (ms), a Kotlin Long (its valueOf), or a Kotlin Duration, whose only
   * unminified face is its text ("15.085s", "1m 30s", "2h 3m", "500ms").
   */
  function durOf(v) {
    if (v == null || typeof v === 'boolean') return null;
    if (typeof v === 'number') return Number.isFinite(v) && v >= 0 ? Math.round(v) : null;
    if (typeof v === 'bigint') return Number(v);
    if (typeof v !== 'object') return null;
    const w = get(v, 'inWholeMilliseconds');
    if (w != null && Number.isFinite(Number(w))) return Math.round(Number(w));
    let text = '';
    try {
      text = String(v);
    } catch (e) {}
    if (/^\d+(\.\d+)?$/.test(text)) return Math.round(Number(text));
    if (!/^(\d+(\.\d+)?(d|h|m|s|ms|us|ns)\s?)+$/.test(text) || text.length > 60) return null;
    const unit = { d: 86_400_000, h: 3_600_000, m: 60_000, s: 1000, ms: 1, us: 0.001, ns: 0.000001 };
    let ms = 0;
    for (const m of text.matchAll(/(\d+(?:\.\d+)?)(ms|us|ns|d|h|m|s)/g)) ms += Number(m[1]) * unit[m[2]];
    return Math.round(ms);
  }
  const urlOf = (v) => {
    const s = typeof v === 'string' ? v : idOf(v);
    return s && /^(https?:|blob:|data:)/.test(s) ? s : null;
  };

  // ------------------------------------------------------------------- React
  // Both React copies (x-web's and the XChat embed's) call inject() when react-dom loads and onCommitFiberRoot after
  // every commit, the way the React DevTools extension is told. A hook that is already there is wrapped, not replaced.
  const renderers = [];
  const devtoolsRoots = new Set();
  let scanSoon = null;
  function onCommit(root) {
    counts.commits++;
    if (root && root.current) devtoolsRoots.add(root);
    // A conversation we are opening quietly: find its component before React's effects run (they mark reads).
    if (pendingQuiet.size) {
      try {
        scanRoot(root, new WeakSet(), null);
      } catch (e) {}
    }
    if (!scanSoon) scanSoon = setTimeout(() => ((scanSoon = null), scan()), 1000);
  }
  function installDevtools() {
    const existing = window.__REACT_DEVTOOLS_GLOBAL_HOOK__;
    if (existing && typeof existing === 'object') {
      const inject = existing.inject;
      const commit = existing.onCommitFiberRoot;
      // Each reads like the one it wraps (or like a native, where there was none).
      const like = (orig, name, length, body) => (fn(orig) ? cloak.wrap(orig, body) : cloak.native({ [name]: (...a) => body(undefined, a) }[name], name, length));
      existing.inject = like(inject, 'inject', 1, (self, args) => {
        const r = args[0];
        renderers.push({ version: String((r && r.version) || ''), pkg: String((r && r.rendererPackageName) || '') });
        mark('react', true, 'devtools');
        return fn(inject) ? cloak.apply(inject, self, args) : renderers.length;
      });
      existing.onCommitFiberRoot = like(commit, 'onCommitFiberRoot', 2, (self, args) => {
        onCommit(args[1]);
        return fn(commit) ? cloak.apply(commit, self, args) : undefined;
      });
      return;
    }
    let next = 1;
    const hook = {
      supportsFiber: true,
      isDisabled: false,
      renderers: new Map(),
      inject(r) {
        const id = next++;
        this.renderers.set(id, r);
        renderers.push({ version: String((r && r.version) || ''), pkg: String((r && r.rendererPackageName) || '') });
        mark('react', true, 'devtools');
        return id;
      },
      onCommitFiberRoot(_id, root) {
        onCommit(root);
      },
      onCommitFiberUnmount() {},
      onPostCommitFiberRoot() {},
      onScheduleFiberRoot() {},
      setStrictMode() {},
      checkDCE() {},
    };
    // Its functions read like natives: methods (no prototype), each with its name and length.
    for (const k of Object.keys(hook)) if (typeof hook[k] === 'function') cloak.native(hook[k], k, hook[k].length);
    try {
      Object.defineProperty(window, '__REACT_DEVTOOLS_GLOBAL_HOOK__', { value: hook, configurable: true, writable: true, enumerable: false });
    } catch (e) {
      log('warn', 'could not install the React DevTools hook');
    }
  }

  /** Fallback: React's container keys on the page and in open shadow roots (the embed draws into shadow roots). */
  let lastDomRootsAt = 0;
  const domRootSet = new Set();
  function domRoots() {
    if (Date.now() - lastDomRootsAt < 10_000) return domRootSet;
    lastDomRootsAt = Date.now();
    domRootSet.clear();
    let seen = 0;
    const visit = (root) => {
      let els;
      try {
        els = root.querySelectorAll('*');
      } catch (e) {
        return;
      }
      for (const el of els) {
        if (++seen > 60_000) return;
        if (el.shadowRoot) visit(el.shadowRoot);
        let keys;
        try {
          keys = Object.keys(el);
        } catch (e) {
          continue;
        }
        for (const k of keys) {
          if (!k.startsWith('__reactContainer$')) continue;
          const f = el[k];
          const fr = f && f.stateNode;
          if (fr && fr.current) domRootSet.add(fr);
        }
      }
    };
    visit(document);
    if (domRootSet.size && !hooks.react.ok) mark('react', true, 'dom');
    return domRootSet;
  }
  function allRoots() {
    const out = new Set(devtoolsRoots);
    if (!out.size || !found.graph) for (const r of domRoots()) out.add(r);
    return out;
  }
  const rootCount = () => allRoots().size;

  /** Every fiber under a root, depth first, at most `max`. */
  function* walk(root, max) {
    const start = root && root.current;
    let node = start;
    let n = 0;
    while (node && n < max) {
      yield node;
      n++;
      if (node.child) {
        node = node.child;
        continue;
      }
      while (node && !node.sibling) {
        node = node.return;
        if (!node || node === start) return;
      }
      node = node && node.sibling;
    }
  }
  const CONTEXT = Symbol.for('react.context');
  const PROVIDER = Symbol.for('react.provider');
  /** The objects a fiber holds: a context provider's value, props, hook states, useMemo results, compiler caches. */
  function* held(f) {
    const p = f.memoizedProps;
    if (p && typeof p === 'object') {
      const t = f.type;
      if ('value' in p && (f.tag === 10 || (t && (t.$$typeof === CONTEXT || t.$$typeof === PROVIDER)))) yield ['provider', p.value];
      for (const k in p) {
        if (k === 'children' || k === 'value') continue;
        const v = p[k];
        if (v && typeof v === 'object') yield ['prop', v];
      }
    }
    if (f.tag === 0 || f.tag === 11 || f.tag === 15) {
      let h = f.memoizedState;
      for (let i = 0; h && typeof h === 'object' && i < 80; i++, h = h.next) {
        const s = h.memoizedState;
        if (!s || typeof s !== 'object') continue;
        if (Array.isArray(s)) {
          if (s.length === 2 && (Array.isArray(s[1]) || s[1] === null)) {
            yield ['memo', s[0]];
            if (s[0] && typeof s[0] === 'object' && 'component' in s[0]) yield ['memo', s[0].component];
          }
          continue;
        }
        yield ['state', s];
        if ('component' in s) yield ['state', s.component];
        if ('current' in s && s.current && typeof s.current === 'object') yield ['ref', s.current];
      }
      const cache = f.updateQueue && f.updateQueue.memoCache;
      const data = cache && cache.data;
      if (Array.isArray(data)) for (const block of data) if (Array.isArray(block)) for (const v of block) if (v && typeof v === 'object') yield ['cache', v];
    }
  }

  // ------------------------------------------------------------ what it finds
  const found = { graph: null, list: null, listVia: null, requestsUi: null };
  /** Open conversations: conversation id → { dm, via, sub, raw } */
  const dms = new Map();
  let pinComponent = null;
  const providerKinds = new Map();

  function setGraph(g, via) {
    if (found.graph === g) return;
    found.graph = g;
    mark('graph', true, via);
    log('info', `graph found by ${via}`);
    findSelf();
    void findClasses();
  }

  /** What one fiber value is, if it is one of ours: true when it is. */
  function classify(v, where, seen) {
    if (!v || typeof v !== 'object') return false;
    feedOffer(v, where);
    const n = kname(v);
    if (where === 'provider') providerKinds.set(n || 'plain', (providerKinds.get(n || 'plain') || 0) + 1);
    if (n === 'WebDmObjectGraph' || (fn(get(v, 'conversationListComponent')) && fn(get(v, 'convComponentContainer')))) {
      if (!found.graph) setGraph(v, n === 'WebDmObjectGraph' ? 'name' : 'shape');
      return true;
    }
    if (n === 'DefaultConversationListComponent' || (isFlow(get(v, 'state')) && fn(get(v, 'onEvent')) && 'inboxCategoryDropdownComponent' in v)) {
      if (seen) seen.lists.push([v, n === 'DefaultConversationListComponent' ? 'name' : 'shape']);
      return true;
    }
    if (n === 'DefaultDmComponent' || (isFlow(get(v, 'state')) && fn(get(v, 'onEvent')) && get(v, 'composer') && fn(get(v, 'messageActions')))) {
      addDm(v, n === 'DefaultDmComponent' ? 'name' : 'shape');
      if (seen) seen.dms.add(v);
      return true;
    }
    if (n && /PinEntryComponent$/.test(n)) {
      pinComponent = v;
      return true;
    }
    // The Requests page's component (the requests hook's fallback): by name, or a state with tabs and previews.
    if (n === 'DefaultMessageRequestsComponent' || (isFlow(get(v, 'state')) && fn(get(v, 'onEvent')) && hasField(valueOf(get(v, 'state')) || {}, 'selectedTab') && hasField(valueOf(get(v, 'state')) || {}, 'confirmBlockConvId'))) {
      if (v !== requestsComp) found.requestsUi = v;
      return true;
    }
    return false;
  }

  // Roots where something of ours was found are scanned every time; the others (x-web's own, large) at most every
  // 30 s, or when nothing has been found yet.
  const hotRoots = new WeakSet();
  let lastFullScan = 0;
  let scanning = false;
  function scan() {
    if (scanning) return;
    scanning = true;
    counts.scans++;
    const before = new Set(dms.keys());
    const seen = { lists: [], dms: new Set() };
    providerKinds.clear();
    pinComponent = null;
    let fibers = 0;
    const full = !found.graph || Date.now() - lastFullScan > 30_000;
    if (full) lastFullScan = Date.now();
    try {
      const visited = new WeakSet();
      for (const root of allRoots()) if (full || hotRoots.has(root)) fibers += scanRoot(root, visited, seen);
    } finally {
      scanning = false;
    }
    counts.fibers = fibers;
    // The inbox's list component: the one already followed while it is still there (the drawer and the chat page may
    // each have one), else the first found.
    if (seen.lists.length && !seen.lists.some(([l]) => l === found.list)) setList(seen.lists[0][0], seen.lists[0][1]);
    const seenDms = seen.dms;
    // The composer's file input exists only while a conversation is open: look for it then.
    if (dms.size && !hooks.attach.ok && composerFileInput()) mark('attach', true, 'input');
    // Components the UI dropped (a conversation closed): stop following them.
    for (const id of before) {
      const e = dms.get(id);
      if (e && !seenDms.has(e.dm)) {
        try {
          e.sub && e.sub.cancel();
        } catch (err) {}
        dms.delete(id);
        post({ t: 'closed', conv: id });
      }
    }
    // Someone in the live view closed what reveal had put there, or went elsewhere (the hook's own closing forgets it
    // first): it is no longer ours, and if they open it again its read marks are theirs. Only once the page has left
    // its address too: a component missing while the page is still on the conversation is the UI drawing it anew, or
    // a scan that did not reach it, and what it marks read when it is found again is still held.
    if (shown && !dms.has(shown) && !atConversation(shown)) {
      const id = shown;
      shown = null;
      if (openedByUs === id) openedByUs = null;
      quiet.delete(id);
      pendingQuiet.delete(id);
    }
    pageCheck();
  }
  function scanRoot(root, visited, seen) {
    let n = 0;
    let hit = false;
    for (const f of walk(root, 80_000)) {
      n++;
      try {
        for (const [where, v] of held(f)) {
          if (!v || typeof v !== 'object' || visited.has(v)) continue;
          visited.add(v);
          if (classify(v, where, seen)) hit = true;
        }
      } catch (e) {
        /* a fiber whose values throw: skipped */
      }
    }
    if (hit) hotRoots.add(root);
    return n;
  }

  // ---------------------------------------------------------------- the inbox
  let listSub = null;
  let inboxTimer = null;
  let lastInbox = '';
  /** Conversation id → the Kotlin preview object, for RowClicked. */
  const previewObjects = new Map();
  function setList(v, via) {
    if (found.list === v) return;
    try {
      listSub && listSub.cancel();
    } catch (e) {}
    found.list = v;
    found.listVia = via;
    mark('inbox', true, via);
    learnFromComponent(v, 'ConversationListEvent');
    const flow = get(v, 'state');
    try {
      listSub = flow.subscribe(() => inboxSoon());
    } catch (e) {
      listSub = null;
      log('warn', 'could not follow the inbox state');
    }
    inboxSoon();
  }
  function inboxSoon() {
    clearTimeout(inboxTimer);
    inboxTimer = setTimeout(emitInbox, 400);
  }
  /** Like scrolling to the end of the list: more conversations, a page at a time, up to INBOX_MAX, every few seconds. */
  const INBOX_MAX = 100;
  let moreAt = 0;
  let moreTries = 0;
  let moreCount = -1;
  function loadMore(st, count) {
    const L = K.ConversationListEvent;
    if (!L || !get(st, 'hasMoreItemsInfo') || count >= INBOX_MAX || get(st, 'isLoadingConversations')) return;
    if (Date.now() - moreAt < human(3000, 6000)) return;
    if (count === moreCount && ++moreTries > 2) return;
    if (count !== moreCount) moreTries = 0;
    moreCount = count;
    let ev = null;
    try {
      ev = get(L, 'ScrolledToBottomOfConversations');
    } catch (e) {}
    if (!ev || typeof ev !== 'object') return;
    moreAt = Date.now();
    try {
      get(found.list, 'onEvent').call(found.list, ev);
    } catch (e) {}
  }
  function emitInbox(force) {
    if (!found.list) return null;
    const st = valueOf(get(found.list, 'state'));
    if (!st) return null;
    const raw = inboxRaw(st);
    loadMore(st, raw.conversations.length);
    const key = JSON.stringify(raw);
    if (key !== lastInbox || force) {
      lastInbox = key;
      post({ t: 'inbox', ...raw });
    }
    requestsCheck(st);
    return raw;
  }
  function inboxRaw(st) {
    const list = arr(first(st, ['previews', 'previewItems']));
    const conversations = [];
    previewObjects.clear();
    for (const p of list.slice(0, 500)) {
      const c = convRaw(p);
      if (c) conversations.push(c);
      else drop('conversation');
    }
    const typing = [];
    for (const [k, v] of entries(get(st, 'typingIndicatorsByConversation'))) {
      const conv = idOf(k);
      if (!conv) continue;
      const who = arr(v).map((u) => idOf(first(u, ['userId', 'id', 'senderId', 'user']))).filter(Boolean);
      typing.push({ conv, users: who.length ? who : idOf(first(v, ['userId', 'senderId'])) ? [idOf(first(v, ['userId', 'senderId']))] : [] });
    }
    return {
      conversations,
      typing,
      loading: !!get(st, 'isLoadingConversations') || !!get(st, 'isInitializing'),
      loadedFromDb: boolOf(get(st, 'hasLoadedConversationsFromDb')),
      keysChecked: boolOf(get(st, 'hasCheckedKeypairsFromDb')),
      more: !!get(st, 'hasMoreItemsInfo'),
      failed: !!get(st, 'pullFailureReason'),
    };
  }
  /** Whether a conversation id names a group: its Kotlin class (Group / OneOnOne), else the id's form. */
  function groupOf(idObj, id) {
    const n = kname(idObj);
    if (n && /group/i.test(n)) return true;
    if (n && /one ?on ?one|direct/i.test(n)) return false;
    if (/^\d+-\d+$/.test(id)) return false;
    if (/^g\d+/.test(id)) return true;
    return null;
  }
  /** Users found inside an object, by their shape (a screen name next to an id), at most `max`, a few levels deep. */
  function usersIn(o, max) {
    const out = new Map();
    const seen = new WeakSet();
    const visit = (v, depth) => {
      if (!v || typeof v !== 'object' || seen.has(v) || out.size >= max || depth > 4) return;
      seen.add(v);
      const u = userRaw(v);
      if (u) {
        out.set(u.id, u);
        return;
      }
      if (Array.isArray(v) || fn(get(v, 'asJsReadonlyArrayView'))) {
        for (const x of arr(v).slice(0, 50)) visit(x, depth + 1);
        return;
      }
      for (const k of Object.keys(v)) {
        if (!/^[a-z][A-Za-z]{2,}$/.test(k)) continue;
        visit(get(v, k), depth + 1);
      }
    };
    visit(o, 0);
    return [...out.values()];
  }
  function userRaw(v) {
    if (!v || typeof v !== 'object') return null;
    const screenName = first(v, ['screenName', 'handle', 'username']);
    if (typeof screenName !== 'string') return null;
    const id = idOf(first(v, ['userId', 'id', 'userIdString', 'restId', 'userIdentifier']));
    if (!id) return null;
    return {
      id,
      screenName,
      displayName: strOf(first(v, ['displayName', 'name'])),
      avatarUrl: urlOf(first(v, ['avatarUrl', 'profileImageUrl', 'profileImageUrlHttps'])),
    };
  }
  function convRaw(p, request) {
    const pv = get(p, 'preview') || p;
    const md = get(p, 'metadata');
    const meta = md && !get(md, 'attributes') && get(md, 'metadata') ? get(md, 'metadata') : md;
    const idObj = first(p, ['conversationId']) || get(pv, 'conversationId') || get(meta, 'conversationId');
    const id = idOf(idObj);
    if (!id) return null;
    if (!request) previewObjects.set(id, p);
    const attrs = get(meta, 'attributes');
    const latest = get(pv, 'latestMessagePreview');
    return {
      id,
      kind: kname(p),
      legacy: boolOf(get(p, 'isLegacy')),
      group: groupOf(idObj, id),
      title: strOf(get(attrs, 'customTitle')),
      avatarUrl: urlOf(get(attrs, 'customAvatarUrl')),
      archived: boolOf(get(attrs, 'archived')),
      description: strOf(get(attrs, 'customDescription')),
      muted: boolOf(get(attrs, 'muted')),
      unread: numOf(get(p, 'unreadCount')),
      unreadByMe: boolOf(get(p, 'isUnreadByMe')),
      lastTs: msOf(get(pv, 'timestamp')),
      lastReadSeq: seqOf(get(pv, 'lastReadSequenceNumber')),
      lastSeq: seqOf(first(latest, ['sequenceNumber'])) || seqOf(get(pv, 'sequenceNumber')),
      mark: rowMark(pv, latest),
      users: usersIn(md, 20),
    };
  }
  /**
   * What a row shows of the newest thing in its conversation, as one short mark (never the words). A reaction, an
   * edit or an unsend changes the row without a new message's sequence number: `previewLatestSeqNum` and the time
   * move for a reaction (`lastReaction` is then set), the preview's words for an edit or an unsend of the newest
   * message. The extractor looks at the conversation again when the mark changes.
   */
  function rowMark(pv, latest) {
    if (!latest) return null;
    const lr = get(latest, 'lastReaction');
    const parts = [seqOf(get(latest, 'previewLatestSeqNum')), seqOf(get(latest, 'sequenceNumber')), msOf(get(pv, 'timestamp')), strOf(get(latest, 'messageText')), lr == null ? '' : kname(lr) || 'reaction', boolOf(get(latest, 'reactedByMe'))];
    let h = 0x811c9dc5;
    for (const ch of parts.join('|')) h = Math.imul(h ^ ch.codePointAt(0), 0x01000193) >>> 0;
    return h.toString(36);
  }

  // ----------------------------------------------------------- conversations
  const quiet = new Set(); // conversation ids whose read marks are held
  const pendingQuiet = new Set(); // being opened quietly, component not seen yet
  let allowRead = false;
  function dmConvId(dm) {
    const st = valueOf(get(dm, 'state'));
    return idOf(first(st, ['convId', 'conversationId']));
  }
  function addDm(dm, via) {
    for (const e of dms.values()) if (e.dm === dm) return;
    const conv = dmConvId(dm);
    if (!conv) return drop('conversation-component');
    patchDmProto(dm, via);
    learnFromComponent(dm, 'DmEvent');
    learnFromComponent(get(dm, 'composer'), 'ChatComposerEvent');
    const e = { dm, via, sub: null, timer: null, last: '' };
    dms.set(conv, e);
    pendingQuiet.delete(conv);
    try {
      e.sub = get(dm, 'state').subscribe(() => {
        clearTimeout(e.timer);
        e.timer = setTimeout(() => emitMessages(conv), 300);
      });
    } catch (err) {
      log('warn', 'could not follow a conversation');
    }
    emitMessages(conv);
  }
  function chatItems(dm) {
    const st = valueOf(get(dm, 'state'));
    const ci = get(st, 'chatItems');
    return { st, ci, items: arr(first(ci, ['items']) || ci) };
  }
  /**
   * Sends what the open conversation shows: its newest 400 items, or with `beforeMs` (history) the 400 just before it,
   * so a conversation scrolled back past 400 messages still sends the older ones.
   */
  function emitMessages(conv, beforeMs) {
    const e = dms.get(conv);
    if (!e) return null;
    const { st, ci, items } = chatItems(e.dm);
    const messages = [];
    const other = {};
    const shown = beforeMs && beforeMs !== Infinity ? items.filter((it) => (msOf(first(it, ['created', 'createdAt'])) || 0) < beforeMs) : items;
    const notices = [];
    for (const it of shown.slice(-400)) {
      if (!isMessage(it)) {
        const n = kname(it) || 'plain';
        other[n] = (other[n] || 0) + 1;
        // What the conversation says between messages: who joined or left, a new name, a call, a pin.
        const notice = n === 'InformationalItem' ? noticeRaw(it, conv) : null;
        if (notice) notices.push(notice);
        continue;
      }
      const m = itemRaw(it, conv);
      if (m) messages.push(m);
      else drop('message');
    }
    const raw = {
      conv,
      legacy: boolOf(get(st, 'isLegacy')),
      participants: arr(get(st, 'currentParticipantIds')).map(idOf).filter(Boolean),
      readOnly: !!readOnlyOf(e.dm, st),
      readOnlyReason: readOnlyOf(e.dm, st),
      older: !!first(ci, ['olderItemsInfo']) || !!first(st, ['olderItemsInfo']),
      // The list is whole up to the conversation's newest message: nothing cut off by `beforeMs`, and not mid-load.
      // (`mostRecentMessageId` on the state is no check of it: it keeps naming a message after that one is unsent.)
      newest: shown === items && boolOf(get(ci, 'isLoading')) !== true && boolOf(get(ci, 'didPullFail')) !== true,
      quiet: quiet.has(conv),
      messages,
      notices,
      other,
    };
    const key = JSON.stringify(raw);
    if (key !== e.last) {
      e.last = key;
      post({ t: 'messages', ...raw });
    }
    return raw;
  }
  const isMessage = (it) => !!it && typeof it === 'object' && get(it, 'sequenceNumber') != null && ('textContent' in it || 'attachments' in it);
  /**
   * Why nothing can be written in a conversation, by X's own name for it (`ReadOnlyReason`: InboxClosed, IsBlockingMe,
   * NeedsPremium, RemovedFromGroup, …), from the conversation's state or its composer's; null when it can.
   */
  function readOnlyOf(dm, st) {
    let comp = null;
    try {
      comp = valueOf(get(get(dm, 'composer'), 'state'));
    } catch (e) {}
    const r = get(st, 'readOnlyReason') || get(comp, 'readOnlyReason');
    if (r) return stateName(r) || 'Unknown';
    return get(comp, 'isReadOnly') === true || get(st, 'isReadOnly') === true ? 'Unknown' : null;
  }
  /** A person inside a notice: a user with a handle, or just an id. */
  const whoOf = (v) => {
    const u = userRaw(v) || usersIn(v, 1)[0] || null;
    return { id: (u && u.id) || idOf(first(v, ['userId', 'senderId', 'id'])) || idOf(v), user: u };
  };
  /**
   * An item that is no message (`InformationalItem(id, contents, created, sequenceNumber)`): its contents' class says
   * what happened (AddedGroupMembers, ChangedGroupTitle, AVCallMissed, MessagePinned, DefaultTtlChanged, …) and holds
   * who did it (`sender`), to whom (`affectedUserIds`, `affectedParticipants`) and the new value. Date lines
   * (DateChanged, NewMessageDate) are X's layout, not events: left out.
   */
  function noticeRaw(it, conv) {
    const c = get(it, 'contents');
    const kind = kname(c);
    if (!kind || kind === 'DateChanged' || kind === 'NewMessageDate') return null;
    const id = idOf(get(it, 'id'));
    const seq = seqOf(get(it, 'sequenceNumber'));
    const ts = msOf(first(it, ['created', 'createdAt'])) || msOf(get(c, 'timestamp'));
    if ((!id && !seq) || !ts) return null;
    const sender = first(c, ['sender', 'senderInfo', 'disabledBy', 'owner']);
    const who = sender ? whoOf(sender) : { id: null, user: null };
    const people = usersIn(get(c, 'affectedParticipants'), 50);
    const ids = arr(get(c, 'affectedUserIds')).map((x) => idOf(x)).filter(Boolean).slice(0, 50);
    for (const u of people) if (!ids.includes(u.id)) ids.push(u.id);
    const other = get(c, 'otherUser');
    return {
      id: id || `seq:${seq}`,
      conv,
      seq,
      ts,
      kind,
      sender: who.id,
      senderUser: who.user,
      mine: boolOf(get(c, 'senderIsCurrentParticipant')),
      users: ids,
      people,
      text: strOf(first(c, ['newTitle', 'newDescription', 'previewText'])),
      removed: boolOf(get(c, 'removed')),
      ttlMs: durOf(get(c, 'newTtl')),
      audioOnly: boolOf(get(c, 'isAudioOnly')),
      group: boolOf(get(c, 'isGroupCall')),
      received: boolOf(get(c, 'isReceived')),
      durationMs: durOf(get(c, 'duration')),
      accountDeleted: boolOf(get(c, 'accountDeleted')),
      pinned: stateName(get(c, 'attachmentKind')),
      other: other ? whoOf(other).id : null,
    };
  }
  /** The links and mentions X marked in a text: `[{ url, expanded }]` (a t.co link and where it goes) and mentioned ids. */
  function entitiesRaw(list) {
    const links = [];
    const mentions = [];
    for (const e of arr(list).slice(0, 100)) {
      const url = strOf(get(e, 'url'));
      const expanded = strOf(get(e, 'expandedUrl'));
      if (url && expanded && url !== expanded && /^https?:/.test(expanded)) links.push({ url, expanded });
      const uid = idOf(get(e, 'userId'));
      if (uid && typeof get(e, 'screenName') === 'string') mentions.push({ id: uid, handle: get(e, 'screenName') });
    }
    return { links, mentions };
  }
  /** A call's card on a message (`AVCallCardStarted`, `AVCallCardEnded(duration)`, `AVCallCardMissed`), or null. */
  function callRaw(card) {
    const n = kname(card);
    const m = n ? /^AVCallCard(Started|Ended|Missed)$/.exec(n) : null;
    if (!m) return null;
    return { state: m[1].toLowerCase(), audioOnly: boolOf(get(card, 'isAudioOnly')), group: boolOf(get(card, 'isGroupCall')), received: boolOf(get(card, 'isReceived')), durationMs: durOf(get(card, 'duration')) };
  }
  function itemRaw(it, conv) {
    const id = idOf(get(it, 'id'));
    const seq = seqOf(get(it, 'sequenceNumber'));
    if (!id && !seq) return null;
    const sender = get(it, 'senderInfo');
    const senderUser = userRaw(sender) || usersIn(sender, 1)[0] || null;
    const reply = get(it, 'replyPreview');
    const info = get(it, 'messageInfo');
    const hidden = get(it, 'hiddenState');
    const fwd = get(it, 'forwardedMessage');
    const ents = entitiesRaw(get(it, 'textEntities'));
    const fwdEnts = fwd ? entitiesRaw(get(fwd, 'textEntities')) : null;
    const seen = get(info, 'seenBy');
    const ttl = get(info, 'timeToLive');
    return {
      links: ents.links.concat(fwdEnts ? fwdEnts.links : []),
      mentions: ents.mentions,
      call: callRaw(get(it, 'avCallCard')),
      forwardText: fwd ? strOf(first(fwd, ['fullText', 'text'])) : null,
      // Whether the other side read it (`ReadStatus`: Sent, Read), and in a group by whom X says (`SeenBy`: Everyone, or a count).
      read: stateName(get(info, 'readStatus')),
      seenBy: seen ? kname(seen) === 'Everyone' ? 'everyone' : numOf(get(seen, 'count')) : null,
      // A disappearing message: how long it lives (`MessageInfoTTL(ttlStartedAt, timeToLive)`), and since when.
      ttlMs: ttl ? durOf(get(get(ttl, 'timeToLive'), 'duration')) ?? durOf(get(ttl, 'timeToLive')) ?? durOf(ttl) : null,
      ttlFrom: ttl ? msOf(get(ttl, 'ttlStartedAt')) : null,
      replyGone: reply ? kname(reply) === 'Unavailable' : null,
      id: id || `seq:${seq}`,
      conv,
      kind: kname(it),
      seq,
      readSeq: seqOf(get(it, 'sequenceNumberForReadState')),
      ts: msOf(first(it, ['created', 'createdAt', 'timestamp'])),
      sender: (senderUser && senderUser.id) || idOf(first(sender, ['userId', 'senderId', 'id'])) || idOf(get(it, 'senderId')),
      senderUser,
      mine: boolOf(get(it, 'alignsToViewerSide')),
      text: strOf(get(it, 'textContent')) ?? strOf(get(it, 'fullText')),
      encrypted: boolOf(get(it, 'isEncrypted')),
      undecryptable: boolOf(get(it, 'isUndecryptable')),
      edited: boolOf(get(info, 'showEdited')) || arr(get(it, 'editHistory')).length > 0 || null,
      hidden: hiddenOf(hidden),
      forwarded: get(it, 'forwardedMessage') ? true : null,
      replyTo: reply ? { seq: seqOf(get(reply, 'sequenceNumber')), id: idOf(first(reply, ['messageId', 'id'])) } : null,
      reactions: reactionsRaw(get(it, 'reactions')),
      attachments: attachmentsRaw(it),
    };
  }
  /**
   * Why the client hides a message, or null when it shows it. The state was an enum (Visible, Deleted, ...) and is now
   * also a sealed class whose shown case is NeverHidden: either way the name says it. A state with no name at all is
   * taken as shown, since reading every message as hidden would read none.
   */
  function hiddenOf(h) {
    if (h == null) return null;
    const n = enumName(h) || kname(h);
    if (!n) return null;
    return /^(visible|none|shown|never ?hidden|not ?hidden)$/i.test(n) ? null : n;
  }
  function reactionsRaw(list) {
    const out = [];
    for (const r of arr(list).slice(0, 40)) {
      const emoji = strOf(first(r, ['reaction', 'emoji', 'text'])) || strOf(get(get(r, 'reaction'), 'emoji'));
      if (!emoji) {
        drop('reaction');
        continue;
      }
      const users = arr(get(r, 'participants'))
        .map((p) => idOf(first(p, ['userId', 'id', 'userIdString'])) || idOf(p))
        .filter(Boolean)
        .slice(0, 100);
      out.push({ emoji, users, mine: !!get(r, 'isSelected'), attachmentId: idOf(get(r, 'attachmentId')) });
    }
    return out;
  }
  function attachmentsRaw(it) {
    const out = [];
    const list = arr(get(it, 'attachments'));
    if (!list.length && get(it, 'attachment')) list.push(get(it, 'attachment'));
    list.slice(0, 20).forEach((a, i) => {
      if (!a || typeof a !== 'object') return drop('attachment');
      const dim = get(a, 'dimensions') || get(a, 'dimension');
      // What it is beyond a file (`MessageItemAttachment`): a post (`Post(postId, url, displayUrl, postState)`), a
      // link's card (`UrlCard.Resolved(source, bannerImage, faviconImage)`: the title, site and address are on it and
      // on its `source`), a card X draws itself (UnifiedCard, Jetfuel: a url), a payment, something this client does not
      // know (Unknown), or media held until the request is accepted (BlockedUntilAccepted).
      const k = kname(a);
      const src = get(a, 'source');
      const postId = idOf(get(a, 'postId'));
      const what = postId ? 'post' : src || get(a, 'urlToOpen') != null ? 'card' : k === 'UnifiedCard' || k === 'Jetfuel' ? 'embed' : get(a, 'receiptToken') != null ? 'payment' : k === 'Unknown' ? 'unknown' : k === 'BlockedUntilAccepted' ? 'blocked' : 'media';
      const banner = first(a, ['bannerImage']) || get(src, 'bannerImage');
      out.push({
        what,
        post: what === 'post' ? sharedPostRaw(a, postId) : null,
        card: what === 'card' ? { url: urlOf(get(a, 'urlToOpen')) || urlOf(first(src, ['urlToOpen', 'url'])), title: strOf(get(a, 'displayTitle')) ?? strOf(get(src, 'displayTitle')), site: strOf(get(a, 'displayHostname')) ?? strOf(get(src, 'displayHostname')), image: urlOf(first(banner, ['url', 'uri'])) || urlOf(banner), state: k } : what === 'embed' ? { url: urlOf(get(a, 'url')), title: null, site: null, image: null, state: k } : null,
        payment: what === 'payment' ? { amountMicro: numOf(get(a, 'amountMicro')) ?? (Number.isFinite(Number(get(a, 'amountMicro'))) ? Number(get(a, 'amountMicro')) : null), currency: strOf(get(a, 'currency')) || stateName(get(a, 'currency')), memo: strOf(get(a, 'memo')), pending: boolOf(get(a, 'isPending')) } : null,
        durationMs: durOf(first(a, ['duration', 'durationMillis'])),
        index: i,
        id: idOf(first(a, ['attachmentId', 'mediaId', 'id', 'mediaHashKey'])),
        kind: kname(a),
        type: stateName(first(a, ['mediaType', 'type'])),
        mime: strOf(first(a, ['mimeType', 'contentType'])),
        name: strOf(first(a, ['originalFilename', 'filename'])),
        size: numOf(first(a, ['fileSize', 'size'])) ?? numOf(get(get(a, 'fileSize'), 'bytes')),
        width: numOf(first(dim, ['width', 'w'])),
        height: numOf(first(dim, ['height', 'h'])),
        // A legacy DM's file has an address here. An encrypted conversation's (`Media.FromServer`) has none: its
        // `uriToLoad` and `uriState` (`ResolvedMedia(uri, loadImageUriOrUrl)`) hold a key of the client's own, taken
        // only should X put an address there, and cmdMedia reads the file from what the page drew.
        url: urlOf(first(a, ['localOrRemoteUri', 'previewUrl', 'url', 'legacyMediaUrl', 'uri'])) || urlOf(first(get(a, 'uriState'), ['uri', 'loadImageUriOrUrl'])) || urlOf(get(a, 'uriToLoad')),
      });
    });
    return out;
  }

  /**
   * A post sent in a message, as far as the client has it: its id and address always; once X resolved it
   * (`ResolvedPost(post)`: a ContextualPost around a CanonicalPost) its words, time, author and first pictures.
   * `state` otherwise says why not (NeedsResolution, FailedToLoad, PostNotVisibleOrDeleted).
   */
  function sharedPostRaw(a, postId) {
    const ps = get(a, 'postState');
    const state = kname(ps);
    const ctxPost = get(ps, 'post');
    const cp = get(ctxPost, 'canonicalPost') || ctxPost;
    const author = cp ? userRaw(get(cp, 'author')) || usersIn(get(cp, 'author'), 1)[0] || null : null;
    const media = [];
    for (const m of arr(get(cp, 'media')).slice(0, 4)) {
      const u = urlOf(first(m, ['previewUrl', 'mediaUrlHttps', 'url', 'thumbnailUrl'])) || urlOf(first(get(m, 'image') || get(m, 'preview'), ['url', 'mediaUrlHttps']));
      if (u) media.push({ url: u, type: stateName(first(m, ['type', 'mediaType'])) });
    }
    return { id: postId, url: urlOf(get(a, 'url')), state, text: cp ? strOf(get(cp, 'text')) : null, ts: cp ? msOf(get(cp, 'timestamp')) : null, author, media };
  }

  /**
   * The DM component's onEvent, once per class: held read marks for quiet conversations, and the event classes
   * learned from the events the UI sends (a fallback for the module scan).
   */
  const patchedProtos = new WeakSet();
  function patchDmProto(dm) {
    let proto = Object.getPrototypeOf(dm);
    while (proto && proto !== Object.prototype && !Object.prototype.hasOwnProperty.call(proto, 'onEvent')) proto = Object.getPrototypeOf(proto);
    if (!proto || proto === Object.prototype || patchedProtos.has(proto)) return;
    const orig = proto.onEvent;
    if (!fn(orig)) return mark('quietReads', false, null);
    patchedProtos.add(proto);
    proto.onEvent = cloak.wrap(orig, (self, args) => {
      try {
        const ev = args[0];
        counts.events++;
        learnEvent(ev, 'DmEvent');
        if (!allowRead && isReadMark(ev)) {
          const conv = dmConvId(self);
          if (conv && (quiet.has(conv) || pendingQuiet.has(conv))) {
            counts.readsHeld++;
            return undefined;
          }
        }
      } catch (e) {}
      return cloak.apply(orig, self, args);
    });
    mark('quietReads', true, 'prototype');
  }
  const isReadMark = (ev) => {
    const n = kname(ev);
    return n === 'VisibleReadableItemsChanged' || (!n && ev && 'visibleReadableSequenceNumbers' in ev);
  };

  // --------------------------------------------------------- Kotlin classes
  // The sealed event classes, with their subclasses as statics (DmEvent.ScrolledToTop, ChatComposerEvent.UserChangedText,
  // ConversationListEvent.RowClicked), Kotlin's list, the reaction picker's item, and the message target with
  // Companion.forMessage.
  const K = {
    DmEvent: null,
    ChatComposerEvent: null,
    ConversationListEvent: null,
    KtList: null,
    ReactionPickerItem: null,
    MessageTarget: null,
    MessageRequestsEvent: null,
    NewDmEvent: null,
    AddGroupParticipantsEvent: null,
    EditGroupMetadataEvent: null,
    ForwardMessageEvent: null,
    ChatMessageAction: null,
    XConversationId: null,
    MessageRequestsCallbacks: null,
    AddGroupParticipantsCallbacks: null,
    EditGroupMetadataCallbacks: null,
  };
  const KVia = {};
  const SHAPES = {
    DmEvent: (f) => fn(f.ScrolledToTop) && fn(f.VisibleReadableItemsChanged),
    ChatComposerEvent: (f) => fn(f.UserChangedText) && fn(f.RightButtonClicked),
    ConversationListEvent: (f) => fn(f.RowClicked) && 'ScrolledToBottomOfConversations' in f,
    KtList: (f) => fn(f.fromJsArray),
    ReactionPickerItem: () => false,
    MessageTarget: (f) => !!f.Companion && fn(get(f.Companion, 'forMessage')),
    MessageRequestsEvent: (f) => fn(f.AcceptRequestClicked) && fn(f.BlockRequestClicked),
    NewDmEvent: (f) => fn(f.SuggestionClicked) && 'CreateButtonClicked' in f,
    AddGroupParticipantsEvent: (f) => fn(f.UserRowClicked) && 'DoneClicked' in f,
    EditGroupMetadataEvent: (f) => fn(f.TitleTextUpdated) && fn(f.DescriptionTextUpdated),
    ForwardMessageEvent: (f) => fn(f.SelectSuggestion) && 'SendButtonClicked' in f,
    ChatMessageAction: (f) => fn(f.Forward) && fn(f.DeleteForAll),
    XConversationId: (f) => fn(f.OneOnOne) && fn(f.Group) && !!f.Companion && fn(get(f.Companion, 'fromStringRequired')),
    MessageRequestsCallbacks: () => false,
    AddGroupParticipantsCallbacks: () => false,
    EditGroupMetadataCallbacks: () => false,
  };
  /** Kotlin's own names where they differ from ours: the list interface is `List`. */
  const ALIASES = { KtList: ['KtList', 'List'] };
  function offer(f, via) {
    if (!fn(f)) return;
    const n = kclassName(f);
    for (const k of Object.keys(K)) {
      if (K[k]) continue;
      let hit = (ALIASES[k] || [k]).includes(n);
      if (!hit) {
        try {
          hit = SHAPES[k](f);
        } catch (e) {}
        if (hit) via = via + '+shape';
      }
      if (hit) {
        K[k] = f;
        KVia[k] = via;
      }
    }
  }
  function learnEvent(ev, want) {
    if (K[want] || !ev || typeof ev !== 'object') return;
    try {
      let p = Object.getPrototypeOf(ev);
      for (let i = 0; p && p !== Object.prototype && i < 4; i++) {
        const c = p.constructor;
        if (kclassName(c) === want || (SHAPES[want] && SHAPES[want](c))) {
          K[want] = c;
          KVia[want] = 'events';
          classesChanged();
          return;
        }
        p = Object.getPrototypeOf(p);
      }
    } catch (e) {}
  }
  /** Wrap a component's onEvent prototype just to learn its event class from the UI's own events. */
  function learnFromComponent(c, want) {
    if (!c || typeof c !== 'object' || K[want]) return;
    let proto = Object.getPrototypeOf(c);
    while (proto && proto !== Object.prototype && !Object.prototype.hasOwnProperty.call(proto, 'onEvent')) proto = Object.getPrototypeOf(proto);
    if (!proto || proto === Object.prototype || patchedProtos.has(proto)) return;
    const orig = proto.onEvent;
    if (!fn(orig)) return;
    patchedProtos.add(proto);
    proto.onEvent = cloak.wrap(orig, (self, args) => {
      try {
        learnEvent(args[0], want);
      } catch (e) {}
      return cloak.apply(orig, self, args);
    });
  }

  // Module URLs the page loaded (resource timing, from document_start, with room for many entries).
  const chunkUrls = new Set();
  const scannedUrls = new Set();
  let coreUrl = null;
  let coreVia = null;
  try {
    performance.setResourceTimingBufferSize(5000);
  } catch (e) {}
  const noteUrl = (u) => {
    if (typeof u === 'string' && /\.m?js(\?|$)/.test(u)) chunkUrls.add(u);
  };
  try {
    new PerformanceObserver((l) => {
      for (const e of l.getEntries()) noteUrl(e.name);
    }).observe({ type: 'resource', buffered: true });
  } catch (e) {
    try {
      for (const e of performance.getEntriesByType('resource')) noteUrl(e.name);
    } catch (err) {}
  }
  const fileOf = (u) => {
    try {
      return new URL(u).pathname.split('/').pop();
    } catch (e) {
      return '';
    }
  };
  /** The URL of the module that defines the graph's class: from the stack of one of its getters called on nothing. */
  function definingUrl(obj) {
    let proto = Object.getPrototypeOf(obj);
    for (let i = 0; proto && proto !== Object.prototype && i < 3; i++, proto = Object.getPrototypeOf(proto)) {
      for (const [k, d] of Object.entries(Object.getOwnPropertyDescriptors(proto))) {
        if (k === 'constructor' || !d.get) continue;
        try {
          d.get.call(null);
        } catch (e) {
          const m = String((e && e.stack) || '').match(/(https?:\/\/[^\s)'"]+?\.m?js)/);
          if (m) return m[1];
        }
      }
    }
    return null;
  }
  let findingClasses = null;
  function findClasses() {
    if (findingClasses) return findingClasses;
    findingClasses = (async () => {
      try {
        for (const e of performance.getEntriesByType('resource')) noteUrl(e.name);
      } catch (e) {}
      const byName = [...chunkUrls].filter((u) => /^dm-core[-.]/.test(fileOf(u)));
      let list = byName;
      coreVia = 'resources';
      if (!list.length && found.graph) {
        const u = definingUrl(found.graph);
        if (u) {
          list = [u];
          coreVia = 'stack';
        }
      }
      coreUrl = list[0] || null;
      for (const u of list) {
        if (scannedUrls.has(u)) continue;
        scannedUrls.add(u);
        let ns;
        try {
          ns = await import(u);
        } catch (e) {
          log('warn', `module ${fileOf(u)} would not import again`);
          continue;
        }
        counts.modulesScanned++;
        for (const k of Object.keys(ns)) {
          let v;
          try {
            v = ns[k];
          } catch (e) {
            continue;
          }
          offer(v, 'module');
        }
      }
      classesChanged();
    })().finally(() => {
      findingClasses = null;
    });
    return findingClasses;
  }
  function classesChanged() {
    const D = K.DmEvent;
    const C = K.ChatComposerEvent;
    const L = K.ConversationListEvent;
    const via = (k) => KVia[k] || 'module';
    mark('classes', !!(D || C), D ? via('DmEvent') : C ? via('ChatComposerEvent') : null);
    mark('open', !!(L && fn(L.RowClicked)) || true, L && fn(L.RowClicked) ? `event:${via('ConversationListEvent')}` : 'navigate');
    mark('history', !!(D && fn(D.ScrolledToTop)), 'event');
    mark('read', !!(D && fn(D.VisibleReadableItemsChanged) && K.KtList), 'event');
    mark('send', !!(C && fn(C.UserChangedText) && fn(C.RightButtonClicked)), 'event');
    mark('reply', !!((C && fn(C.StartReplyingToMessage)) || (D && fn(D.ReplyToMessageClicked))), C && fn(C.StartReplyingToMessage) ? 'composer' : 'dm');
    mark('edit', !!(C && fn(C.StartEditingMessage) && fn(C.UserChangedText)), 'composer');
    mark('unsend', !!(D && fn(D.DeleteMessageForAll) && K.MessageTarget), 'event');
    mark('reactions', !!(D && fn(D.ReactionPickerItemClick) && K.ReactionPickerItem), 'event');
    gapsChanged();
    inboxSoon();
  }

  // --------------------------------------------------------------- who it is
  function findSelf() {
    let id = null;
    let via = null;
    const g = found.graph;
    if (g) {
      // The graph is made with the signed-in user's id: a field holding a Kotlin user id.
      for (const k of Object.keys(g)) {
        const v = get(g, k);
        if (v && typeof v === 'object' && typeof get(v, 'userIdString') === 'string') {
          id = get(v, 'userIdString');
          via = 'graph';
          break;
        }
      }
    }
    if (!id) {
      // x.com's own user cookie (not a secret: `u=<user id>`), which the page reads too.
      const m = /(?:^|;\s*)twid=(?:u%3D|u=)(\d+)/.exec(document.cookie || '');
      if (m) {
        id = m[1];
        via = 'cookie';
      }
    }
    mark('self', !!id, via);
    if (id && id !== selfId) {
      selfId = id;
      post({ t: 'self', id });
      if (!hooks.openDirect.ok) gapsChanged();
    }
  }
  let selfId = null;

  // -------------------------------------------------------------- the page
  let lastPage = '';
  function pageState() {
    const p = location.pathname;
    if (/^\/(i\/flow\/login|i\/flow\/signup|login|signup|i\/jf\/onboarding)(\/|$)/.test(p)) return 'login';
    if (/^\/(account\/access|account\/login_challenge|i\/flow\/)/.test(p)) return 'verify';
    if (/^\/i\/chat\/pin(\/|$)/.test(p) || pinOnScreen(p)) return 'pin';
    if (/^\/(i\/chat|messages)(\/|$)/.test(p)) return 'chat';
    for (const u of chunkUrls) if (/entry-client-logged-out/.test(u)) return 'login';
    return 'other';
  }
  /** The PIN screen in the embed's shadow roots (its test ids), for a PIN asked for away from its own path. */
  let pinCheckedAt = 0;
  let pinSeen = false;
  function pinOnScreen(path) {
    // Only where it could be (the chat page with no inbox showing), and at most every 10 s.
    if (!/^\/(i\/chat|messages)(\/|$)/.test(path) || found.list || pinComponent) return !!pinComponent;
    if (Date.now() - pinCheckedAt < 10_000) return pinSeen;
    pinCheckedAt = Date.now();
    pinSeen = pinDom();
    return pinSeen;
  }
  function pinDom() {
    try {
      const hosts = document.querySelectorAll('*');
      for (let i = 0; i < hosts.length && i < 20000; i++) {
        const sr = hosts[i].shadowRoot;
        if (sr && sr.querySelector('[data-testid="pin-code-input-container"],[data-testid="pin-title"]')) return true;
      }
    } catch (e) {}
    return false;
  }
  function pageCheck() {
    const state = pageState();
    const mode = state === 'pin' ? (location.pathname.split('/')[4] || null) : null;
    const key = `${state}|${location.pathname}|${mode}`;
    if (key === lastPage) return;
    lastPage = key;
    post({ t: 'page', state, path: location.pathname, pinMode: mode, pinComponent: !!pinComponent });
  }

  // ---------------------------------------------------------------- commands
  const need = (k) => {
    if (!K[k]) throw new Error(`X changed: ${k} was not found, so this cannot be done the client's way`);
    return K[k];
  };
  function waitFor(f, ms, what) {
    return new Promise((resolve, reject) => {
      const end = Date.now() + ms;
      const tick = () => {
        let v = null;
        try {
          v = f();
        } catch (e) {}
        if (v) return resolve(v);
        if (Date.now() > end) return reject(new Error(`timed out waiting for ${what}`));
        setTimeout(tick, 120);
      };
      tick();
    });
  }
  /** One command at a time: the UI has one open conversation. */
  let chain = Promise.resolve();
  const serial = (f) => {
    const p = chain.then(f, f);
    chain = p.catch(() => {});
    return p;
  };

  let openedByUs = null;
  let closeTimer = null;
  /** The conversation `reveal` opened and left open: no timer closes it, only the next conversation that has to open. */
  let shown = null;
  /**
   * Make `conv` the open conversation (quietly unless asked), run `f(dm)`, and close it again a little later, unless
   * it is the one being shown.
   */
  async function withConversation(conv, f, opts) {
    opts = opts || {};
    clearTimeout(closeTimer);
    let e = dms.get(conv);
    if (!e) {
      if (opts.quiet !== false) {
        quiet.add(conv);
        pendingQuiet.add(conv);
      }
      if (openedByUs && openedByUs !== conv) await closeConversation(openedByUs);
      const how = await openConversation(conv);
      openedByUs = conv;
      const opened = () => {
        scan();
        return dms.get(conv);
      };
      e = await waitFor(opened, how === 'event' ? 6000 : 20_000, 'the conversation to open').catch(async (err) => {
        if (how !== 'event') throw err;
        // The row's event did not open it (another preview type, a changed callback): the address, as a link would.
        log('info', 'opening by its row did not work; opening by its address');
        mark('open', true, 'navigate');
        navigate(convPath(conv));
        return waitFor(opened, 20_000, 'the conversation to open');
      });
      await waitFor(() => chatItems(e.dm).st && get(chatItems(e.dm).st, 'chatItems'), 15_000, 'its messages to load').catch(() => null);
      await sleep(human(400, 900));
    }
    try {
      return await f(e.dm);
    } finally {
      if (openedByUs === conv && shown !== conv) closeTimer = setTimeout(() => void serial(() => closeConversation(conv)), opts.keepMs || 8000);
    }
  }
  async function openConversation(conv) {
    const L = K.ConversationListEvent;
    const p = previewObjects.get(conv);
    if (L && fn(L.RowClicked) && p && found.list && hooks.open.via !== 'navigate') {
      try {
        get(found.list, 'onEvent').call(found.list, new L.RowClicked(p));
        return 'event';
      } catch (e) {
        log('warn', 'the row event threw; opening by address');
      }
    }
    navigate(convPath(conv));
    return 'navigate';
  }
  /** A conversation's address as the client's toConversation makes it; a message request's is under /requests. */
  const convPath = (conv) => `${chatBase()}${isRequest(conv) ? '/requests' : ''}/${encodeURIComponent(pathId(conv))}`;
  /** Whether the page is at this conversation's address. */
  function atConversation(conv) {
    try {
      return location.pathname.replace(/\/+$/, '') === convPath(conv);
    } catch (e) {
      return false;
    }
  }
  async function closeConversation(conv) {
    const e = dms.get(conv);
    if (openedByUs === conv) openedByUs = null;
    if (shown === conv) shown = null;
    if (e) {
      const D = K.DmEvent;
      let back = null;
      try {
        back = D && get(D, 'BackButtonClicked');
      } catch (err) {}
      if (back && typeof back === 'object') get(e.dm, 'onEvent').call(e.dm, back);
      else navigate(chatBase());
      await waitFor(() => {
        scan();
        return !dms.has(conv);
      }, 4000, 'the conversation to close').catch(() => {
        navigate(chatBase());
      });
    }
    quiet.delete(conv);
    pendingQuiet.delete(conv);
  }
  /** The chat's base path: /i/chat on x.com (the embed is told it by the host). */
  const chatBase = () => (/^\/messages(\/|$)/.test(location.pathname) ? '/messages' : '/i/chat');
  /** As the app's router would: a history entry and the popstate it listens for. */
  function navigate(path) {
    try {
      history.pushState(history.state, '', path);
      window.dispatchEvent(new PopStateEvent('popstate', { state: history.state }));
    } catch (e) {}
  }

  function itemsOf(dm) {
    return chatItems(dm).items.filter(isMessage);
  }
  function findItem(dm, conv, id) {
    for (const it of itemsOf(dm)) {
      const r = idOf(get(it, 'id')) || `seq:${seqOf(get(it, 'sequenceNumber'))}`;
      if (r === id) return it;
    }
    return null;
  }
  const composerOf = (dm) => get(dm, 'composer');
  const composerState = (dm) => valueOf(get(composerOf(dm), 'state'));
  const onEvent = (c, ev) => get(c, 'onEvent').call(c, ev);

  async function typeAndSend(dm, text) {
    const C = need('ChatComposerEvent');
    const comp = composerOf(dm);
    if (!comp) throw new Error('the conversation has no composer (read-only here)');
    onEvent(comp, new C.UserChangedText(text, text.length));
    await sleep(human(250, 700));
    const st = await waitFor(() => {
      const s = composerState(dm);
      return s && stateName(get(s, 'rightButton')) === 'SendActive' ? s : null;
    }, 6000, 'the send button').catch(() => {
      const s = composerState(dm);
      // X's own reason when the conversation takes no messages (a closed inbox, a block): the extractor words it.
      const why = readOnlyOf(dm, valueOf(get(dm, 'state')));
      if (why) throw new Error(`read-only: ${why}`);
      throw new Error(`the composer did not offer to send (${stateName(get(s, 'rightButton')) || 'no button'})`);
    });
    onEvent(comp, new C.RightButtonClicked(get(st, 'rightButton')));
  }
  function newMine(dm, before, text) {
    for (const it of itemsOf(dm)) {
      const id = idOf(get(it, 'id')) || `seq:${seqOf(get(it, 'sequenceNumber'))}`;
      if (before.has(id)) continue;
      if (!isMessage(it) || get(it, 'alignsToViewerSide') === false) continue;
      const said = strOf(get(it, 'textContent')) ?? strOf(get(it, 'fullText'));
      // A message that was only a link comes back without words when X turns the link into what it shows: a post
      // or a card (an `AttachmentOnly` item).
      const onlyLink = said == null && /^https?:\/\/\S+$/.test(text || '') && (get(it, 'attachment') != null || arr(get(it, 'attachments')).length > 0);
      if (text != null && said !== text && strOf(get(it, 'fullText')) !== text && !onlyLink) continue;
      return id;
    }
    return null;
  }
  const idsNow = (dm) => new Set(itemsOf(dm).map((it) => idOf(get(it, 'id')) || `seq:${seqOf(get(it, 'sequenceNumber'))}`));

  async function cmdSend(cmd) {
    return withConversation(cmd.conv, async (dm) => {
      const before = idsNow(dm);
      if (cmd.replyTo) await startReply(dm, cmd.conv, cmd.replyTo);
      if (cmd.files && cmd.files.length) await attachFiles(dm, cmd.files);
      if (cmd.text || !(cmd.files && cmd.files.length)) await typeAndSend(dm, cmd.text || '');
      else await pressSend(dm);
      const id = await waitFor(() => newMine(dm, before, cmd.files && cmd.files.length ? null : cmd.text), 30_000, 'the sent message').catch(() => null);
      return { nativeId: id };
    }, { quiet: true });
  }
  async function pressSend(dm) {
    const C = need('ChatComposerEvent');
    const st = await waitFor(() => {
      const s = composerState(dm);
      return s && stateName(get(s, 'rightButton')) === 'SendActive' ? s : null;
    }, 60_000, 'the attachment to be ready');
    onEvent(composerOf(dm), new C.RightButtonClicked(get(st, 'rightButton')));
  }
  async function startReply(dm, conv, replyTo) {
    const item = findItem(dm, conv, replyTo);
    if (!item) throw new Error('the message to reply to is not loaded in this conversation');
    const C = K.ChatComposerEvent;
    const D = K.DmEvent;
    if (C && fn(C.StartReplyingToMessage)) onEvent(composerOf(dm), new C.StartReplyingToMessage(item, null));
    else if (D && fn(D.ReplyToMessageClicked)) onEvent(dm, new D.ReplyToMessageClicked(item));
    else throw new Error('X changed: replying was not found');
    await waitFor(() => get(composerState(dm), 'replyingTo'), 4000, 'the reply bar').catch(() => {
      throw new Error('the composer did not take the reply');
    });
    await sleep(human(200, 500));
  }
  /** Files go in through the composer's own file input, as when you pick them: the UI attaches and uploads them. */
  async function attachFiles(dm, files) {
    const input = composerFileInput();
    mark('attach', !!input, 'input');
    if (!input) throw new Error('X changed: the composer has no file input');
    const dt = new DataTransfer();
    for (const f of files) {
      const bytes = Uint8Array.from(atob(f.base64), (c) => c.charCodeAt(0));
      dt.items.add(new File([bytes], f.name, { type: f.mime }));
    }
    input.files = dt.files;
    input.dispatchEvent(new Event('change', { bubbles: true }));
    await waitFor(() => arr(get(composerState(dm), 'attachments')).length >= files.length, 15_000, 'the attachments to be taken');
  }
  function composerFileInput() {
    const sel = '[data-testid="dm-composer-file-input"],input[type="file"][data-testid*="composer"]';
    let input = null;
    const visit = (root, depth) => {
      if (input || depth > 6) return;
      try {
        input = root.querySelector(sel);
        if (input) return;
        for (const el of root.querySelectorAll('*')) if (el.shadowRoot) visit(el.shadowRoot, depth + 1);
      } catch (e) {}
    };
    visit(document, 0);
    return input;
  }

  function actionsFor(dm, item) {
    const T = need('MessageTarget');
    const targets = arr(T.Companion.forMessage(item));
    const target = targets.find((t) => !get(t, 'fromAttachment')) || targets[0];
    if (!target) throw new Error('X offers no actions on this message');
    return get(dm, 'messageActions').call(dm, item, target);
  }
  async function cmdEdit(cmd) {
    return withConversation(cmd.conv, async (dm) => {
      const item = findItem(dm, cmd.conv, cmd.message);
      if (!item) throw new Error('the message is not loaded in this conversation');
      const C = need('ChatComposerEvent');
      if (!fn(C.StartEditingMessage)) throw new Error('X changed: editing was not found');
      try {
        const acts = actionsFor(dm, item);
        if (acts && get(acts, 'canEdit') === false) throw new Error('X does not offer to edit this message');
      } catch (e) {
        if (/does not offer/.test(e.message)) throw e;
      }
      onEvent(composerOf(dm), new C.StartEditingMessage(item));
      await waitFor(() => get(composerState(dm), 'isEditing'), 4000, 'the edit mode').catch(() => {
        throw new Error('the composer did not start editing');
      });
      await sleep(human(200, 500));
      await typeAndSend(dm, cmd.text);
      await waitFor(() => {
        const it = findItem(dm, cmd.conv, cmd.message);
        return it && strOf(get(it, 'textContent')) === cmd.text;
      }, 20_000, 'the edit to show').catch(() => null);
      return { ok: true };
    });
  }
  async function cmdUnsend(cmd) {
    return withConversation(cmd.conv, async (dm) => {
      const item = findItem(dm, cmd.conv, cmd.message);
      if (!item) throw new Error('the message is not loaded in this conversation');
      const D = need('DmEvent');
      const acts = actionsFor(dm, item);
      const offered = arr(get(acts, 'overflow')).find((a) => kname(a) === 'DeleteForAll');
      const del = (acts && get(acts, 'deletableMessage')) || offered;
      if (!del) throw new Error('X does not offer to delete this message for everyone');
      onEvent(dm, new D.DeleteMessageForAll(get(del, 'message') || item));
      await waitFor(() => !findItem(dm, cmd.conv, cmd.message) || hiddenOf(get(findItem(dm, cmd.conv, cmd.message), 'hiddenState')), 20_000, 'the message to go').catch(() => null);
      return { ok: true };
    });
  }
  async function cmdReact(cmd) {
    return withConversation(cmd.conv, async (dm) => {
      const item = findItem(dm, cmd.conv, cmd.message);
      if (!item) throw new Error('the message is not loaded in this conversation');
      const D = need('DmEvent');
      const P = need('ReactionPickerItem');
      const mine = reactionsRaw(get(item, 'reactions')).some((r) => r.emoji === cmd.emoji && r.mine);
      if (!!cmd.remove !== mine) return { ok: true, unchanged: true };
      onEvent(dm, new D.ReactionPickerItemClick(new P(cmd.emoji, mine), item, null));
      await waitFor(() => {
        const it = findItem(dm, cmd.conv, cmd.message);
        return it && reactionsRaw(get(it, 'reactions')).some((r) => r.emoji === cmd.emoji && r.mine) === !cmd.remove;
      }, 15_000, 'the reaction to show').catch(() => null);
      return { ok: true };
    });
  }
  async function cmdMarkRead(cmd) {
    return withConversation(cmd.conv, async (dm) => {
      const D = need('DmEvent');
      const L = need('KtList');
      const items = itemsOf(dm);
      let upto = items.length - 1;
      if (cmd.message) {
        const i = items.findIndex((it) => (idOf(get(it, 'id')) || `seq:${seqOf(get(it, 'sequenceNumber'))}`) === cmd.message);
        if (i >= 0) upto = i;
      }
      const seqs = items
        .slice(0, upto + 1)
        .map((it) => get(it, 'sequenceNumberForReadState'))
        .filter((s) => s != null);
      if (!seqs.length) return { ok: true, nothing: true };
      allowRead = true;
      try {
        onEvent(dm, new D.VisibleReadableItemsChanged(upto === items.length - 1, L.fromJsArray(seqs.slice(-50))));
      } finally {
        allowRead = false;
      }
      counts.readsSent++;
      return { ok: true };
    });
  }
  async function cmdHistory(cmd) {
    return withConversation(cmd.conv, async (dm) => {
      const D = K.DmEvent;
      const want = Math.min(Math.max(cmd.limit || 50, 1), 500);
      const beforeMs = cmd.beforeTs || Infinity;
      let rounds = 0;
      for (; rounds < 12; rounds++) {
        const items = itemsOf(dm);
        const older = items.filter((it) => (msOf(first(it, ['created', 'createdAt'])) || 0) < beforeMs).length;
        const { st, ci } = chatItems(dm);
        const info = first(ci, ['olderItemsInfo']) || first(st, ['olderItemsInfo']);
        if (older >= want || !info || !D || !fn(D.ScrolledToTop)) break;
        const n = items.length;
        onEvent(dm, new D.ScrolledToTop(info));
        await waitFor(() => itemsOf(dm).length > n || !(first(chatItems(dm).ci, ['olderItemsInfo']) || first(chatItems(dm).st, ['olderItemsInfo'])), 15_000, 'older messages').catch(() => null);
        await sleep(human(700, 1600));
      }
      const raw = emitMessages(cmd.conv, beforeMs);
      const times = raw ? raw.messages.map((m) => m.ts).filter((t) => typeof t === 'number') : [];
      return { count: raw ? raw.messages.length : 0, more: !!(raw && raw.older), rounds, ...(times.length ? { oldest: Math.min(...times) } : {}) };
    });
  }
  /** A DOM node's fiber, as React keeps it on the node. */
  function fiberOf(el) {
    try {
      for (const k of Object.keys(el)) if (k.startsWith('__reactFiber$')) return el[k];
    } catch (e) {}
    return null;
  }
  /** What the last look for a drawn file saw (counts only): said when it finds none. */
  let drawnSeen = '';
  /**
   * An encrypted conversation's file as the page drew it. The client holds such a file under a key of its own
   * (`uriToLoad`, not an address anything else can fetch), decrypts it and draws it from a blob: the `<img>`,
   * `<video>` or `<audio>` under the component that holds this attachment (the nearest above the element), or under
   * the message's row when no component holds one attachment alone (then the `index`th of the row's).
   */
  function drawnMediaUrl(item, index) {
    const list = arr(get(item, 'attachments'));
    const a = list[index] || (index === 0 ? get(item, 'attachment') : null);
    if (!a || typeof a !== 'object') return null;
    const key = strOf(get(a, 'mediaHashKey'));
    const isIt = (v) => v === a || (!!key && strOf(get(v, 'mediaHashKey')) === key);
    const itemId = idOf(get(item, 'id'));
    const isRow = (v) => v === item || (!!itemId && get(v, 'attachments') !== undefined && idOf(get(v, 'id')) === itemId);
    const els = [];
    const visit = (root, depth) => {
      if (depth > 6) return;
      let all;
      try {
        all = root.querySelectorAll('*');
      } catch (e) {
        return;
      }
      for (const el of all) {
        if (el.shadowRoot) visit(el.shadowRoot, depth + 1);
        if (/^(IMG|VIDEO|AUDIO|SOURCE)$/.test(el.tagName)) els.push(el);
      }
    };
    visit(document, 0);
    const inRow = [];
    let blobs = 0;
    for (const el of els) {
      const src = String(el.currentSrc || el.src || '');
      if (!/^(blob:|data:)/.test(src)) continue;
      blobs++;
      let f = fiberOf(el);
      let row = false;
      for (let i = 0; f && i < 60; i++, f = f.return) {
        let own = false;
        try {
          for (const [, v] of held(f)) {
            if (isIt(v)) own = true;
            else if (isRow(v)) row = true;
          }
        } catch (e) {}
        if (own) return src;
        if (row) break;
      }
      if (row) inRow.push(src);
    }
    drawnSeen = `${els.length} drawn, ${blobs} from the client, ${inRow.length} in this message`;
    // The row's files in the order drawn; with one file in the message, its only one.
    return inRow[index] || (list.length <= 1 ? inRow[0] : null) || null;
  }
  /**
   * A media file the page shows: a blob it already has, a twimg URL fetched with its cookies as an <img> would, or,
   * for an encrypted conversation's file, the blob the page drew it from (drawnMediaUrl).
   */
  async function cmdMedia(cmd) {
    return withConversation(cmd.conv, async (dm) => {
      const item = findItem(dm, cmd.conv, cmd.message);
      if (!item) throw new Error('the message is not loaded in this conversation');
      const index = cmd.index || 0;
      const a = attachmentsRaw(item)[index];
      if (!a) throw new Error('no such attachment');
      let u = a.url;
      if (!u) {
        const D = K.DmEvent;
        for (const name of ['ResolveMediaImmediately', 'ResolveMediaIfNeeded']) {
          if (D && fn(D[name])) {
            try {
              onEvent(dm, new D[name](item));
            } catch (e) {}
            break;
          }
        }
        drawnSeen = '';
        let lookedAt = 0;
        u = await waitFor(() => {
          const it = findItem(dm, cmd.conv, cmd.message);
          const x = it && attachmentsRaw(it)[index];
          if (x && x.url) return x.url;
          // The page's elements are many: looked through twice a second, not on every tick.
          if (!it || Date.now() - lookedAt < 500) return null;
          lookedAt = Date.now();
          return drawnMediaUrl(it, index);
        }, 20_000, 'the media to load').catch((e) => {
          throw new Error(`${e.message}${drawnSeen ? ` (${drawnSeen})` : ''}`);
        });
      }
      const local = /^(blob:|data:)/.test(u);
      let host = '';
      try {
        host = new URL(u).hostname;
      } catch (e) {}
      if (!local && !/(^|\.)twimg\.com$|(^|\.)x\.com$/.test(host) && !(settings.testOrigin && u.startsWith(settings.testOrigin))) throw new Error('refusing media from outside X');
      const res = await fetch(u, local ? {} : { credentials: 'include' });
      if (!res.ok) throw new Error(`media answered ${res.status}`);
      const buf = new Uint8Array(await res.arrayBuffer());
      if (buf.length > 25 * 1024 * 1024) throw new Error('media too large');
      let bin = '';
      for (let i = 0; i < buf.length; i += 0x8000) bin += String.fromCharCode.apply(null, buf.subarray(i, i + 0x8000));
      return { mime: res.headers.get('content-type') || a.mime || 'application/octet-stream', base64: btoa(bin) };
    });
  }

  // ----------------------------------------------------------- shown in the client (reveal)
  /**
   * A conversation opened in the client's own window for whoever looks at the live view, and left open. It is opened
   * as reading opens one: quietly, so the read marks the UI makes for what is on screen are held for as long as it is
   * ours (`held` says whether they are). No timer closes it; like any conversation of ours it is closed when a later
   * command needs another one open, since the UI has one (the Requests page opened by its address closes it as well).
   * A conversation someone opened by hand in the live view is left as it is: what it marks read is their own. One
   * they close, or leave for another address, is theirs from then on (scan); one the UI only draws anew at the same
   * address stays ours and held.
   */
  async function cmdReveal(cmd) {
    const conv = String(cmd.conv || '');
    if (!/^[\w:-]{1,80}$/.test(conv)) throw new Error('what to show?');
    return withConversation(conv, async () => {
      const ours = openedByUs === conv;
      if (ours) shown = conv;
      return { path: location.pathname, ours, held: ours && quiet.has(conv) && hooks.quietReads.ok };
    });
  }
  // ------------------------------------------------------- requests, new chats, groups, typing, forwarding
  // What X's chat offers past reading and writing in a conversation, each the way its own screens do it: the
  // Requests page's component (message requests, and Accept / Delete / Block on them), New message (open a
  // one-to-one, or Create a group), a group's Add people and Edit Group screens, the composer's typing, and a
  // message's Forward action with its dialog. Components the UI makes for a screen are made here with the graph's or
  // the conversation container's own factory, with a Cancellation the core's subscribe takes, and dropped after.
  // docs/x.md has which events and what is unverified.

  /** A component's events go to `onEvent` (lists, New message) or `handleEvent` (Add people, Edit Group, forwarding). */
  function fire(c, ev) {
    const f = get(c, 'onEvent') || get(c, 'handleEvent');
    if (!fn(f)) throw new Error('X changed: that screen takes no events');
    return f.call(c, ev);
  }
  const stateOf = (c) => valueOf(get(c, 'state'));
  /** Objects handed to the core (callbacks, a Cancellation) are plain objects, as the embed's are plain classes. */
  const plain = (o) => o;
  /** The Cancellation a component factory takes: the core subscribes its teardown to it. */
  function cancellation() {
    let cbs = [];
    return plain({
      subscribe(cb) {
        if (fn(cb)) cbs.push(cb);
      },
      cancel() {
        const run = cbs;
        cbs = [];
        for (const cb of run) {
          try {
            cb();
          } catch (e) {}
        }
      },
    });
  }
  /** A path segment for a conversation id, as the client writes it (`toConversation`: ':' as '-'). */
  const pathId = (id) => String(id).split(':').join('-');
  /** The client's own id object for a conversation: from its inbox or Requests row, else parsed as the client parses a route. */
  function convIdObj(conv) {
    for (const m of [previewObjects, requestPreviews]) {
      const p = m.get(conv);
      const v = p && (get(p, 'conversationId') || get(get(p, 'preview'), 'conversationId'));
      if (v) return v;
    }
    const X = K.XConversationId;
    const c = X && get(X, 'Companion');
    if (c && fn(get(c, 'fromStringRequired'))) return get(c, 'fromStringRequired').call(c, conv);
    throw new Error('X changed: a conversation id could not be made the client\'s way');
  }
  /** A conversation row's ConversationMetadata: the row's own, or (as X has it) inside its key data. */
  function metaOf(p) {
    const md = get(p, 'metadata');
    return md && !get(md, 'attributes') && get(md, 'metadata') ? get(md, 'metadata') : md;
  }
  /** A user id from a suggestion or a user, however the client holds it. */
  const userIdOf = (u) => idOf(first(u, ['id', 'userId', 'userIdString']));
  const suggestionUser = (s) => get(s, 'user') || s;
  /** A reason enum ("NotFollowing") in words: `X does not let you message them (not following)`. */
  const reasonOf = (r) => {
    const n = enumName(r) || (r && kname(r));
    return n ? ` (${n.replace(/([a-z])([A-Z])/g, '$1 $2').toLowerCase()})` : '';
  };
  /** A toast a component shows (its `toasts` flow), followed while it is in use. */
  function followToasts(c) {
    const box = { last: null, sub: null };
    const t = get(c, 'toasts');
    if (isFlow(t)) {
      try {
        box.sub = t.subscribe((v) => {
          if (v != null && !(fn(get(v, 'asJsReadonlyArrayView')) && !arr(v).length)) box.last = enumName(v) || kname(v) || 'toast';
        });
      } catch (e) {}
    }
    box.stop = () => {
      try {
        box.sub && box.sub.cancel();
      } catch (e) {}
    };
    return box;
  }
  /** Type a query into a screen's search (its QueryChanged, as pasting it) and wait for that person among the suggestions. */
  async function searchFor(comp, E, query, who, listKey) {
    fire(comp, new E.QueryChanged(query));
    const q = String(query).replace(/^@/, '').toLowerCase();
    const is = (s) => {
      const u = suggestionUser(s);
      return who ? userIdOf(u) === who : String(get(u, 'screenName') || '').toLowerCase() === q;
    };
    return waitFor(() => arr(get(stateOf(comp), listKey || 'suggestions')).find(is), 12_000, 'X\'s search').catch(() => {
      throw new Error("X's search did not find them");
    });
  }

  // --------------------------------------------------------------- requests
  const requestPreviews = new Map(); // conversation id -> its Requests row
  let requestsComp = null;
  let requestsCancel = null;
  let requestsSub = null;
  let requestsTimer = null;
  let requestsKey = null;
  let requestsMoreAt = 0;
  /** What the inbox says of requests (its Requests row, or the button): how many, and whether you have looked. */
  function requestsSignal(st) {
    for (const it of arr(get(st, 'previewItems'))) {
      const r = get(it, 'messageRequests');
      if (r && typeof r === 'object') return { known: true, count: numOf(get(r, 'priorityCount')) || 0, key: `${numOf(get(r, 'priorityCount'))}|${boolOf(get(r, 'isUnseen'))}|${arr(get(r, 'relevantUserNames')).length}` };
    }
    const b = get(st, 'messageRequestsButton');
    if (b && typeof b === 'object') return { known: true, count: numOf(get(b, 'count')) || 0, key: `b${numOf(get(b, 'count'))}` };
    // A list that has loaded and has no Requests row: none waiting.
    if (arr(get(st, 'previewItems')).length && hasField(st, 'messageRequestsButton')) return { known: true, count: 0, key: '0' };
    return { known: false, count: 0, key: null };
  }
  const hasField = (o, k) => {
    try {
      return k in o;
    } catch (e) {
      return false;
    }
  };
  /**
   * After each inbox state: when its Requests row changes (or the account starts), look at the requests. Nothing
   * waiting is said without opening anything; something waiting opens the Requests page's component, which X's
   * client then marks seen for this account (the dot on the Requests row; nothing goes to the sender).
   */
  function requestsCheck(st) {
    if (!hooks.requests.ok || !hooks.answer.ok) return;
    const sig = requestsSignal(st);
    if (sig.known && sig.key === requestsKey) return;
    if (!sig.known && requestsKey === 'unknown') return;
    requestsKey = sig.known ? sig.key : 'unknown';
    if (sig.known && sig.count === 0 && !requestsComp) {
      requestPreviews.clear();
      post({ t: 'requests', requests: [], loading: false, more: false });
      return;
    }
    void lookAtRequests().catch((e) => log('info', `requests: ${String((e && e.message) || e).slice(0, 120)}`));
  }
  /** The Requests page's component: made with the graph's own factory and kept, or (fallback) the page's own. */
  async function lookAtRequests() {
    const g = found.graph;
    if (requestsComp) return emitRequests(true);
    if (g && fn(get(g, 'messageRequestsComponent'))) {
      requestsCancel = cancellation();
      const callbacks = plain({
        onConversationCtaActivated() {},
        onLinkClicked() {},
        onOtherClicked() {},
      });
      markInterface(callbacks, 'MessageRequestsCallbacks');
      requestsComp = get(g, 'messageRequestsComponent').call(g, callbacks, requestsCancel, false);
      followRequests();
      return emitRequests(true);
    }
    // The page's own: opened as its Requests row is, read, and the inbox shown again.
    return serial(() => onRequestsPage(async () => emitRequests(true)));
  }
  /** On the Requests page (the fallback): its own component while it is shown, then the inbox again. Not serial itself. */
  async function onRequestsPage(f) {
    found.requestsUi = null;
    navigate(`${chatBase()}/requests`);
    try {
      const c = await waitFor(() => (scan(), found.requestsUi), 15_000, 'the Requests page');
      await waitFor(() => !get(stateOf(c), 'isLoading'), 15_000, 'the requests to load').catch(() => null);
      return await f(c);
    } finally {
      navigate(chatBase());
      found.requestsUi = null;
    }
  }
  function followRequests() {
    try {
      requestsSub = get(requestsComp, 'state').subscribe(() => {
        clearTimeout(requestsTimer);
        requestsTimer = setTimeout(() => emitRequests(false), 400);
      });
    } catch (e) {
      log('warn', 'could not follow the requests');
    }
  }
  let lastRequests = '';
  function emitRequests(force) {
    const c = requestsComp || found.requestsUi;
    if (!c) return null;
    const raw = requestsRaw(c);
    if (raw.loading) return raw;
    const key = JSON.stringify(raw);
    if (key !== lastRequests || force) {
      lastRequests = key;
      post({ t: 'requests', ...raw });
    }
    // Like scrolling the list: a page at a time, up to 50.
    const R = K.MessageRequestsEvent;
    if (raw.more && raw.requests.length < 50 && R && Date.now() - requestsMoreAt > human(3000, 6000)) {
      requestsMoreAt = Date.now();
      try {
        fire(c, get(R, 'ScrolledToBottom'));
      } catch (e) {}
    }
    return raw;
  }
  function requestsRaw(c) {
    const st = stateOf(c);
    const requests = [];
    requestPreviews.clear();
    for (const p of arr(get(st, 'previews')).slice(0, 100)) {
      const conv = convRaw(p, true);
      if (!conv) {
        drop('request');
        continue;
      }
      requestPreviews.set(conv.id, p);
      requests.push(conv);
    }
    return { requests, loading: !!get(st, 'isLoading'), more: !!get(st, 'hasMoreItemsInfo'), failed: !!get(st, 'didFetchFail') };
  }
  /** Set a Kotlin interface's marker on an object the core may check with `is` (the embed's callback classes carry it). */
  function markInterface(o, name) {
    const I = K[name];
    try {
      if (I && typeof I.Symbol === 'string') o[I.Symbol] = true;
    } catch (e) {}
  }
  const isRequest = (conv) => requestPreviews.has(conv);

  /**
   * Answer a request, as its buttons do: on the Requests page Accept, or Delete / Block and their confirmation
   * dialogs; X's list answers one-to-one requests only, so a group's (and the fallback) is the conversation's own bar:
   * Accept, or Decline / Block and then their confirmations. Waits for it to leave the requests.
   */
  async function cmdAnswer(cmd) {
    if (requestsComp) emitRequests(true);
    if (!isRequest(cmd.conv)) throw new Error('That request is not waiting any more');
    const cid = convIdObj(cmd.conv);
    const group = groupOf(cid, cmd.conv) === true;
    const R = K.MessageRequestsEvent;
    if (R && !group) {
      const via = requestsComp ? 'list' : 'page';
      if (requestsComp) await answerInList(requestsComp, R, cid, cmd);
      else await onRequestsPage((c) => answerInList(c, R, cid, cmd));
      requestPreviews.delete(cmd.conv);
      if (requestsComp) emitRequests(true);
      return { ok: true, via, group };
    }
    return answerInConversation(cmd, group);
  }
  /** On the Requests list: Accept, or Delete / Block and the dialog's confirmation; then wait for it to leave the list. */
  async function answerInList(comp, R, cid, cmd) {
    const gone = () => !arr(get(stateOf(comp), 'previews')).some((x) => idOf(first(x, ['conversationId'])) === cmd.conv || idOf(get(get(x, 'preview'), 'conversationId')) === cmd.conv);
    if (gone()) throw new Error('That request is not waiting any more');
    if (cmd.answer === 'accept') fire(comp, new R.AcceptRequestClicked(cid));
    else {
      fire(comp, cmd.answer === 'block' ? new R.BlockRequestClicked(cid) : new R.DeleteRequestClicked(cid));
      const key = cmd.answer === 'block' ? 'confirmBlockConvId' : 'confirmDeleteConvId';
      await waitFor(() => get(stateOf(comp), key), 4000, 'the confirmation').catch(() => {
        throw new Error('X did not ask to confirm that');
      });
      await sleep(human(300, 700));
      fire(comp, get(R, cmd.answer === 'block' ? 'ConfirmBlock' : 'ConfirmDelete'));
    }
    const ok = await waitFor(gone, 20_000, 'the request to go').catch(() => null);
    if (!ok) throw new Error('X did not take the answer (the request is still there)');
  }
  /** In the conversation (a group's request, or without the list's events): its bar's Accept, or Decline / Block and confirm. */
  async function answerInConversation(cmd, group) {
    const D = need('DmEvent');
    if (group && cmd.answer !== 'accept') throw new Error('X answers a group request only with Accept');
    await withConversation(cmd.conv, async (dm) => {
      const step = cmd.answer === 'accept' ? 'AcceptMessageRequest' : cmd.answer === 'block' ? 'BlockMessageRequest' : 'DeclineMessageRequest';
      const ev = get(D, step);
      if (!ev || typeof ev !== 'object') throw new Error(`X changed: ${step} was not found`);
      fire(dm, ev);
      if (cmd.answer !== 'accept') {
        await sleep(human(300, 700));
        const confirm = get(D, cmd.answer === 'block' ? 'ConfirmBlockMessageRequest' : 'ConfirmDeclineMessageRequest');
        if (!confirm || typeof confirm !== 'object') throw new Error('X changed: the confirmation was not found');
        fire(dm, confirm);
      }
      await waitFor(() => {
        scan();
        const st = valueOf(get(dm, 'state'));
        const trust = stateName(get(get(st, 'messageRequest'), 'trustState'));
        return !dms.has(cmd.conv) || (cmd.answer === 'accept' && trust && trust !== 'RequestReceived');
      }, 20_000, 'X to take the answer').catch(() => {
        throw new Error('X did not take the answer');
      });
    });
    requestPreviews.delete(cmd.conv);
    if (requestsComp) emitRequests(true);
    return { ok: true, via: 'dm', group };
  }

  // --------------------------------------------------------------- New message: a one-to-one, a group
  /** New message's component, made as the dialog makes it, with the callbacks for going back and opening a conversation. */
  async function withNewDm(f) {
    const g = found.graph;
    const N = K.NewDmEvent;
    if (!g || !fn(get(g, 'newDmComponent')) || !N) throw new Error('X changed: New message was not found');
    const c = cancellation();
    const opened = { value: null };
    const comp = get(g, 'newDmComponent').call(g, c, undefined, undefined, () => {}, (cid) => {
      opened.value = cid;
    });
    const toasts = followToasts(comp);
    try {
      return await f(comp, N, opened, toasts);
    } finally {
      toasts.stop();
      c.cancel();
    }
  }
  /** The one-to-one with someone: picked in New message's search, which opens it (nothing is made until the first message). */
  async function cmdOpenDirect(cmd) {
    if (hooks.openDirect.via === 'id' || !cmd.handle) {
      if (!selfId) throw new Error('who this account is is not known yet');
      if (!cmd.peer) throw new Error('X needs their user id or handle');
      return { conv: oneOnOneId(selfId, cmd.peer), via: 'id' };
    }
    return withNewDm(async (comp, N, opened) => {
      const s = await searchFor(comp, N, cmd.handle, cmd.peer);
      const user = suggestionUser(s);
      if (get(user, 'canSendMessage') === false) throw new Error(`X does not let you message them${reasonOf(get(user, 'cannotMessageReason'))}`);
      await sleep(human(200, 500));
      fire(comp, new N.SuggestionClicked(s));
      const cid = await waitFor(() => opened.value, 10_000, 'the conversation to open');
      return { conv: idOf(cid), peer: userIdOf(user), via: 'search' };
    });
  }
  /** XChat's one-to-one id: the two user ids, the lower first (its XConversationId rule). */
  function oneOnOneId(a, b) {
    try {
      return BigInt(a) <= BigInt(b) ? `${a}:${b}` : `${b}:${a}`;
    } catch (e) {
      return a < b ? `${a}:${b}` : `${b}:${a}`;
    }
  }
  const selectedIds = (st, key) => {
    const out = new Set();
    for (const [k, v] of entries(get(st, key))) {
      const a = idOf(k) || userIdOf(v);
      if (a) out.add(a);
    }
    return out;
  };
  /** Create a group, as New message → Create a group: each person from its search, then Create; a name after, on Edit Group. */
  async function cmdCreateGroup(cmd) {
    const made = await withNewDm(async (comp, N, opened, toasts) => {
      fire(comp, get(N, 'CreateAGroupItemClicked'));
      await waitFor(() => get(stateOf(comp), 'isCreateGroupMode'), 4000, 'Create a group');
      const added = [];
      const failed = [];
      for (const p of cmd.people) {
        await sleep(human(400, 900));
        let s;
        try {
          s = await searchFor(comp, N, p.handle, p.id);
        } catch (e) {
          failed.push({ id: p.id, reason: e.message });
          continue;
        }
        const user = suggestionUser(s);
        if (get(user, 'canBeAddedToGroup') === false) {
          failed.push({ id: p.id, reason: `X does not let you add them to a group${reasonOf(get(user, 'cannotBeAddedToGroupReason'))}` });
          continue;
        }
        fire(comp, new N.SuggestionClicked(s));
        const ok = await waitFor(() => selectedIds(stateOf(comp), 'selectedGroupUsers').has(p.id), 4000, 'them to be picked').catch(() => null);
        if (ok) added.push(p.id);
        else failed.push({ id: p.id, reason: 'X did not pick them' });
      }
      if (!added.length) throw new Error(failed.length ? `X would not put anyone in it: ${failed[0].reason}` : 'Nobody to put in the group');
      await sleep(human(400, 900));
      toasts.last = null;
      fire(comp, get(N, 'CreateButtonClicked'));
      const cid = await waitFor(() => {
        if (opened.value) return opened.value;
        if (toasts.last && !get(stateOf(comp), 'isCreateConversationCallInProgress')) throw new Error(`X did not make the group (${toasts.last})`);
        return null;
      }, 45_000, 'X to make the group').catch((e) => {
        throw new Error(/X did not/.test(e.message) ? e.message : 'X did not make the group');
      });
      return { conv: idOf(cid), cid, added, failed };
    });
    const notes = [];
    const name = (cmd.name || '').trim();
    if (name) {
      await sleep(human(800, 1500));
      try {
        await editGroup(made.conv, { title: name }, made.cid);
      } catch (e) {
        notes.push(`Made, but X did not take its name: ${e.message}`);
      }
    }
    return { conv: made.conv, added: made.added, failed: made.failed, notes };
  }

  // --------------------------------------------------------------- a group's screens
  /** The conversation's container (the client's per-conversation graph), as a group's info page makes one. */
  async function withContainer(conv, f, cid) {
    const g = found.graph;
    if (!g || !fn(get(g, 'convComponentContainer'))) throw new Error('X changed: the conversation container was not found');
    cid = cid || convIdObj(conv);
    const container = get(g, 'convComponentContainer').call(g, cid);
    try {
      return await f(container, cid);
    } finally {
      try {
        fn(get(container, 'dispose')) && get(container, 'dispose').call(container);
      } catch (e) {}
    }
  }
  /** Add people, as its screen: each from its search (in it already counts as added), then Done. */
  async function cmdAddMembers(cmd) {
    const A = need('AddGroupParticipantsEvent');
    return withContainer(cmd.conv, async (container, cid) => {
      const make = get(container, 'addGroupParticipantsComponent');
      if (!fn(make)) throw new Error('X changed: Add people was not found');
      const c = cancellation();
      const done = { value: false };
      const cb = plain({
        onFinished() {
          done.value = true;
        },
      });
      markInterface(cb, 'AddGroupParticipantsCallbacks');
      const comp = make.call(container, c, cid, cb);
      const toasts = followToasts(comp);
      try {
        const added = [];
        const failed = [];
        const picked = [];
        for (const p of cmd.people) {
          await sleep(human(400, 900));
          let s;
          try {
            s = await searchFor(comp, A, p.handle, p.id);
          } catch (e) {
            failed.push({ id: p.id, reason: e.message });
            continue;
          }
          if (get(s, 'alreadyParticipant') === true) {
            added.push(p.id);
            continue;
          }
          const user = suggestionUser(s);
          if (get(user, 'canBeAddedToGroup') === false) {
            failed.push({ id: p.id, reason: `X does not let you add them to a group${reasonOf(get(user, 'cannotBeAddedToGroupReason'))}` });
            continue;
          }
          fire(comp, new A.UserRowClicked(s));
          const ok = await waitFor(() => selectedIds(stateOf(comp), 'selectedUserIds').has(p.id), 4000, 'them to be picked').catch(() => null);
          if (ok) picked.push(p.id);
          else failed.push({ id: p.id, reason: 'X did not pick them' });
        }
        if (picked.length) {
          await sleep(human(400, 900));
          fire(comp, get(A, 'DoneClicked'));
          await waitFor(() => {
            if (done.value) return true;
            if (toasts.last && !get(stateOf(comp), 'isCallingApi')) throw new Error(`X did not add them (${toasts.last})`);
            return false;
          }, 30_000, 'X to add them').catch((e) => {
            throw new Error(/X did not/.test(e.message) ? e.message : 'X did not add them');
          });
          added.push(...picked);
        }
        return { added, failed };
      } finally {
        toasts.stop();
        c.cancel();
      }
    });
  }
  /** Edit Group: a new name and/or description typed in, then Save, as its screen. */
  async function editGroup(conv, change, cid) {
    const E = need('EditGroupMetadataEvent');
    return withContainer(conv, async (container, id) => {
      const make = get(container, 'editGroupMetadataComponent');
      if (!fn(make)) throw new Error('X changed: Edit Group was not found');
      const c = cancellation();
      const done = { value: false };
      const cb = plain({
        onFinished() {
          done.value = true;
        },
      });
      markInterface(cb, 'EditGroupMetadataCallbacks');
      const comp = make.call(container, c, id, cb);
      const toasts = followToasts(comp);
      try {
        await waitFor(() => get(stateOf(comp), 'metadata') || get(stateOf(comp), 'currentTitle') != null, 8000, 'Edit Group to load').catch(() => null);
        if (change.title != null) fire(comp, new E.TitleTextUpdated(change.title));
        if (change.description != null) fire(comp, new E.DescriptionTextUpdated(change.description));
        await waitFor(() => get(stateOf(comp), 'saveButtonEnabled'), 4000, 'Save').catch(() => {
          const st = stateOf(comp);
          throw new Error(numOf(get(st, 'descriptionCharactersRemaining')) < 0 ? 'X says the description is too long' : 'X did not offer to save that');
        });
        await sleep(human(300, 700));
        toasts.last = null;
        fire(comp, get(E, 'SaveButtonClicked'));
        await waitFor(() => {
          if (done.value) return true;
          if (toasts.last) throw new Error(`X did not save it (${toasts.last})`);
          return false;
        }, 20_000, 'X to save it').catch((e) => {
          throw new Error(/X did not/.test(e.message) ? e.message : 'X did not save it');
        });
        return { ok: true };
      } finally {
        toasts.stop();
        c.cancel();
      }
    }, cid);
  }
  /** What the inbox row says of a conversation: its settings and who is in it, with who runs it. */
  function cmdAbout(cmd) {
    const p = previewObjects.get(cmd.conv) || requestPreviews.get(cmd.conv);
    if (!p) throw new Error('X does not list this conversation in its inbox');
    const md = metaOf(p);
    const attrs = get(md, 'attributes');
    const people = [];
    for (const x of arr(first(md, ['sortedParticipants', 'currentParticipants'])).slice(0, 500)) {
      const id = idOf(get(x, 'userId')) || userIdOf(x);
      if (id) people.push({ id, admin: get(x, 'isAdmin') === true, current: get(x, 'isCurrentMember') !== false });
    }
    const me = get(md, 'selfParticipantIfCurrentMember');
    const raw = convRaw(p, true);
    return {
      conv: cmd.conv,
      group: raw ? raw.group : null,
      legacy: raw ? raw.legacy : null,
      request: isRequest(cmd.conv),
      title: strOf(get(attrs, 'customTitle')),
      description: strOf(get(attrs, 'customDescription')),
      avatarUrl: urlOf(get(attrs, 'customAvatarUrl')),
      muted: boolOf(get(attrs, 'muted')),
      ttl: numOf(get(attrs, 'defaultTtl')),
      adminOnlyEditGroupInfo: boolOf(get(attrs, 'adminOnlyEditGroupInfo')),
      adminOnlyAddMembers: boolOf(get(attrs, 'adminOnlyAddMembers')),
      adminOnlySendMessages: boolOf(get(attrs, 'adminOnlySendMessages')),
      participants: people,
      member: me != null ? true : people.length ? people.some((x) => x.id === selfId) : null,
      selfAdmin: me != null ? get(me, 'isAdmin') === true : people.some((x) => x.id === selfId && x.admin),
      users: raw ? raw.users : [],
    };
  }

  // --------------------------------------------------------------- typing
  /**
   * Say you are typing, as typing does: a character into the open conversation's composer and out again (its
   * UserChangedText; the core's typing handler sends at most one indicator every few seconds). Never over a draft
   * that is already there.
   */
  async function cmdTyping(cmd) {
    return withConversation(cmd.conv, async (dm) => {
      const C = need('ChatComposerEvent');
      const comp = composerOf(dm);
      if (!comp) return { ok: false, why: 'no composer' };
      const st = composerState(dm);
      if (strOf(get(st, 'text'))) return { ok: false, why: 'a draft is there' };
      onEvent(comp, new C.UserChangedText(' ', 1));
      await sleep(human(150, 350));
      if (strOf(get(composerState(dm), 'text')) === ' ') onEvent(comp, new C.UserChangedText('', 0));
      return { ok: true };
    }, { keepMs: 15_000 });
  }

  // --------------------------------------------------------------- forwarding
  /**
   * Forward a message, as its Forward action: the conversation's MessageActionClick with the Forward the message's
   * actions offer, then the dialog: the target from its suggestions (searched by name when it is not among the
   * first), an optional note, and Send.
   */
  async function cmdForward(cmd) {
    return withConversation(cmd.conv, async (dm) => {
      const D = need('DmEvent');
      const FE = need('ForwardMessageEvent');
      const item = findItem(dm, cmd.conv, cmd.message);
      if (!item) throw new Error('the message is not loaded in this conversation');
      let action = null;
      try {
        const acts = actionsFor(dm, item);
        for (const a of [...arr(get(acts, 'rail')), ...arr(get(acts, 'overflow'))]) if (kname(a) === 'Forward' && knames(a).includes('ChatMessageAction')) action = a;
      } catch (e) {}
      if (!action) {
        const A = K.ChatMessageAction;
        if (!A || !fn(A.Forward)) throw new Error('X does not offer to forward this message');
        action = new A.Forward(item, null);
      }
      fire(dm, new D.MessageActionClick(action));
      const fc = await waitFor(() => {
        const c = get(dm, 'forwardComponent');
        return c && get(stateOf(c), 'forwardedMessage') ? c : null;
      }, 6000, 'the forward dialog').catch(() => {
        throw new Error('X did not open its forward dialog');
      });
      const close = () => {
        try {
          fire(fc, get(FE, 'BackButtonClicked'));
        } catch (e) {}
      };
      const match = (s) => {
        const r = get(s, 'result');
        const inbox = get(r, 'inboxItem');
        const id = idOf(get(inbox, 'conversationId')) || idOf(get(get(inbox, 'preview'), 'conversationId'));
        if (id) return id === cmd.to;
        const u = get(r, 'user');
        return !!u && !!cmd.peer && userIdOf(u) === cmd.peer;
      };
      let s = arr(get(stateOf(fc), 'suggestions')).find(match);
      if (!s && cmd.query) {
        fire(fc, new FE.QueryChanged(cmd.query));
        s = await waitFor(() => arr(get(stateOf(fc), 'suggestions')).find(match), 10_000, 'the conversation among the suggestions').catch(() => null);
      }
      if (!s) {
        close();
        throw new Error('X does not offer that conversation to forward to');
      }
      await sleep(human(200, 500));
      fire(fc, new FE.SelectSuggestion(s));
      await waitFor(() => arr(get(stateOf(fc), 'selectedSuggestions')).length, 4000, 'it to be picked').catch(() => {
        close();
        throw new Error('X did not pick that conversation');
      });
      if (cmd.note) fire(fc, new FE.UserChangedText(cmd.note, cmd.note.length));
      await sleep(human(300, 700));
      fire(fc, get(FE, 'SendButtonClicked'));
      await waitFor(() => !get(stateOf(fc), 'forwardedMessage') || !get(valueOf(get(dm, 'state')), 'showingForwardMessageDialog'), 20_000, 'the forward to go').catch(() => {
        throw new Error('X did not send the forward');
      });
      return { ok: true };
    });
  }

  /** Which of these the page offers, from the classes and the graph found (called with classesChanged). */
  function gapsChanged() {
    const g = found.graph;
    const via = (k) => KVia[k] || 'module';
    const R = K.MessageRequestsEvent;
    const D = K.DmEvent;
    const N = K.NewDmEvent;
    const graphHas = (m) => !!g && fn(get(g, m));
    const reqVia = graphHas('messageRequestsComponent') ? 'graph' : 'page';
    mark('requests', !!(g && R && fn(R.AcceptRequestClicked)), reqVia);
    mark('answer', !!((R && fn(R.AcceptRequestClicked) && fn(R.DeleteRequestClicked) && fn(R.BlockRequestClicked)) || (D && get(D, 'AcceptMessageRequest'))), R && fn(R.AcceptRequestClicked) ? `list:${via('MessageRequestsEvent')}` : 'dm');
    const newDm = graphHas('newDmComponent') && !!N && fn(N.QueryChanged) && fn(N.SuggestionClicked);
    mark('openDirect', newDm || !!selfId, newDm ? 'search' : 'id');
    mark('createGroup', newDm && 'CreateAGroupItemClicked' in N && 'CreateButtonClicked' in N, 'newDm');
    mark('addMembers', graphHas('convComponentContainer') && !!K.AddGroupParticipantsEvent, 'container');
    mark('groupInfo', graphHas('convComponentContainer') && !!K.EditGroupMetadataEvent, 'container');
    mark('typing', !!(K.ChatComposerEvent && fn(K.ChatComposerEvent.UserChangedText)), 'composer');
    mark('forward', !!(D && fn(D.MessageActionClick) && K.ForwardMessageEvent), K.ChatMessageAction ? 'action' : 'action+new');
  }

  // ------------------------------------------------------------- diagnostics
  // Shapes only: Kotlin class names, key names, the types of values, counts. Never a value.
  const readable = (k) => /^[a-z][A-Za-z0-9]{2,}$/.test(k) && !/_\d+$/.test(k);
  function typeTag(v) {
    if (v === null) return 'null';
    if (v === undefined) return 'undefined';
    const t = typeof v;
    if (t === 'function') return kclassName(v) ? `class:${kclassName(v)}` : 'fn';
    if (t !== 'object') return t;
    if (isFlow(v)) return `flow:${kname(get(v, 'state')) || typeTag(get(v, 'state'))}`;
    if (Array.isArray(v)) return `array(${v.length})`;
    const asList = fn(get(v, 'asJsReadonlyArrayView')) ? arr(v) : null;
    if (asList) return `list(${asList.length})`;
    if (fn(get(v, 'asJsReadonlyMapView'))) return `map(${entries(v).length})`;
    const n = kname(v);
    if (n && typeof get(v, 'ordinal') === 'number') return `enum:${n}.${enumName(v)}`;
    return n ? `obj:${n}` : 'obj';
  }
  function keysOf(v) {
    const out = new Set();
    try {
      for (const k of Object.keys(v)) if (readable(k)) out.add(k);
      let p = Object.getPrototypeOf(v);
      for (let i = 0; p && p !== Object.prototype && i < 5; i++, p = Object.getPrototypeOf(p)) {
        for (const [k, d] of Object.entries(Object.getOwnPropertyDescriptors(p))) if (k !== 'constructor' && readable(k) && (d.get || fn(d.value))) out.add(k);
      }
    } catch (e) {}
    return [...out].sort();
  }
  function shapeOf(v, depth) {
    if (!v || typeof v !== 'object') return typeTag(v);
    const out = { class: kname(v), parents: knames(v).slice(1), keys: {} };
    for (const k of keysOf(v).slice(0, 120)) {
      const x = get(v, k);
      out.keys[k] = depth > 0 && x && typeof x === 'object' && !isFlow(x) && !Array.isArray(x) && !fn(get(x, 'asJsReadonlyArrayView')) ? shapeOf(x, depth - 1) : typeTag(x);
    }
    return out;
  }
  /**
   * A string's kind, never its text: a link's host when it is one of X's own, else that it is a link, an address of
   * another scheme (the scheme alone), a key or path (its outline), digits or words.
   */
  function strTag(v) {
    if (/^https?:\/\//.test(v)) {
      try {
        const h = new URL(v).hostname;
        return /(^|\.)(twimg\.com|x\.com|twitter\.com|t\.co)$/.test(h) ? `url:${h}` : 'url';
      } catch (e) {
        return 'url';
      }
    }
    if (/^(blob|data):/.test(v)) return v.slice(0, 4);
    // An address of another kind (a file the client keeps, a scheme of its own): its scheme, or that it is a path.
    const scheme = /^([a-z][a-z0-9+.-]{1,15}):\/\//i.exec(v);
    if (scheme) return `scheme:${scheme[1].toLowerCase()}`;
    // Something written like a key or a path (plain letters, digits and `. _ : / = -` only, with a `/`): its
    // outline, each run of letters as `a` and of digits as `9`. Nothing of what it says is left.
    if (/^[A-Za-z0-9._:/=-]{8,400}$/.test(v) && v.includes('/')) return `like:${v.replace(/[A-Za-z]+/g, 'a').replace(/\d+/g, '9').slice(0, 40)}`;
    if (/^\d+$/.test(v)) return `digits(${v.length})`;
    return v ? 'string' : 'string(0)';
  }
  /** As shapeOf, and into lists (their first element) and strings (strTag): what a kind this hook does not read holds. */
  function deepShape(v, depth) {
    if (typeof v === 'string') return strTag(v);
    if (!v || typeof v !== 'object' || isFlow(v)) return typeTag(v);
    const list = Array.isArray(v) ? v : fn(get(v, 'asJsReadonlyArrayView')) ? arr(v) : null;
    if (list) return list.length && depth > 0 ? { list: list.length, of: deepShape(list[0], depth - 1) } : `list(${list.length})`;
    if (typeof get(v, 'ordinal') === 'number') return typeTag(v);
    const keys = keysOf(v).filter((k) => !fn(get(v, k)));
    if (!keys.length || depth <= 0) return typeTag(v);
    const out = { class: kname(v), keys: {} };
    for (const k of keys.slice(0, 80)) out.keys[k] = deepShape(get(v, k), depth - 1);
    return out;
  }
  /**
   * One shape per Kotlin class among a conversation's items and what hangs off them (attachments, the reply and
   * forward previews, a call card, text entities, the message's info, a notice's contents), so a kind this hook does
   * not read yet still shows what it holds.
   */
  function itemShapes(items) {
    const out = {};
    const take = (group, v, depth) => {
      if (!v || typeof v !== 'object') return;
      const n = `${group}:${kname(v) || 'plain'}`;
      if (out[n] || Object.keys(out).length >= 80) return;
      out[n] = deepShape(v, depth);
    };
    for (const it of items) {
      take('item', it, 1);
      for (const a of arr(get(it, 'attachments')).slice(0, 8)) take('attachment', a, 4);
      take('reply', get(it, 'replyPreview'), 3);
      take('forward', get(it, 'forwardedMessage'), 3);
      take('call', get(it, 'avCallCard'), 2);
      take('info', get(it, 'messageInfo'), 3);
      take('contents', get(it, 'contents'), 3);
      take('sender', get(it, 'senderInfo'), 2);
      take('grok', get(it, 'grokReply'), 2);
      take('booking', get(it, 'bookingLink'), 2);
      take('response', get(it, 'responseState'), 2);
      take('status', get(it, 'status'), 2);
      for (const e of arr(get(it, 'textEntities')).slice(0, 20)) take('entity', e, 2);
      for (const e of arr(get(it, 'editHistory')).slice(0, 2)) take('edit', e, 2);
      for (const e of arr(get(it, 'ctas')).slice(0, 4)) take('cta', e, 2);
      for (const r of arr(get(it, 'reactions')).slice(0, 2)) take('reaction', r, 2);
    }
    return out;
  }
  function diagnose() {
    scan();
    const listState = found.list ? valueOf(get(found.list, 'state')) : null;
    const previews = listState ? arr(first(listState, ['previews', 'previewItems'])) : [];
    const open = [];
    for (const [conv, e] of dms) {
      const { st, ci, items } = chatItems(e.dm);
      const kinds = {};
      for (const it of items) kinds[kname(it) || 'plain'] = (kinds[kname(it) || 'plain'] || 0) + 1;
      const firstMsg = items.find(isMessage);
      open.push({
        conv,
        via: e.via,
        quiet: quiet.has(conv),
        component: shapeOf(e.dm, 0),
        state: shapeOf(st, 0),
        chatItems: shapeOf(ci, 0),
        itemKinds: kinds,
        message: firstMsg ? shapeOf(firstMsg, 1) : null,
        shapes: itemShapes(items),
        toolbar: deepShape(get(st, 'toolbarState'), 2),
        request: deepShape(get(st, 'messageRequest'), 2),
        readOnly: deepShape(get(st, 'readOnlyReason'), 2),
        composer: shapeOf(composerState(e.dm), 0),
        rightButton: typeTag(get(composerState(e.dm), 'rightButton')),
      });
    }
    // The event classes' subclasses by name, and how many arguments the ones used here take (a changed signature shows).
    const USED = {
      DmEvent: ['ScrolledToTop', 'VisibleReadableItemsChanged', 'ReplyToMessageClicked', 'ReactionPickerItemClick', 'DeleteMessageForAll', 'ResolveMediaImmediately', 'BackButtonClicked'],
      ChatComposerEvent: ['UserChangedText', 'RightButtonClicked', 'StartEditingMessage', 'StartReplyingToMessage', 'OnFileAttached'],
      ConversationListEvent: ['RowClicked', 'ScrolledToBottomOfConversations'],
      MessageRequestsEvent: ['AcceptRequestClicked', 'DeleteRequestClicked', 'BlockRequestClicked', 'ConfirmDelete', 'ConfirmBlock', 'ScrolledToBottom'],
      NewDmEvent: ['QueryChanged', 'SuggestionClicked', 'CreateAGroupItemClicked', 'CreateButtonClicked'],
      AddGroupParticipantsEvent: ['QueryChanged', 'UserRowClicked', 'DoneClicked'],
      EditGroupMetadataEvent: ['TitleTextUpdated', 'DescriptionTextUpdated', 'SaveButtonClicked'],
      ForwardMessageEvent: ['QueryChanged', 'SelectSuggestion', 'UserChangedText', 'SendButtonClicked', 'BackButtonClicked'],
      ChatMessageAction: ['Forward', 'DeleteForAll'],
    };
    const classes = {};
    for (const k of Object.keys(K)) {
      const c = K[k];
      if (!c) {
        classes[k] = null;
        continue;
      }
      const out = { via: KVia[k], class: kclassName(c), arity: c.length };
      if (USED[k]) {
        let names = [];
        try {
          names = Object.getOwnPropertyNames(c).filter((n) => /^[A-Z][A-Za-z0-9]+$/.test(n)).sort();
        } catch (e) {}
        out.subclasses = names;
        out.used = {};
        for (const n of USED[k]) {
          const d = Object.getOwnPropertyDescriptor(c, n);
          out.used[n] = !d ? 'missing' : d.get ? 'object' : fn(d.value) ? `class(${d.value.length})` : typeof d.value;
        }
      }
      classes[k] = out;
    }
    return {
      hook: HOOK_VERSION,
      page: { state: pageState(), path: location.pathname, pinComponent: kname(pinComponent) },
      react: { renderers, roots: rootCount(), fibers: counts.fibers, commits: counts.commits, scans: counts.scans, providers: Object.fromEntries(providerKinds) },
      graph: found.graph ? { via: hooks.graph.via, class: kname(found.graph), keys: keysOf(found.graph) } : null,
      modules: { loaded: chunkUrls.size, core: coreUrl ? fileOf(coreUrl) : null, coreVia, scanned: [...scannedUrls].map(fileOf), xchat: [...chunkUrls].filter((u) => /\/xchat\//.test(u)).length },
      classes,
      inbox: found.list
        ? { via: found.listVia, component: shapeOf(found.list, 0), state: shapeOf(listState, 0), previews: previews.length, preview: previews[0] ? shapeOf(previews[0], 2) : null }
        : null,
      requests: requestsComp || found.requestsUi ? { via: requestsComp ? 'graph' : 'page', state: shapeOf(stateOf(requestsComp || found.requestsUi), 0), previews: requestPreviews.size, signal: listState ? requestsSignal(listState).known : null } : null,
      graphFactories: found.graph ? ['messageRequestsComponent', 'newDmComponent', 'convComponentContainer'].filter((m) => fn(get(found.graph, m))) : [],
      open,
      hooks: selfTest().hooks,
      counts: { readsHeld: counts.readsHeld, readsSent: counts.readsSent, events: counts.events, dropped: counts.dropped },
      feed: feedDiagnose(),
    };
  }


  // ===================================================================== the feed
  // Signed in, x.com is X's own client, "responsive-web" (webpack, React, Redux with redux-thunk), with the XChat embed
  // drawn inside it. Its notifications and profiles are read through its own endpoint factories, called the way the
  // page calls them, so each request is the one the Notifications tab or a profile makes (same variables, features,
  // headers): nothing here builds a query.
  //
  //   - webpack: the runtime's require, from a chunk pushed onto `webpackChunk_twitter_responsive_web` (the runtime runs
  //     a chunk's function with its require); the chunk leaves the list again at once.
  //   - store: the Redux store, from react-redux's context value `{ store, subscription }` in the fiber trees (a
  //     provider's value or the Provider's memo: `provider`), or any value of a Redux store's shape (`shape`).
  //   - endpoints: the thunk's extra argument, `store.dispatch((dispatch, getState, extra) => extra)`: no action reaches
  //     a reducer. Its `api` (or itself) has `withEndpoint(factory)`, which hands the factory the page's API client.
  //   - notifications: the Notifications tab's timeline module (`getCreationOptions().network`: `getEndpoint(api)` is
  //     `api.withEndpoint(factory).fetchNotifications`, `getEndpointParams` its variables). Its chunk is lazy: loaded
  //     by the route's own loader (a module that loads the tab's chunks with `require.e` and requires the module), as
  //     opening the tab would (`loader`); found already loaded when the tab was opened (`module`). The module's other
  //     export, `updateLastSeenCursor`, marks notifications seen and is never called.
  //   - profiles: the factories with `fetchOneUser:(` (UserByRestId) and `fetchUserTweets:(` (UserTweets, the Posts
  //     tab), found by those words in the module sources (read with the page's untouched toString).
  //   - posts: the factory with `fetchTweetDetail:(` (TweetDetail, a post's page: what it answers and its replies),
  //     found the same way and called as opening a post calls it. It resolves to the conversation's URT timeline.
  //   - actions: the tweet actions factory (`sendTweet:function(`, with `unretweet(` in the same source): what a post's
  //     buttons and the composer call: like/unlike (FavoriteTweet, UnfavoriteTweet), retweet/unretweet (CreateRetweet,
  //     DeleteRetweet) and sendTweet (CreateTweet, or CreateNoteTweet for a long post). Called only when a command asks.
  //   - reactors: the factory with `fetchLikedBy:(` (Favoriters, Retweeters: a post's Likes and Reposts tabs). Its
  //     chunk is lazy (the TweetActivity route's, shared with QuoteTweetActivity; also TweetEditHistory's): loaded at
  //     the first `reactors` command by the route's own loader, as opening a post's likes would (`loader`), or found
  //     already loaded (`module`). `pending` until then.
  //   - home: the factory with `fetchHomeLatest(` and `home_timeline_urt` (HomeTimeline: For you; HomeLatestTimeline:
  //     Following). Its chunk is lazy (`shared~bundle.Compose~bundle.HomeTimeline~bundle.LoggedInMain`, also in
  //     `loader.WideLayout` and others): found loaded (`module`), else loaded at the first `home` read by the route's
  //     loader with a chunk named `bundle.HomeTimeline`, as opening Home would (`loader`). `pending` until then.
  //   - upload: the composer's media uploader, the export whose source has `imageCategory` and `withMediaUploadMetrics`
  //     (`upload(file, options)` → `{ mediaId, mediaKey }`: INIT, APPEND, FINALIZE and STATUS until processed), in a
  //     module found by `imageCategory`. Lazy (the reply composer's chunk): found loaded (`module`), else loaded at the
  //     first post with media by the composer's own lazy-component loader (`loader`). `pending` until then.
  //
  // What comes back is forwarded as a whitelisted copy (FEED_KEYS: the fields feed.ts reads), the rest dropped.
  const CHUNKS = 'webpackChunk_twitter_responsive_web';
  const FEED_HOOKS = ['webpack', 'store', 'endpoints', 'notifications', 'profiles', 'posts', 'actions', 'reactors', 'home', 'upload', 'people', 'cards', 'follows'];
  for (const n of FEED_HOOKS) hooks[n] = { ok: false, via: null };
  // Found at the first read (its chunk loads then), not before.
  hooks.notifications.via = 'pending';
  hooks.reactors.via = 'pending';
  hooks.home.via = 'pending';
  hooks.upload.via = 'pending';
  hooks.follows.via = 'pending';
  const feed = { req: null, store: null, api: null, apiVia: null, notif: null, users: null, tweets: null, detail: null, actions: null, reactors: null, home: null, upload: null, people: null, follows: null, followsOps: {}, lastRelation: null, cards: null, lastVote: null, lastNotifications: null, lastUser: null, lastTweets: null, lastDetail: null, lastAct: null, lastCreated: null, lastReactors: null, lastHome: null, lastLikes: null, lastDeleted: null, lastUpload: null, lastFollows: null, loaderChunk: null, notifChunks: null, reactorsChunk: null, reactorsChunks: null, homeChunk: null, homeChunks: null, followsChunk: null, followsChunks: null, uploadChunk: null, uploadLoaders: null, uploadChunks: null, uploadTried: null, uploadWords: null, media: null, mediaItems: null, lastMediaAdd: null, lastMediaUpload: null, uploadKey: null, uploadKeys: null };
  const srcOf = (f) => {
    try {
      return cloak.textOf(f) || '';
    } catch (e) {
      return '';
    }
  };

  function wpRequire() {
    if (feed.req) return feed.req;
    let chunks = null;
    try {
      chunks = window[CHUNKS];
    } catch (e) {}
    if (!chunks || !fn(get(chunks, 'push'))) return null;
    const probe = [
      [Symbol()],
      {},
      (r) => {
        if (fn(r) && r.m && typeof r.m === 'object') feed.req = r;
      },
    ];
    try {
      chunks.push(probe);
    } catch (e) {}
    try {
      const i = chunks.lastIndexOf(probe);
      if (i >= 0) chunks.splice(i, 1);
    } catch (e) {}
    if (feed.req) mark('webpack', true, 'chunk');
    return feed.req;
  }

  const triedStores = new WeakSet();
  const isStore = (s) => !!s && typeof s === 'object' && fn(get(s, 'dispatch')) && fn(get(s, 'getState')) && fn(get(s, 'subscribe')) && fn(get(s, 'replaceReducer'));
  /** Each value the fiber scan meets: the Redux store, by react-redux's context value or by its shape. */
  function feedOffer(v, where) {
    if (feed.api && hooks.store.via === 'provider') return;
    try {
      // react-redux's context value, `{ store, subscription }`: as a provider's value, or the Provider's useMemo.
      const inCtx = where === 'provider' || 'subscription' in v ? get(v, 'store') : null;
      const s = isStore(inCtx) ? inCtx : isStore(v) ? v : null;
      if (!s) return;
      const via = s === inCtx ? 'provider' : 'shape';
      if (feed.store === s) {
        if (via === 'provider') mark('store', true, via);
        return;
      }
      if (feed.api || triedStores.has(s)) return;
      triedStores.add(s);
      // The store whose thunk hands out the page's API (another Redux store, without it, is not the one).
      const api = thunkApi(s);
      if (!api && feed.store) return;
      feed.store = s;
      mark('store', true, via);
      if (api) {
        feed.api = api[0];
        feed.apiVia = api[1];
        mark('endpoints', true, api[1]);
      }
    } catch (e) {}
  }
  function thunkApi(store) {
    let extra = null;
    try {
      extra = store.dispatch((d, g, x) => x);
    } catch (e) {
      return null;
    }
    if (!extra || typeof extra !== 'object') return null;
    if (fn(get(extra, 'withEndpoint'))) return [extra, 'thunk'];
    const api = get(extra, 'api');
    if (api && fn(get(api, 'withEndpoint'))) return [api, 'thunk.api'];
    return null;
  }

  // Module sources are read once each (a set of the ids looked at), for the words below.
  const MARKS = { users: 'fetchOneUser:(', tweets: 'fetchUserTweets:(', detail: 'fetchTweetDetail:(', actions: 'sendTweet:function(', reactors: 'fetchLikedBy:(', notifications: 'fetchNotifications:(', home: 'fetchHomeLatest(', people: '"friendships/create"', cards: 'customActions:{vote:', upload: 'imageCategory', media: 'Media has no uploader', mediaKinds: 'TweetImage:"tweet_image"', follows: 'fetchFollowersYouKnow', followsAlt: 'fetchFollowing', followingOp: 'operationName:"Following"', followersOp: 'operationName:"Followers"', mutualsOp: 'operationName:"FollowersYouKnow"' };
  const marked = {};
  const looked = new Set();
  const loaders = [];
  const loaderKeys = new Set();
  let modulesRead = 0;
  function readModules() {
    const req = feed.req;
    const m = req && req.m;
    if (!m) return;
    let ids;
    try {
      ids = Object.keys(m);
    } catch (e) {
      return;
    }
    for (const id of ids) {
      if (looked.has(id)) continue;
      looked.add(id);
      modulesRead++;
      const s = srcOf(get(m, id));
      if (!s) continue;
      for (const k of Object.keys(MARKS)) if (s.indexOf(MARKS[k]) >= 0 && (marked[k] = marked[k] || []).length < 5) marked[k].push(id);
      // A route's loader: Promise.all over the chunks it needs (require.e), then the module. One module may hold many
      // (x.com's route table does), so each is kept on its own: its chunks and the module it then requires. A lazy
      // component's loader is followed by the component's name (`…then(()=>n(12745)),"TweetReplyInlineComposer"`).
      if (s.indexOf('Promise.all([') >= 0) {
        for (const lm of s.matchAll(/Promise\.all\(\[((?:\w+\.e\(\d+\),?)+)\]\)\.then\(\(\)=>\w+\((\d+)\)\)/g)) {
          const key = lm[1] + '>' + lm[2];
          if (loaderKeys.has(key)) continue;
          loaderKeys.add(key);
          const after = /^,\s*"(\w{1,60})"/.exec(s.slice(lm.index + lm[0].length, lm.index + lm[0].length + 80));
          loaders.push({ chunks: [...lm[1].matchAll(/\.e\((\d+)\)/g)].map((c) => Number(c[1])), module: lm[2], name: after ? after[1] : null });
        }
      }
    }
  }
  /** The first of the modules `ids` with an export whose source holds `word` (the factory), or null. */
  function exportIn(ids, word, also) {
    for (const id of ids || []) {
      const f = exportWith(id, word, also);
      if (f) return f;
    }
    return null;
  }
  /** The export of module `id` whose source holds `word` (the factory), or null. */
  function exportWith(id, word, also) {
    let ex;
    try {
      ex = feed.req(id);
    } catch (e) {
      return null;
    }
    const cands = [ex];
    try {
      for (const k of Object.keys(ex)) cands.push(get(ex, k));
    } catch (e) {}
    for (const c of cands) {
      if (!fn(c)) continue;
      const s = srcOf(c);
      if (s.indexOf(word) >= 0 && (!also || s.indexOf(also) >= 0)) return c;
    }
    return null;
  }
  /**
   * The post page's endpoint factory when its module keeps it to itself: x.com exports only the conversation timeline
   * built on it (`({focalTweetId, withReplies}) => timeline`, whose creation options' `network.getEndpoint(api)` is
   * `api.withEndpoint(factory).fetchTweetDetail`). The timeline is made for no post and nothing is fetched: its
   * `getEndpoint` is handed a stand-in api that keeps the factory it is given.
   */
  function detailThroughTimeline(ids) {
    for (const id of ids || []) {
      let ex;
      try {
        ex = feed.req(id);
      } catch (e) {
        continue;
      }
      const cands = [ex];
      try {
        for (const k of Object.keys(ex)) cands.push(get(ex, k));
      } catch (e) {}
      for (const c of cands) {
        if (!fn(c)) continue;
        const src = srcOf(c);
        if (src.indexOf('.fetchTweetDetail') < 0 || src.indexOf('withEndpoint(') < 0) continue;
        try {
          const tl = c({ focalTweetId: '0', withReplies: true });
          const opts = tl && fn(get(tl, 'getCreationOptions')) ? tl.getCreationOptions() : null;
          const net = get(opts, 'network');
          if (!net || !fn(get(net, 'getEndpoint'))) continue;
          let factory = null;
          net.getEndpoint({ withEndpoint: (f) => ((factory = f), {}) });
          if (fn(factory) && srcOf(factory).indexOf(MARKS.detail) >= 0) return factory;
        } catch (e) {}
      }
    }
    return null;
  }
  /** The All timeline module among a module's exports: getCreationOptions().network fetching notifications. */
  function timelineIn(ns) {
    const cands = [];
    try {
      cands.push(get(ns, 'default'));
      for (const k of Object.keys(ns)) cands.push(get(ns, k));
    } catch (e) {}
    let any = null;
    for (const c of cands) {
      if (!c || typeof c !== 'object' || !fn(get(c, 'getCreationOptions'))) continue;
      let o = null;
      try {
        o = c.getCreationOptions();
      } catch (e) {}
      const net = get(o, 'network');
      if (!net || !fn(get(net, 'getEndpoint')) || !fn(get(net, 'getEndpointParams')) || srcOf(net.getEndpoint).indexOf('fetchNotifications') < 0) continue;
      let p = null;
      try {
        p = net.getEndpointParams({ count: 1 }, undefined);
      } catch (e) {}
      if (get(p, 'timelineType') === 'All') return c;
      any = any || c;
    }
    return any;
  }

  let probedAt = 0;
  /** Looks for what the feed needs (not the notifications, found at the first read), at most once a minute until found. */
  function feedProbe() {
    if (feed.req && feed.api && feed.users && feed.tweets && feed.detail && feed.actions && feed.reactors && feed.home && feed.upload && feed.people && feed.cards && (feed.follows || (feed.followsOps.mutuals && feed.followsOps.following))) return;
    if (Date.now() - probedAt < 60_000) return;
    probedAt = Date.now();
    wpRequire();
    if (!feed.req) return;
    readModules();
    if (!feed.users) feed.users = exportIn(marked.users, MARKS.users);
    if (!feed.tweets) feed.tweets = exportIn(marked.tweets, MARKS.tweets);
    mark('profiles', !!(feed.users && feed.tweets), 'module');
    if (!feed.detail) {
      feed.detail = exportIn(marked.detail, MARKS.detail);
      if (feed.detail) mark('posts', true, 'module');
      else if ((feed.detail = detailThroughTimeline(marked.detail))) mark('posts', true, 'timeline');
      else mark('posts', false, null);
    }
    if (!feed.actions) feed.actions = exportIn(marked.actions, MARKS.actions, 'unretweet(');
    mark('actions', !!feed.actions, 'module');
    // Following and blocking (the factory that posts friendships/create), and the cards slice (polls): both in the main bundle.
    if (!feed.people) feed.people = exportIn(marked.people, MARKS.people);
    mark('people', !!feed.people, 'module');
    mark('cards', !!cardsSlice(), 'module');
    // Loaded already (someone opened a post's likes): there. Else pending until the first `reactors` loads it.
    if (!feed.reactors && (feed.reactors = exportIn(marked.reactors, MARKS.reactors))) mark('reactors', true, 'module');
    // The same for Home (often loaded with the wide layout), follow lists, and the composer's uploader.
    if (!feed.home && (feed.home = homeIn())) mark('home', true, 'module');
    if (!feed.follows && !feed.followsOps.mutuals && !feed.followsOps.following && followsIn()) mark('follows', true, 'module');
    if (!feed.upload && !feed.media && uploaderIn()) mark('upload', true, 'module');
    // The tab was opened already: its module is there.
    if (!feed.notif && notifIn(marked.notifications)) mark('notifications', true, 'module');
  }
  /**
   * No timeline module, but the tab's endpoint factory is loaded: the same call the tab makes for the All timeline,
   * `fetchNotifications({count, cursor, timelineType: 'All'})`, shaped as a timeline module so the read is the same.
   */
  function factoryNotif() {
    const f = exportIn(marked.notifications, MARKS.notifications);
    if (!f) return null;
    const network = { getEndpoint: (api) => api.withEndpoint(f).fetchNotifications, getEndpointParams: (o) => ({ count: o.count, cursor: o.cursor, timelineType: 'All' }) };
    return { factory: true, getCreationOptions: () => ({ network }) };
  }
  function notifIn(ids) {
    for (const id of ids || []) {
      try {
        feed.notif = timelineIn(feed.req(id));
      } catch (e) {}
      if (feed.notif) return feed.notif;
    }
    return null;
  }

  /** The Notifications tab's timeline module, loading its chunk the way opening the tab does. */
  async function notificationsModule() {
    if (feed.notif) return feed.notif;
    probedAt = 0;
    feedProbe();
    if (feed.notif) return feed.notif;
    const req = feed.req;
    if (!req) throw new Error('X changed: webpack was not found, so notifications cannot be read');
    const name = (cid) => {
      try {
        return String(req.u(cid));
      } catch (e) {
        return '';
      }
    };
    readModules();
    for (const l of loaders) {
      const tab = l.chunks.find((c) => /^bundle\.Notifications\./.test(name(c))) ?? l.chunks.find((c) => /(^|~)bundle\.Notifications[.~]/.test(name(c)));
      if (tab === undefined) continue;
      let ns = null;
      try {
        // The same chunks, in the same call, as opening the tab loads; then the module the route requires.
        await Promise.all(l.chunks.map((c) => req.e(c)));
        ns = req(l.module);
      } catch (e) {
        log('warn', 'the notifications chunk would not load');
        continue;
      }
      feed.loaderChunk = name(tab).replace(/\.\w+\.js$/, '');
      const t = timelineIn(ns) || (readModules(), notifIn(marked.notifications)) || factoryNotif();
      if (t) {
        feed.notif = t;
        mark('notifications', true, 'loader');
        return t;
      }
    }
    readModules();
    if (notifIn(marked.notifications) || (feed.notif = factoryNotif())) {
      mark('notifications', true, 'module');
      return feed.notif;
    }
    mark('notifications', false, null);
    // For diagnostics: the loaders' chunk names that speak of notifications (public file names, nothing personal).
    feed.notifChunks = [...new Set(loaders.flatMap((l) => l.chunks.map(name)).filter((n) => /otification/.test(n)))].slice(0, 20);
    throw new Error('X changed: the notifications timeline was not found');
  }
  function feedApi() {
    probedAt = 0;
    feedProbe();
    if (!feed.store) throw new Error('X changed: the Redux store was not found');
    if (!feed.api) throw new Error('X changed: the endpoints (withEndpoint) were not found');
    return feed.api;
  }

  /** One page of the All notifications, as the tab asks for it (`cursor`: Top for newer, Bottom for older). */
  async function feedRead(cmd) {
    const api = feedApi();
    const mod = await notificationsModule();
    const net = mod.getCreationOptions().network;
    let state;
    try {
      state = feed.store.getState();
    } catch (e) {}
    const params = net.getEndpointParams({ count: Math.min(Math.max(cmd.count || 40, 1), 100), cursor: typeof cmd.cursor === 'string' ? cmd.cursor : undefined }, state);
    const res = await net.getEndpoint(api)(params);
    feed.lastNotifications = res;
    return { timeline: copyFeed(res, 'notifications') };
  }
  /** Extract a transient circuit-breaker backoff (ms) from a rate-limit (429 / code 88) or Arkose/lock challenge (code 326). */
  function xDeferMs(e) {
    const x = xError(e);
    const status = numOf(get(e, 'status')) ?? numOf(get(get(e, 'response'), 'status'));
    const headers = get(e, 'headers') || get(get(e, 'response'), 'headers');
    const hdr = (name) => {
      if (!headers) return null;
      try {
        if (fn(headers.get)) return headers.get(name);
        for (const k of Object.keys(headers)) if (k.toLowerCase() === name) return headers[k];
      } catch (err) {}
      return null;
    };
    const rem = hdr('x-rate-limit-remaining');
    const reset = hdr('x-rate-limit-reset');
    const retryAfter = hdr('retry-after');
    if (x.code === 326 || /arkose|captcha|challenge|temporarily locked|verify your/i.test(x.message)) {
      return 4 * 3600_000;
    }
    if (status === 429 || x.code === 88 || rem === '0' || /rate.?limit|too many requests/i.test(x.message)) {
      const now = Date.now();
      let ms = 30 * 60_000;
      const ra = Number(retryAfter);
      const rs = Number(reset);
      if (Number.isFinite(ra) && ra > 0) ms = ra * 1000;
      else if (Number.isFinite(rs) && rs > 0) ms = Math.max(60_000, rs * 1000 - now);
      return Math.min(Math.max(ms, 60_000), 4 * 3600_000);
    }
    return null;
  }
  /** Detect permanent account-gone states from a UserByRestId reply or error. */
  function xGoneOf(u, e) {
    const res = get(get(u, 'user'), 'result') || get(u, 'result') || u;
    if (res && get(res, '__typename') === 'UserUnavailable') {
      const why = String(get(res, 'reason') || get(res, 'message') || '');
      return /suspend/i.test(why) ? 'suspended' : 'not_found';
    }
    if (e) {
      const x = xError(e);
      if (x.code === 63 || /suspended/i.test(x.message)) return 'suspended';
      if (x.code === 50 || /GenericUserNotFound|UserNotFound|UserUnavailable/i.test(x.message)) return 'not_found';
    }
    return null;
  }
  /** Someone's profile and (unless light) Posts tab and (selectively) FollowersYouKnow. */
  async function profileRead(cmd) {
    const api = feedApi();
    if (!feed.users || (!cmd.light && !feed.tweets)) throw new Error("X changed: the profile endpoints were not found");
    if (!/^\d{1,25}$/.test(String(cmd.user))) throw new Error('not a user id');
    const users = api.withEndpoint(feed.users);
    let u;
    try {
      u = await users.fetchOneUser({ user_id: cmd.user });
    } catch (e) {
      const deferMs = xDeferMs(e);
      if (deferMs) return { deferMs };
      const gone = xGoneOf(null, e);
      if (gone) return { gone };
      throw new Error(xError(e).message);
    }
    const gone = xGoneOf(u, null);
    if (gone) return { gone };
    feed.lastUser = u;
    let t = null;
    if (!cmd.light) {
      const tweets = api.withEndpoint(feed.tweets);
      try {
        await sleep(human(80, 300));
        t = await tweets.fetchUserTweets({ count: 20, cursor: undefined, userId: cmd.user });
        feed.lastTweets = t;
      } catch (e) {
        const deferMs = xDeferMs(e);
        if (deferMs) return { deferMs };
        throw new Error(xError(e).message);
      }
    }
    let mutuals = null;
    const wantMutuals = !cmd.self && (cmd.light ? cmd.mutuals === true : cmd.mutuals !== false);
    if (wantMutuals) {
      try {
        await sleep(human(150, 400));
        mutuals = await callFollows('mutuals', { userId: String(cmd.user), count: 20 });
        feed.lastFollows = mutuals;
      } catch (e) {
        const deferMs = xDeferMs(e);
        if (deferMs) return { deferMs };
        log('debug', 'profile mutuals skipped: ' + xError(e).message);
      }
    }
    return {
      user: copyFeed(u, 'user'),
      ...(t ? { tweets: copyFeed(t, 'tweets') } : {}),
      ...(mutuals ? { mutuals: copyFeed(mutuals, 'follows') } : {}),
    };
  }
  /** One person as their profile's head asks for them, by id or by handle: nothing else is read, nobody is told. */
  async function userRead(cmd) {
    const api = feedApi();
    if (!feed.users) throw new Error('X changed: the profile endpoints were not found');
    const users = api.withEndpoint(feed.users);
    let u;
    try {
      if (cmd.user !== undefined) {
        if (!/^\d{1,25}$/.test(String(cmd.user))) throw new Error('not a user id');
        u = await users.fetchOneUser({ user_id: String(cmd.user) });
      } else {
        if (!/^\w{1,50}$/.test(String(cmd.handle))) throw new Error('not a handle');
        if (!fn(get(users, 'fetchOneUserByScreenName'))) throw new Error('X changed: looking someone up by handle was not found');
        u = await users.fetchOneUserByScreenName({ screen_name: String(cmd.handle) });
      }
    } catch (e) {
      throw new Error(xError(e).message);
    }
    feed.lastUser = u;
    return { user: copyFeed(u, 'user') };
  }
  /**
   * One page of the account's own Likes tab, as opening it asks for it: the Posts tab's factory's `fetchLikes` (Likes)
   * for this account's id, newest like first. Only the read: nothing is liked or marked.
   */
  async function likesRead(cmd) {
    const api = feedApi();
    if (!feed.tweets) throw new Error('X changed: the profile endpoints were not found');
    if (!/^\d{1,25}$/.test(String(cmd.user))) throw new Error('not a user id');
    if (cmd.cursor !== undefined && (typeof cmd.cursor !== 'string' || !cmd.cursor || cmd.cursor.length > 2000)) throw new Error('not a cursor');
    const e = api.withEndpoint(feed.tweets);
    if (!fn(get(e, 'fetchLikes'))) throw new Error("X changed: the Likes tab's fetchLikes was not found");
    const count = Math.min(Math.max(Math.floor(Number(cmd.count)) || 20, 1), 100);
    let res;
    try {
      res = await e.fetchLikes({ count, cursor: cmd.cursor || undefined, userId: String(cmd.user) });
    } catch (err) {
      throw new Error(xError(err).message);
    }
    feed.lastLikes = res;
    return { timeline: copyFeed(res, 'likes', DETAIL_MAX_NODES) };
  }
  /**
   * One post's page, as opening it asks for it: TweetDetail for `cmd.post` (the focal post), what it answers and its
   * replies, ranked as X ranks them by default; `cmd.cursor` (a Bottom or ShowMoreThreads cursor of an earlier page)
   * for more replies. Nothing is liked, viewed or marked: this is only the read.
   */
  async function postRead(cmd) {
    const api = feedApi();
    if (!feed.detail) throw new Error('X changed: the post endpoint (TweetDetail) was not found');
    if (!/^\d{1,25}$/.test(String(cmd.post))) throw new Error('not a post id');
    if (cmd.cursor !== undefined && (typeof cmd.cursor !== 'string' || !cmd.cursor || cmd.cursor.length > 2000)) throw new Error('not a cursor');
    const res = await api.withEndpoint(feed.detail).fetchTweetDetail({ focalTweetId: String(cmd.post), cursor: cmd.cursor || undefined, referrer: 'tweet', rankingMode: 'Relevance' });
    feed.lastDetail = res;
    return { detail: copyFeed(res, 'detail', DETAIL_MAX_NODES) };
  }

  // ------------------------------------------------------- answering on X
  // Likes, reposts and posts, each the one call a post's button or the composer makes, made once when the command
  // comes: never retried here (a write that failed is answered as failed, with X's words), never before.
  const POST_ID = /^\d{1,25}$/;
  /** X's own words for a failed call (its GraphQL `errors`, else the error's message), and its code when it gave one. */
  function xError(e) {
    const errs = get(e, 'errors');
    const first = Array.isArray(errs) && errs.length ? errs[0] : null;
    const msg = (first && typeof get(first, 'message') === 'string' && get(first, 'message')) || String((e && e.message) || e || 'X failed');
    const code = first && typeof get(first, 'code') === 'number' ? get(first, 'code') : null;
    return { message: msg.slice(0, 280), code };
  }
  function actionsApi() {
    const api = feedApi();
    if (!feed.actions) throw new Error('X changed: the post actions (sendTweet, like, retweet) were not found');
    return api.withEndpoint(feed.actions);
  }
  // Already as asked: X says so with these codes (139: already liked; 327: already reposted). The post stands as asked.
  const ALREADY = { like: 139, repost: 327 };
  /** Like, unlike, repost or unrepost one post, as its buttons do. Answers how it stands after: `{ liked }` or `{ reposted }`. */
  async function postAct(cmd) {
    if (!POST_ID.test(String(cmd.post))) throw new Error('not a post id');
    const call = { like: 'like', unlike: 'unlike', repost: 'retweet', unrepost: 'unretweet', bookmark: 'bookmark', unbookmark: 'unbookmark' }[cmd.act];
    if (!call) throw new Error('not a post action');
    const a = actionsApi();
    if (!fn(get(a, call))) throw new Error(`X changed: the post action ${call} was not found`);
    try {
      feed.lastAct = await a[call]({ id: String(cmd.post) });
    } catch (e) {
      const x = xError(e);
      if (x.code === null || x.code !== ALREADY[cmd.act]) throw new Error(x.message);
    }
    if (cmd.act === 'bookmark' || cmd.act === 'unbookmark') return { bookmarked: cmd.act === 'bookmark' };
    return cmd.act === 'like' || cmd.act === 'unlike' ? { liked: cmd.act === 'like' } : { reposted: cmd.act === 'repost' };
  }
  /**
   * Follow or unfollow someone, block or unblock, mute or unmute them: the one call the profile's button makes, on the
   * people actions' factory (the one whose source posts to `friendships/create`: `follow`, `unfollow`, `block`,
   * `unblock`, `mute`, `unmute`, each taking `{ id_str }`). The answer is the user as X then has them.
   */
  async function relate(cmd) {
    if (!/^\d{1,25}$/.test(String(cmd.user))) throw new Error('not a user id');
    const call = { follow: 'follow', unfollow: 'unfollow', block: 'block', unblock: 'unblock', mute: 'mute', unmute: 'unmute' }[cmd.act];
    if (!call) throw new Error('not something to do to a person');
    const api = feedApi();
    if (!feed.people) {
      readModules();
      feed.people = exportIn(marked.people, MARKS.people);
    }
    if (!feed.people) throw new Error('X changed: following and blocking (friendships/create) were not found');
    const e = api.withEndpoint(feed.people);
    if (!fn(get(e, call))) throw new Error(`X changed: ${call} was not found`);
    let r;
    try {
      r = await e[call]({ id_str: String(cmd.user) });
    } catch (err) {
      throw new Error(xError(err).message);
    }
    feed.lastRelation = r;
    return { user: copyFeed(r, 'user') };
  }
  /**
   * The page's cards (a poll is a card): the export that has the poll's own actions, `vote` and `createPoll`, beside
   * `fetchOne` and `select`. Each is a thunk for the page's store, as the poll's buttons dispatch them.
   */
  function cardsSlice() {
    if (feed.cards) return feed.cards;
    readModules();
    for (const id of marked.cards || []) {
      let ex;
      try {
        ex = feed.req(id);
      } catch (e) {
        continue;
      }
      const cands = [ex];
      try {
        for (const k of Object.keys(ex)) cands.push(get(ex, k));
      } catch (e) {}
      for (const c of cands) if (c && (typeof c === 'object' || fn(c)) && fn(get(c, 'vote')) && fn(get(c, 'createPoll')) && fn(get(c, 'fetchOne')) && fn(get(c, 'select'))) return (feed.cards = c);
    }
    return null;
  }
  /** A post's card as TweetResultByRestId gives it: `{ uri, name }`, or null. */
  function cardOf(r) {
    let t = get(r, 'result');
    if (get(t, '__typename') === 'TweetWithVisibilityResults') t = get(t, 'tweet');
    const card = get(t, 'card');
    const legacy = get(card, 'legacy');
    const uri = get(card, 'rest_id') || get(legacy, 'url');
    const name = get(legacy, 'name');
    return typeof uri === 'string' && /^card:\/\/\d{1,25}$/.test(uri) && typeof name === 'string' && /^[\w:]{1,80}$/.test(name) ? { uri, name } : null;
  }
  /**
   * A vote in a post's poll, as pressing one of its choices: the post is read first (its card, which may have closed),
   * the card is put where the page keeps cards (its own fetchOne, as the poll refreshes itself), then the page's own
   * `vote(cardUri, { tweetId, selectedIndex })`. X takes one vote per poll and never takes it back. The answer is the
   * post read again, with the counts X then shows.
   */
  async function pollVote(cmd) {
    if (!POST_ID.test(String(cmd.post))) throw new Error('not a post id');
    const choice = Number(cmd.choice);
    if (!Number.isInteger(choice) || choice < 1 || choice > 4) throw new Error('not a choice of the poll');
    feedApi();
    const slice = cardsSlice();
    if (!slice) throw new Error("X changed: its polls (the cards' vote) were not found");
    let read;
    try {
      read = await oneTweet(cmd.post);
    } catch (e) {
      throw new Error(xError(e).message);
    }
    const card = cardOf(read);
    if (!card || !/^poll\d/.test(card.name.replace(/^\d+:/, ''))) throw new Error('That post has no poll.');
    await sleep(human(300, 900));
    try {
      let held = null;
      try {
        held = slice.select(feed.store.getState(), card.uri);
      } catch (e) {}
      if (!held) await feed.store.dispatch(slice.fetchOne([card.uri], { name: card.name }));
      await sleep(human(200, 600));
      feed.lastVote = await feed.store.dispatch(slice.vote(card.uri, { tweetId: String(cmd.post), selectedIndex: choice }));
    } catch (e) {
      throw new Error(xError(e).message);
    }
    let tweet = null;
    try {
      await sleep(human(400, 900));
      tweet = copyFeed(await oneTweet(cmd.post), 'tweet');
    } catch (e) {
      log('warn', 'the post could not be read back after the vote');
    }
    return { voted: choice, tweet, card: copyFeed(feed.lastVote, 'card') };
  }
  /**
   * A post translated as its "Translate post" link does: the post actions' fetchTranslation({id, lang, userLanguage}),
   * which asks X's translation service and answers the post normalized with its text the translation, beside the
   * service's own fields (sourceLanguage, translationSource). Its t.co links are given back as their addresses.
   */
  async function translatePost(cmd) {
    if (!POST_ID.test(String(cmd.post))) throw new Error('not a post id');
    const a = actionsApi();
    if (!fn(get(a, 'fetchTranslation'))) throw new Error('X changed: its post translation (fetchTranslation) was not found');
    // X translates into the language the account shows X in (its call asks for no other, but for Korean through
    // Papago): asked for another, it would hand the post back as it is. Said, so the hub can ask its other provider.
    const ui = String(document.documentElement.getAttribute('lang') || '').toLowerCase().split('-')[0];
    const want = String(cmd.to).toLowerCase().split('-')[0];
    if (ui && ui !== want) throw new Error(`X translates only into the language your X account is set to (${ui})`);
    let r;
    try {
      r = await a.fetchTranslation({ id: String(cmd.post), lang: String(cmd.lang || 'und'), userLanguage: String(cmd.to) });
    } catch (e) {
      throw new Error(xError(e).message);
    }
    let text = get(r, 'translation');
    if (typeof text !== 'string') text = get(r, 'text');
    if (typeof text !== 'string') throw new Error('X gave no translation');
    const urls = get(get(r, 'entities'), 'urls');
    if (Array.isArray(urls))
      for (const u of urls) {
        const short = get(u, 'url');
        const long = get(u, 'expanded_url');
        if (typeof short === 'string' && typeof long === 'string') text = text.split(short).join(long);
      }
    const word = (k) => (typeof get(r, k) === 'string' ? get(r, k) : null);
    return { text, from: word('sourceLanguage') || word('lang'), source: word('translationSource') };
  }
  /** One post as TweetResultByRestId gives it (the post page's factory without replies): `{ result: Tweet }`. */
  async function oneTweet(id) {
    if (!feed.detail) throw new Error('X changed: the post endpoint (TweetDetail) was not found');
    const r = await feedApi().withEndpoint(feed.detail).fetchTweetDetail({ focalTweetId: String(id), withReplies: false });
    // X's page now hands the one post back as a timeline of one entry (2026); before, as `{ result }`.
    if (get(r, 'result')) return r;
    const lists = get(r, 'instructions');
    for (const ins of Array.isArray(lists) ? lists : []) {
      const es = get(ins, 'entries');
      for (const e of Array.isArray(es) ? es : []) {
        const res = get(get(get(get(e, 'content'), 'itemContent'), 'tweet_results'), 'result');
        if (res) return { result: res };
      }
    }
    return r;
  }
  /** The handle of a post's author from TweetResultByRestId's answer, or null. */
  function authorHandle(r) {
    let t = get(r, 'result');
    if (get(t, '__typename') === 'TweetWithVisibilityResults') t = get(t, 'tweet');
    const u = get(get(get(t, 'core'), 'user_results'), 'result');
    const h = get(get(u, 'core'), 'screen_name') || get(get(u, 'legacy'), 'screen_name');
    return typeof h === 'string' && /^\w{1,50}$/.test(h) ? h : null;
  }
  /**
   * A post, a reply (`replyTo`) or a quote (`quote`: its link, https://x.com/<handle>/status/<id>, as the composer
   * attaches it), through the composer's own sendTweet. Once X has made it, the answer is the made post: read back as
   * one post (`tweet`), or, when that read fails, what sendTweet itself gave (`created`, normalized). Nothing after
   * the send throws: a post that was made is never answered as failed.
   */
  async function publish(cmd) {
    const text = cmd.text;
    const files = Array.isArray(cmd.files) ? cmd.files : [];
    if (typeof text !== 'string' || (!text.trim() && !files.length) || text.length > 25_000) throw new Error('nothing to post');
    if (cmd.replyTo !== undefined && !POST_ID.test(String(cmd.replyTo))) throw new Error('not a post id to reply to');
    if (cmd.quote !== undefined && !POST_ID.test(String(cmd.quote))) throw new Error('not a post id to quote');
    if (cmd.replies !== undefined && !REPLY_CONTROLS.includes(cmd.replies)) throw new Error('not a choice of who can reply');
    if (cmd.replies && cmd.replyTo) throw new Error('who can reply is chosen on a new post only');
    if (files.length > 4) throw new Error('at most 4 files on a post');
    const poll = cmd.poll;
    if (poll !== undefined) {
      if (!poll || !Array.isArray(poll.options) || poll.options.length < 2 || poll.options.length > 4 || !poll.options.every((o) => typeof o === 'string' && o.trim() && o.length <= 25)) throw new Error('a poll has 2 to 4 choices of at most 25 characters');
      if (!Number.isInteger(poll.minutes) || poll.minutes < 5 || poll.minutes > 10080) throw new Error('a poll runs from 5 minutes to 7 days');
      if (files.length || cmd.quote) throw new Error('a poll goes with words only');
    }
    const a = actionsApi();
    if (!fn(get(a, 'sendTweet'))) throw new Error('X changed: sendTweet was not found');
    const options = { status: text };
    if (cmd.replyTo) {
      options.in_reply_to_status_id = String(cmd.replyTo);
      options.exclude_reply_user_ids = '';
    }
    // Who can reply, as the composer's menu sets it: its variable builder makes { mode: MyNetwork | ByInvitation | Verified }.
    if (cmd.replies) options.conversation_control = cmd.replies;
    if (cmd.quote) {
      // The quoted post's link names its author, as the composer's does: read the post first (it may be gone).
      let q = null;
      try {
        q = await oneTweet(cmd.quote);
      } catch (e) {
        throw new Error(`X did not give the post to quote: ${xError(e).message}`);
      }
      const handle = authorHandle(q);
      if (!handle) throw new Error('X did not give the post to quote');
      options.attachment_url = `https://x.com/${handle}/status/${cmd.quote}`;
      await sleep(human(300, 900));
    }
    // Pictures, a GIF or a video: uploaded first by the composer's own uploader, then named on the post as the
    // composer names them (its builder turns media_ids into media.media_entities).
    const media = files.length ? await uploadFiles(files) : [];
    if (media.length) options.media_ids = media.join(',');
    // A poll: its card is made first by the composer's own createPoll, then named on the post (card_uri).
    if (poll) {
      const slice = cardsSlice();
      if (!slice) throw new Error("X changed: its polls (the cards' createPoll) were not found");
      let made;
      try {
        made = await feed.store.dispatch(slice.createPoll(null, { choices: poll.options.map((o) => o.trim()), durationMinutes: poll.minutes }));
      } catch (e) {
        throw new Error(xError(e).message);
      }
      const uri = get(made, 'card_uri');
      if (get(made, 'status') !== 'OK' || typeof uri !== 'string' || !/^card:\/\/\d{1,25}$/.test(uri)) throw new Error('X did not make the poll');
      options.card_uri = uri;
      await sleep(human(300, 800));
    }
    let res;
    try {
      res = await a.sendTweet(options);
    } catch (e) {
      throw new Error(xError(e).message);
    } finally {
      dropMedia();
    }
    feed.lastCreated = res;
    const tweets = get(get(res, 'entities'), 'tweets');
    let id = get(res, 'result');
    if (typeof id !== 'string' || !POST_ID.test(id)) {
      id = null;
      try {
        id = Object.keys(tweets || {}).find((k) => POST_ID.test(k)) || null;
      } catch (e) {}
    }
    if (!id) return { id: null, created: copyFeed(res, 'created'), media };
    const created = copyFeed({ entities: { tweets: { [id]: get(tweets, id) } }, result: id }, 'created');
    let tweet = null;
    try {
      await sleep(human(400, 900));
      tweet = copyFeed(await oneTweet(id), 'tweet');
    } catch (e) {
      log('warn', 'the new post could not be read back; answering with what sendTweet gave');
    }
    return { id, created, tweet, media };
  }

  /** The Favoriters/Retweeters factory, loading its chunk the way opening a post's likes does. */
  async function reactorsFactory() {
    if (feed.reactors) return feed.reactors;
    const req = feed.req;
    if (!req) throw new Error('X changed: webpack was not found, so who liked a post cannot be read');
    readModules();
    if ((feed.reactors = exportIn(marked.reactors, MARKS.reactors))) {
      mark('reactors', true, 'module');
      return feed.reactors;
    }
    const name = (cid) => {
      try {
        return String(req.u(cid));
      } catch (e) {
        return '';
      }
    };
    // The post's activity route first (Likes, Reposts), then its edit history's: both chunks hold the factory.
    const ROUTES = [/(^|~)bundle\.TweetActivity[.~]/, /(^|~)bundle\.TweetEditHistory[.~]/];
    for (const re of ROUTES) {
      for (const l of loaders) {
        const hit = l.chunks.find((c) => re.test(name(c)));
        if (hit === undefined) continue;
        try {
          await Promise.all(l.chunks.map((c) => req.e(c)));
          req(l.module);
        } catch (e) {
          log('warn', 'the post activity chunk would not load');
          continue;
        }
        readModules();
        if ((feed.reactors = exportIn(marked.reactors, MARKS.reactors))) {
          feed.reactorsChunk = name(hit).replace(/\.\w+\.js$/, '');
          mark('reactors', true, 'loader');
          return feed.reactors;
        }
      }
    }
    mark('reactors', false, null);
    feed.reactorsChunks = [...new Set(loaders.flatMap((l) => l.chunks.map(name)).filter((n) => /Activity|EditHistory/.test(n)))].slice(0, 20);
    throw new Error('X changed: the likes and reposts endpoint (fetchLikedBy) was not found');
  }
  /** Who liked (`of` like) or reposted (repost) a post, a page as its Likes or Reposts tab asks for it, ranked. */
  async function reactorsRead(cmd) {
    const api = feedApi();
    if (!POST_ID.test(String(cmd.post))) throw new Error('not a post id');
    if (cmd.of !== 'like' && cmd.of !== 'repost') throw new Error('not likes or reposts');
    if (cmd.cursor !== undefined && (typeof cmd.cursor !== 'string' || !cmd.cursor || cmd.cursor.length > 2000)) throw new Error('not a cursor');
    const f = await reactorsFactory();
    const e = api.withEndpoint(f);
    const params = { count: 20, cursor: cmd.cursor || undefined, enableRanking: true, tweetId: String(cmd.post) };
    let res;
    try {
      res = await (cmd.of === 'like' ? e.fetchLikedBy(params) : e.fetchRetweetedBy(params));
    } catch (err) {
      throw new Error(xError(err).message);
    }
    feed.lastReactors = res;
    return { timeline: copyFeed(res, 'reactors') };
  }

  // ------------------------------------------------------- home timelines
  /** The home timelines' factory among the loaded modules: `fetchHomeLatest(` with `home_timeline_urt` in its source. */
  function homeIn() {
    return exportIn(marked.home, MARKS.home, 'home_timeline_urt');
  }
  /** The home timelines' factory (fetchHome: For you; fetchHomeLatest: Following), loading its chunk as opening Home does. */
  async function homeFactory() {
    if (feed.home) return feed.home;
    const req = feed.req;
    if (!req) throw new Error('X changed: webpack was not found, so the home timeline cannot be read');
    readModules();
    if ((feed.home = homeIn())) {
      mark('home', true, 'module');
      return feed.home;
    }
    const name = (cid) => {
      try {
        return String(req.u(cid));
      } catch (e) {
        return '';
      }
    };
    // Home's own route first (a chunk named bundle.HomeTimeline), then one sharing a chunk with it.
    const ROUTES = [/^bundle\.HomeTimeline\./, /(^|~)bundle\.HomeTimeline[.~]/];
    const tried = new Set();
    for (const re of ROUTES) {
      for (const l of loaders) {
        const hit = l.chunks.find((c) => re.test(name(c)));
        if (hit === undefined || tried.has(l)) continue;
        tried.add(l);
        try {
          await Promise.all(l.chunks.map((c) => req.e(c)));
          req(l.module);
        } catch (e) {
          log('warn', 'the home timeline chunk would not load');
          continue;
        }
        readModules();
        if ((feed.home = homeIn())) {
          feed.homeChunk = name(hit).replace(/\.\w+\.js$/, '');
          mark('home', true, 'loader');
          return feed.home;
        }
      }
    }
    mark('home', false, null);
    feed.homeChunks = [...new Set(loaders.flatMap((l) => l.chunks.map(name)).filter((n) => /Home/.test(n)))].slice(0, 20);
    throw new Error('X changed: the home timeline endpoint (fetchHome) was not found');
  }
  /**
   * One page of a home timeline as Home asks for it: Following is `fetchHomeLatest({ count, cursor, enableRanking:
   * false })` (its "Recent" sort), For you `fetchHome({ count, cursor })`. No `userId` (which would send the page's own
   * list of posts seen, seenTweetIds) and no `requestContext`. Nothing is drawn, so nothing is logged as seen.
   */
  async function homeRead(cmd) {
    const api = feedApi();
    if (cmd.feed !== 'following' && cmd.feed !== 'foryou') throw new Error('not a home timeline');
    if (cmd.cursor !== undefined && (typeof cmd.cursor !== 'string' || !cmd.cursor || cmd.cursor.length > 2000)) throw new Error('not a cursor');
    const count = Math.min(Math.max(Math.floor(Number(cmd.count)) || 20, 1), 40);
    const f = await homeFactory();
    const e = api.withEndpoint(f);
    const call = cmd.feed === 'following' ? 'fetchHomeLatest' : 'fetchHome';
    if (!fn(get(e, call))) throw new Error(`X changed: the home timeline's ${call} was not found`);
    const cursor = cmd.cursor || undefined;
    let res;
    try {
      res = await (cmd.feed === 'following' ? e.fetchHomeLatest({ count, cursor, enableRanking: false }) : e.fetchHome({ count, cursor }));
    } catch (err) {
      throw new Error(xError(err).message);
    }
    feed.lastHome = res;
    return { timeline: copyFeed(res, 'home', DETAIL_MAX_NODES) };
  }

  // ------------------------------------------------------- follow lists (Following, Followers, FollowersYouKnow)
  const FOLLOW_METHODS = { mutuals: 'fetchFollowersYouKnow', following: 'fetchFollowing', followers: 'fetchFollowers' };
  const FOLLOW_OPS = { mutuals: ['mutualsOp', 'FollowersYouKnow'], following: ['followingOp', 'Following'], followers: ['followersOp', 'Followers'] };
  /** Find a follow-list endpoint factory or GraphQL query descriptors among already-loaded webpack modules. */
  function followsIn() {
    if (!feed.follows) {
      feed.follows = exportIn(marked.follows, MARKS.follows) || exportIn(marked.followsAlt, MARKS.followsAlt, 'fetchFollowers');
    }
    for (const [which, [markKey, opName]] of Object.entries(FOLLOW_OPS)) {
      if (feed.followsOps[which]) continue;
      for (const id of marked[markKey] || []) {
        try {
          const ex = feed.req(id);
          if (ex && typeof ex === 'object' && get(ex, 'operationName') === opName && typeof get(ex, 'queryId') === 'string') {
            feed.followsOps[which] = ex;
            break;
          }
        } catch (e) {}
      }
    }
    return !!(feed.follows || feed.followsOps.mutuals || feed.followsOps.following || feed.followsOps.followers);
  }
  function hasFollow(which) {
    if (feed.follows && feed.api) {
      try {
        if (fn(get(feed.api.withEndpoint(feed.follows), FOLLOW_METHODS[which]))) return true;
      } catch (e) {}
    }
    return !!feed.followsOps[which];
  }
  /** Load the follow-lists route chunk (bundle.Network / ConnectTab / UserFollow) when not already loaded. */
  async function followsFactory(which) {
    const req = feed.req;
    if (!req) throw new Error('X changed: webpack was not found, so follow lists cannot be read');
    readModules();
    followsIn();
    if (hasFollow(which)) {
      if (!hooks.follows.ok) mark('follows', true, 'module');
      return true;
    }
    const name = (cid) => {
      try {
        return String(req.u(cid));
      } catch (e) {
        return '';
      }
    };
    const ROUTES = [/^bundle\.Network\./, /(^|~)bundle\.Network[.~]/, /(^|~)bundle\.ConnectTab[.~]/, /(^|~)bundle\.UserFollow[.~]/, /(^|~)bundle\.Profile[.~]/];
    const tried = new Set();
    for (const re of ROUTES) {
      for (const l of loaders) {
        if (tried.size >= 6) break;
        const hit = l.chunks.find((c) => re.test(name(c)));
        if (hit === undefined || tried.has(l)) continue;
        tried.add(l);
        try {
          await Promise.all(l.chunks.map((c) => req.e(c)));
          req(l.module);
        } catch (e) {
          log('warn', 'the follow-lists chunk would not load');
          continue;
        }
        readModules();
        followsIn();
        if (hasFollow(which)) {
          feed.followsChunk = name(hit).replace(/\.\w+\.js$/, '');
          mark('follows', true, 'loader');
          return true;
        }
      }
    }
    if (!hooks.follows.ok) mark('follows', false, null);
    feed.followsChunks = [...new Set(loaders.flatMap((l) => l.chunks.map(name)).filter((n) => /Network|Follow|Connect|Profile/i.test(n)))].slice(0, 20);
    throw new Error(`X changed: the ${FOLLOW_OPS[which][1]} endpoint was not found`);
  }
  /** Call FollowersYouKnow, Following or Followers through x.com's own factory or GraphQL descriptor module. */
  async function callFollows(which, { userId, count, cursor }) {
    const api = feedApi();
    await followsFactory(which);
    let res = null;
    const method = FOLLOW_METHODS[which];
    if (feed.follows) {
      const e = api.withEndpoint(feed.follows);
      if (fn(get(e, method))) {
        try {
          res = await e[method]({ userId, count, cursor, includePromotedContent: false });
        } catch (err) {
          throw new Error(xError(err).message);
        }
      }
    }
    if (res === null) {
      const op = feed.followsOps[which];
      const http = fn(get(api, 'getHttpClient')) ? api.getHttpClient() : null;
      if (!op || !http || !fn(get(http, 'graphQL'))) throw new Error(`X changed: the ${FOLLOW_OPS[which][1]} endpoint was not found`);
      try {
        res = await http.graphQL(op, { userId, count, cursor, includePromotedContent: false });
      } catch (err) {
        throw new Error(xError(err).message);
      }
    }
    return get(get(get(get(res, 'user'), 'result'), 'timeline'), 'timeline') || get(res, 'timeline') || res;
  }
  /** One page of Following, Followers or FollowersYouKnow (`which`), as X's Network tabs ask for it. */
  async function followsRead(cmd) {
    if (!/^\d{1,25}$/.test(String(cmd.user))) throw new Error('not a user id');
    if (cmd.which !== 'following' && cmd.which !== 'followers' && cmd.which !== 'mutuals') throw new Error('not a follow list');
    if (cmd.cursor !== undefined && (typeof cmd.cursor !== 'string' || !cmd.cursor || cmd.cursor.length > 2000)) throw new Error('not a cursor');
    const count = Math.min(Math.max(Math.floor(Number(cmd.count)) || 20, 1), 100);
    let res;
    try {
      res = await callFollows(cmd.which, { userId: String(cmd.user), count, cursor: cmd.cursor || undefined });
    } catch (e) {
      const deferMs = xDeferMs(e);
      if (deferMs) return { deferMs };
      throw e;
    }
    feed.lastFollows = res;
    return { timeline: copyFeed(res, 'follows') };
  }

  // ------------------------------------------------------- deleting a post
  // X's "No status found with that ID.": the post is gone already, which is what deleting it asks for.
  const GONE = 144;
  /**
   * A post of yours deleted as its menu's Delete does: the post actions' destroy({ id }) (DeleteTweet), once. X answers
   * `{ delete_tweet: { tweet_results: {} } }`; destroy has no check of its own, so an answer without it is not taken
   * for a deletion.
   */
  async function unpublish(cmd) {
    if (!POST_ID.test(String(cmd.post))) throw new Error('not a post id');
    const a = actionsApi();
    if (!fn(get(a, 'destroy'))) throw new Error('X changed: deleting a post (destroy) was not found');
    let res;
    try {
      res = feed.lastDeleted = await a.destroy({ id: String(cmd.post) });
    } catch (e) {
      const x = xError(e);
      if (x.code === GONE) return { deleted: true, gone: true };
      throw new Error(x.message);
    }
    const done = get(res, 'delete_tweet');
    if (!done || typeof done !== 'object') throw new Error('X did not say the post was deleted: look on X');
    return { deleted: true };
  }

  // ------------------------------------------------------- media on a post
  // Who may reply, as the composer's menu names it (conversation_control).
  const REPLY_CONTROLS = ['my_network', 'by_invitation', 'verified'];
  // What the composer gives the uploader for a video: its account's limits (X's ordinary ones; X checks again).
  const VIDEO_LIMITS = { maxDurationSeconds: 140, maxFileSizeBytes: 512 * 1024 * 1024 };
  /** At most this many composer loaders are loaded looking for the uploader. */
  const UPLOAD_LOADERS_MAX = 8;
  /**
   * The composer's uploader among the loaded modules: a module with `imageCategory` exporting a function whose
   * source has `imageCategory` and `withMediaUploadMetrics` (x.com's `upload(file, options)`). Keeps which export it was.
   */
  function uploaderIn() {
    for (const id of marked.upload || []) {
      let ex;
      try {
        ex = feed.req(id);
      } catch (e) {
        continue;
      }
      let keys = [];
      try {
        keys = Object.keys(ex);
      } catch (e) {}
      for (const k of keys) {
        const c = get(ex, k);
        if (!fn(c)) continue;
        const src = srcOf(c);
        if (src.indexOf('imageCategory') < 0 || src.indexOf('withMediaUploadMetrics') < 0) continue;
        feed.upload = c;
        feed.uploadKey = k;
        feed.uploadKeys = keys.slice(0, 40).sort();
        return c;
      }
    }
    return composerMediaIn();
  }
  /**
   * x.com's composer since 2026-11 uploads through its store, with no `upload(file)` of its own: one thunk adds files as
   * media items (`(files, { location })`, x.com's addMedia), one uploads items by id (it answers each upload, with its
   * `mediaId`), one drops items (aborting and disposing). All three are in the module that says "Media has no uploader".
   * Each is told apart by its words and arity. Keeps them, and the location "Tweet" from the media kinds' module.
   */
  function composerMediaIn() {
    for (const id of marked.media || []) {
      let ex;
      try {
        ex = feed.req(id);
      } catch (e) {
        continue;
      }
      let keys = [];
      try {
        keys = Object.keys(ex);
      } catch (e) {}
      let add = null;
      let upload = null;
      let drop = null;
      for (const k of keys) {
        const c = get(ex, k);
        if (!fn(c)) continue;
        const src = srcOf(c);
        if (!add && c.length === 2 && src.indexOf('withDimensionsAndOrientation') >= 0 && src.indexOf('Promise.all') >= 0) add = c;
        else if (!upload && src.indexOf('Media has no uploader') >= 0) upload = c;
        else if (!drop && c.length === 1 && src.length < 600 && src.indexOf('.dispose()') >= 0 && src.indexOf('abort()') >= 0) drop = c;
      }
      if (!add || !upload) continue;
      let where;
      for (const kid of marked.mediaKinds || []) {
        try {
          const kx = feed.req(kid);
          for (const k of Object.keys(kx)) {
            const o = get(kx, k);
            if (o && typeof o === 'object' && 'Tweet' in o && 'Dm' in o) where = get(o, 'Tweet');
          }
        } catch (e) {}
      }
      feed.media = { add, upload, drop, where };
      feed.uploadKeys = keys.slice(0, 40).sort();
      return feed.media;
    }
    return null;
  }
  /** The uploader, loading its chunk as the composer does (its lazy component's loader) when it is not loaded yet. */
  async function uploaderFactory() {
    if (feed.upload || feed.media) return feed.upload || feed.media;
    const req = feed.req;
    if (!req) throw new Error('X changed: webpack was not found, so pictures cannot be posted');
    readModules();
    if (uploaderIn()) {
      mark('upload', true, 'module');
      return feed.upload || feed.media;
    }
    const name = (cid) => {
      try {
        return String(req.u(cid));
      } catch (e) {
        return '';
      }
    };
    // The reply composer's lazy component first (x.com named it TweetReplyInlineComposer), then any other composer's.
    // x.com's lazy components mostly lost their names (2026-11: one named of some 600 loaders), so then the composer's
    // own chunks by their file names (bundle.Compose, bundle.ComposeMedia), as Home is found by its chunk's, then any
    // chunk of its own named for composing. Chunks shared with other routes (shared~…~bundle.Compose~…) are not looked
    // at: dozens are, and each loader loads its shared chunks with it.
    const named = loaders.filter((l) => l.name && /Compos/.test(l.name));
    named.sort((x, y) => (y.name === 'TweetReplyInlineComposer') - (x.name === 'TweetReplyInlineComposer'));
    const own = (re) => loaders.filter((l) => l.chunks.some((c) => re.test(name(c))));
    const tries = [...new Set([...named, ...own(/^bundle\.Compose\./), ...own(/^bundle\.ComposeMedia\./), ...own(/^(bundle|ondemand|loader)\.\w*Compos/)])].slice(0, UPLOAD_LOADERS_MAX);
    feed.uploadTried = [];
    for (const l of tries) {
      feed.uploadTried.push(l.name || name(l.chunks.find((c) => /Compos/.test(name(c))) ?? l.chunks[0]).replace(/\.\w+\.js$/, ''));
      try {
        await Promise.all(l.chunks.map((c) => req.e(c)));
        req(l.module);
      } catch (e) {
        log('warn', 'the composer chunk would not load');
        continue;
      }
      readModules();
      if (uploaderIn()) {
        feed.uploadChunk = `${l.name || '-'}: ${l.chunks.map((c) => name(c).replace(/\.\w+\.js$/, '')).join(', ')}`.slice(0, 300);
        mark('upload', true, 'loader');
        return feed.upload || feed.media;
      }
    }
    mark('upload', false, null);
    // For diagnostics: the lazy components' names seen, the chunks named for composing or media, and how many loaded
    // modules hold the uploader's words (public code names and counts, nothing personal).
    feed.uploadLoaders = [...new Set(loaders.map((l) => l.name).filter(Boolean))].slice(0, 40);
    feed.uploadChunks = [...new Set(loaders.flatMap((l) => l.chunks.map(name)).filter((n) => /Compos|Media|Upload/i.test(n)).map((n) => n.replace(/\.\w+\.js$/, '')))].slice(0, 40);
    feed.uploadWords = {};
    for (const w of ['imageCategory', 'withMediaUploadMetrics', 'mediaCategory', 'media_category', 'tweet_image']) {
      let n = 0;
      for (const id of Object.keys(req.m || {})) if (srcOf(get(req.m, id)).indexOf(w) >= 0) n++;
      feed.uploadWords[w] = n;
    }
    throw new Error('X changed: the media uploader was not found, so pictures and video cannot be posted');
  }
  /** X's words for an upload that failed: its processing error's detail, its API error's message, or the error's own. */
  function uploadError(e) {
    const detail = get(e, 'detailMessage');
    if (typeof detail === 'string' && detail) return detail.slice(0, 280);
    return xError(e).message;
  }
  /** Each file uploaded as the composer uploads it (its kind and media_category chosen by the uploader); their media ids. */
  async function uploadFiles(files) {
    const up = await uploaderFactory();
    const asFile = (f) => {
      if (!f || typeof f.base64 !== 'string' || typeof f.mime !== 'string') throw new Error('not a file');
      const raw = atob(f.base64);
      const bytes = new Uint8Array(raw.length);
      for (let i = 0; i < raw.length; i++) bytes[i] = raw.charCodeAt(i);
      return new File([bytes], String(f.name || 'file'), { type: f.mime });
    };
    if (!fn(up)) return uploadThroughStore(up, files.map(asFile));
    const ids = [];
    for (const f of files) {
      const file = asFile(f);
      let r;
      try {
        r = await up(file, { signal: new AbortController().signal, ...(/^video\//.test(f.mime) ? { videoLimits: VIDEO_LIMITS } : {}) });
      } catch (e) {
        throw new Error(`X did not take ${files.length > 1 ? `file ${ids.length + 1}` : 'the file'}: ${uploadError(e)}`);
      }
      feed.lastUpload = r;
      const id = first(r, ['mediaId', 'media_id_string']);
      if (typeof id !== 'string' || !POST_ID.test(id)) throw new Error('X changed: the uploader gave no media id');
      ids.push(id);
      if (ids.length < files.length) await sleep(human(200, 600));
    }
    return ids;
  }
  /**
   * Files uploaded as x.com's composer uploads them now (`composerMediaIn`): added to its store as media items for a
   * post, then those items uploaded; each upload's media id. The items stay until the post is made (`dropMedia`).
   */
  async function uploadThroughStore(m, list) {
    const store = feed.store;
    if (!store) throw new Error('X changed: the Redux store was not found, so pictures cannot be posted');
    let added;
    try {
      added = await store.dispatch(m.add(list, { location: m.where, isAmplify: false }));
    } catch (e) {
      throw new Error(`X did not take ${list.length > 1 ? 'the files' : 'the file'}: ${uploadError(e)}`);
    }
    feed.lastMediaAdd = { type: typeTag(added), keys: added && typeof added === 'object' ? keysOf(added).slice(0, 20) : null, first: Array.isArray(added) && added[0] ? keysOf(added[0]).slice(0, 30) : null };
    const items = (Array.isArray(added) ? added : (Array.isArray(get(added, 'payload')) ? get(added, 'payload') : [])).filter((x) => x && get(x, 'id') != null);
    if (items.length !== list.length) throw new Error('X changed: adding the files to a post gave no media items');
    const itemIds = items.map((x) => get(x, 'id'));
    feed.mediaItems = itemIds;
    let r;
    try {
      r = await store.dispatch(m.upload(itemIds));
    } catch (e) {
      dropMedia();
      throw new Error(`X did not take ${list.length > 1 ? 'the files' : 'the file'}: ${uploadError(e)}`);
    }
    // It answers the items as they are while uploading: each one's upload is its `uploadPromise`, which ends in the
    // media id (as `mediaId`; the item keeps it as `uploadId`).
    const ups = [];
    try {
      for (const x of Array.isArray(r) ? r : [r]) {
        const p = get(x, 'uploadPromise');
        ups.push(p && fn(get(p, 'then')) ? await p : x);
      }
    } catch (e) {
      dropMedia();
      throw new Error(`X did not take ${list.length > 1 ? 'the files' : 'the file'}: ${uploadError(e)}`);
    }
    feed.lastUpload = ups;
    feed.lastMediaUpload = { type: typeTag(r), keys: ups[0] && typeof ups[0] === 'object' ? keysOf(ups[0]).slice(0, 30) : typeTag(ups[0]) };
    const ids = ups.map((x) => first(x, ['mediaId', 'media_id_string', 'uploadId']));
    if (ids.length !== list.length || ids.some((id) => typeof id !== 'string' || !POST_ID.test(id))) {
      dropMedia();
      throw new Error('X changed: the uploader gave no media id');
    }
    return ids;
  }
  /** The media items a post was made with, out of the composer's store again. */
  function dropMedia() {
    const ids = feed.mediaItems;
    feed.mediaItems = null;
    if (!ids || !feed.media || !feed.media.drop || !feed.store) return;
    try {
      feed.store.dispatch(feed.media.drop(ids));
    } catch (e) {
      log('warn', 'the post\'s media items would not drop');
    }
  }

  // The fields feed.ts reads (timelines, notifications, users, posts), and nothing else. Keys of digits are ids (the
  // user lookup's normalized `entities.users`).
  const FEED_KEYS = new Set(
    (
      'instructions type entries entry entryId sortIndex content entryType __typename itemContent itemType items item cursorType value ' +
      'clientEventInfo element component promotedMetadata displayType tweetDisplayType ' +
      'id timestamp_ms notification_icon rich_message text notification_url url urlType template from_users target_objects ' +
      'user_results tweet_results result rest_id id_str core name screen_name created_at avatar image_url legacy description ' +
      'profile_bio entities urls expanded_url display_url followers_count friends_count statuses_count location ' +
      'relationship_perspectives following followed_by profile_image_url_https is_blue_verified verified user_id_str ' +
      'full_text display_text_range favorite_count retweet_count reply_count quote_count in_reply_to_status_id_str ' +
      'in_reply_to_user_id_str in_reply_to_screen_name retweeted_status_result quoted_status_result quoted_status_permalink ' +
      'note_tweet note_tweet_results entity_set media extended_entities media_url_https original_info width height ' +
      'ext_alt_text views count tweet user users timeline timeline_v2 data reason ' +
      // A post's page (TweetDetail): the thread a post is in, conversation modules, the instructions that add to them.
      'conversation_id_str moduleItems moduleEntryId moduleItemEntryId prepend direction displayTreatment actionText ' +
      'threaded_conversation_with_injections_v2 ' +
      // What you did to a post; a made post (sendTweet's normalized answer, a post read back alone); who liked or
      // reposted (Favoriters, Retweeters: user entries).
      'favorited retweeted tweets tweetResult user_id_str userDisplayType verification ' +
      // The language X says a post is in (translation: docs/x.md "Translating a post").
      'lang ' +
      // A home timeline (HomeTimeline, HomeLatestTimeline): where it sits, and a post's social-context line.
      'home home_timeline_urt socialContext contextType landingUrl functionalType topic ' +
      // A video's length (the Likes tab's media, docs/x.md "Your likes").
      'video_info duration_millis ' +
      // What a post can hold beyond words and pictures (docs/x.md "What a post holds"): a video's or GIF's files; a
      // card (a link's preview, a poll, a Space, a broadcast) with its binding values; an article; a community note;
      // that it was edited; the warnings on its media; why a post is not shown; the community it was posted in; who may
      // reply; bookmarks; the people, tags and links its text names.
      'variants bitrate content_type aspect_ratio sensitive_media_warning adult_content graphic_violence other ' +
      'possibly_sensitive source_status_id_str source_user_id_str additional_media_info ext_media_availability status ' +
      'card binding_values key string_value image_value boolean_value scribe_key alt ' +
      'article article_results title preview_text cover_media media_info original_img_url original_img_width ' +
      'original_img_height content_state blocks entityMap inlineStyleRanges entityRanges offset length style mutability ' +
      'media_entities media_id mediaItems mediaId markdown caption summary_text lifecycle_state metadata first_published_at_secs ' +
      'birdwatch_pivot subtitle shorttitle footer note destinationUrl ' +
      'edit_control edit_control_initial edit_tweet_ids initial_tweet_id editable_until_msecs edits_remaining is_edit_eligible ' +
      'tombstone tombstoneInfo richText unavailable_reason limitedActionResults limited_actions ' +
      'community_results community author_community_relationship community_relationship ' +
      'conversation_control policy bookmark_count bookmarked is_quote_status quoted_status_id_str ' +
      'user_mentions hashtags symbols timestamps indices richtext richtext_tags richtext_types from_index to_index ' +
      'inline_media index self_thread ' +
      // A person beyond name and counts: the kind of check mark, a label X put on them, their banner and pinned post.
      'verified_type affiliates_highlighted_label label badge userLabelType profile_banner_url pinned_tweet_ids_str ' +
      'protected can_dm parody_commentary_fan_label professional professional_type category default_profile_image ' +
      'blocking blocked_by muting want_retweets follow_request_sent'
    ).split(' '),
  );
  const FEED_MAX_NODES = 60_000;
  // A long thread's page (and a home page, its posts' authors and conversations) is bigger than a notifications page;
  // and its cursors, which come last, are copied first (an entry's order among the others is kept), so a page cut short
  // still says where more is.
  const DETAIL_MAX_NODES = 200_000;
  const isCursorEntry = (e) => {
    const id = get(e, 'entryId');
    return typeof id === 'string' && (id.startsWith('cursor-') || id.indexOf('-cursor-') >= 0) ? 1 : 0;
  };
  function copyFeed(v, kind, max = FEED_MAX_NODES) {
    let nodes = 0;
    let cut = false;
    const walk = (x, depth) => {
      if (x == null) return null;
      const t = typeof x;
      if (t === 'string') return x.length > 20_000 ? x.slice(0, 20_000) : x;
      if (t === 'number') return Number.isFinite(x) ? x : null;
      if (t === 'boolean') return x;
      if (t === 'bigint') return String(x);
      if (t !== 'object' || depth > 40) return null;
      if (++nodes > max) {
        cut = true;
        return null;
      }
      if (Array.isArray(x)) {
        const xs = x.slice(0, 500);
        if (kind === 'detail' || kind === 'home' || kind === 'likes' || kind === 'follows') xs.sort((a, b) => isCursorEntry(b) - isCursorEntry(a));
        return xs.map((y) => walk(y, depth + 1));
      }
      const out = {};
      let keys;
      try {
        keys = Object.keys(x);
      } catch (e) {
        return null;
      }
      for (const k of keys) if (FEED_KEYS.has(k) || /^\d{1,25}$/.test(k)) out[k] = walk(get(x, k), depth + 1);
      return out;
    };
    const out = walk(v, 0);
    if (cut) drop(`${kind}.too-big`);
    return out;
  }

  // Diagnostics: shapes of what was found and of the last answers (keys and types; ids as <id>), never a value.
  function jsonShape(v, depth) {
    if (v === null || v === undefined || typeof v !== 'object') return typeTag(v);
    if (depth <= 0) return Array.isArray(v) ? `array(${v.length})` : 'obj';
    if (Array.isArray(v)) return { array: v.length, first: v.length ? v.slice(0, 60).map((x) => jsonShape(x, depth - 1)).reduce(mergeShape) : null };
    const out = {};
    let n = 0;
    for (const k of Object.keys(v)) {
      if (++n > 60) break;
      out[/^\d+$/.test(k) ? '<id>' : k.slice(0, 60)] = jsonShape(get(v, k), depth - 1);
    }
    return out;
  }
  /** Two shapes as one: every key either has, so a list's shape is that of all its elements (a post with a card, one without). */
  function mergeShape(a, b) {
    if (a === b || b == null) return a;
    if (a == null) return b;
    if (typeof a !== 'object' || typeof b !== 'object') return typeof a === 'object' ? a : typeof b === 'object' ? b : a === b ? a : String(a).split('|').includes(String(b)) ? a : `${a}|${b}`.slice(0, 80);
    if ('array' in a && 'array' in b && 'first' in a && 'first' in b) return { array: Math.max(a.array, b.array), first: mergeShape(a.first, b.first) };
    const out = { ...a };
    for (const k of Object.keys(b)) out[k] = k in a ? mergeShape(a[k], b[k]) : b[k];
    return out;
  }
  /**
   * What kinds a timeline answer holds, counted: each node's `__typename`, a card's name, a media's type. A kind
   * feed.ts does not read yet shows here before anyone misses it.
   */
  function kindCounts(v) {
    const out = {};
    let nodes = 0;
    const walk = (x, depth) => {
      if (!x || typeof x !== 'object' || depth > 40 || ++nodes > 300_000) return;
      if (Array.isArray(x)) return x.forEach((y) => walk(y, depth + 1));
      const add = (k) => (out[k] = (out[k] || 0) + 1);
      const t = get(x, '__typename');
      if (typeof t === 'string' && /^\w{1,60}$/.test(t)) add(t);
      const card = get(x, 'card');
      const cn = card && typeof card === 'object' ? get(get(card, 'legacy'), 'name') : null;
      if (typeof cn === 'string') add(`card:${cn.replace(/^\d+:/, '').replace(/[^\w]/g, '').slice(0, 40)}`);
      if (typeof get(x, 'media_url_https') === 'string' && typeof get(x, 'type') === 'string') add(`media:${String(get(x, 'type')).replace(/[^\w]/g, '').slice(0, 20)}`);
      const pol = get(get(x, 'conversation_control'), 'policy');
      if (typeof pol === 'string' && /^\w{1,40}$/.test(pol)) add(`policy:${pol}`);
      const la = get(x, 'limited_actions');
      if (Array.isArray(la)) for (const l of la.slice(0, 20)) if (typeof get(l, 'action') === 'string' && /^\w{1,40}$/.test(get(l, 'action'))) add(`limited:${get(l, 'action')}`);
      if (typeof cn === 'string' && Array.isArray(get(get(card, 'legacy'), 'binding_values'))) for (const b of get(get(card, 'legacy'), 'binding_values').slice(0, 60)) if (typeof get(b, 'key') === 'string' && /^\w{1,50}$/.test(get(b, 'key')) && Object.keys(out).length < 400) add(`bind:${cn.replace(/^\d+:/, '').slice(0, 30)}:${get(b, 'key')}`);
      for (const k of ['article', 'birdwatch_pivot', 'note_tweet', 'edit_control', 'tombstone', 'community_results', 'conversation_control', 'limitedActionResults']) if (get(x, k) && typeof get(x, k) === 'object') add(`has:${k}`);
      for (const k of Object.keys(x)) walk(get(x, k), depth + 1);
    };
    try {
      walk(v, 0);
    } catch (e) {}
    return out;
  }
  function feedDiagnose() {
    let state = null;
    try {
      state = feed.store && feed.store.getState();
    } catch (e) {}
    return {
      hooks: Object.fromEntries(FEED_HOOKS.map((n) => [n, hooks[n]])),
      webpack: feed.req ? { modules: (() => { try { return Object.keys(feed.req.m).length; } catch (e) { return null; } })(), read: modulesRead, loaders: loaders.length, marked: Object.keys(marked), u: fn(feed.req.u), e: fn(feed.req.e) } : null,
      store: feed.store ? { keys: keysOf(feed.store), state: state && typeof state === 'object' ? Object.keys(state).slice(0, 120).sort() : typeTag(state) } : null,
      endpoints: feed.api ? { via: feed.apiVia, keys: keysOf(feed.api) } : null,
      notifications: feed.notif ? { keys: keysOf(feed.notif), options: jsonShape(feed.notif.getCreationOptions(), 2), chunk: feed.loaderChunk } : { loaders: loaders.length, chunks: feed.notifChunks || null, marked: (marked.notifications || []).length },
      reactors: feed.reactors ? { chunk: feed.reactorsChunk } : { chunks: feed.reactorsChunks || null, marked: (marked.reactors || []).length },
      actions: feed.actions ? { keys: (() => { try { return Object.keys(feed.api.withEndpoint(feed.actions)).slice(0, 80).sort(); } catch (e) { return null; } })() } : { marked: (marked.actions || []).length },
      // Home: the factory's method names (fetchHome, fetchHomeLatest) and the chunk loaded, or the loaders' home chunks.
      home: feed.home ? { keys: (() => { try { return Object.keys(feed.api.withEndpoint(feed.home)).slice(0, 40).sort(); } catch (e) { return null; } })(), chunk: feed.homeChunk } : { chunks: feed.homeChunks || null, marked: (marked.home || []).length },
      follows: feed.follows || Object.keys(feed.followsOps).length ? { keys: feed.follows ? (() => { try { return Object.keys(feed.api.withEndpoint(feed.follows)).slice(0, 40).sort(); } catch (e) { return null; } })() : null, ops: Object.keys(feed.followsOps).sort(), chunk: feed.followsChunk } : { chunks: feed.followsChunks || null, marked: (marked.follows || []).length },
      // The uploader: the module's export names, the one used and how many arguments it takes, the chunk loaded; else
      // the lazy components' names seen and how many modules had the upload words.
      upload: feed.upload ? { keys: feed.uploadKeys, key: feed.uploadKey, arity: feed.upload.length, chunk: feed.uploadChunk } : feed.media ? { via: 'store', keys: feed.uploadKeys, drop: !!feed.media.drop, where: typeTag(feed.media.where), chunk: feed.uploadChunk, add: feed.lastMediaAdd, up: feed.lastMediaUpload } : { loaders: feed.uploadLoaders || null, chunks: feed.uploadChunks || null, tried: feed.uploadTried || null, words: feed.uploadWords || null, named: loaders.filter((l) => l.name).length, marked: (marked.upload || []).length },
      kinds: { home: kindCounts(feed.lastHome), detail: kindCounts(feed.lastDetail), tweets: kindCounts(feed.lastTweets), likes: kindCounts(feed.lastLikes), notifications: kindCounts(feed.lastNotifications) },
      people: feed.people ? { keys: (() => { try { return Object.keys(feed.api.withEndpoint(feed.people)).slice(0, 40).sort(); } catch (e) { return null; } })() } : { marked: (marked.people || []).length },
      cards: (marked.cards || []).map((id) => { try { const ex = feed.req(id); return Object.fromEntries(Object.keys(ex).slice(0, 12).map((k) => [k, ex[k] && typeof ex[k] === 'object' ? Object.keys(ex[k]).slice(0, 60).sort() : typeof ex[k]])); } catch (e) { return null; } }),
      responses: { relation: jsonShape(feed.lastRelation, 4), notifications: jsonShape(feed.lastNotifications, 12), user: jsonShape(feed.lastUser, 6), tweets: jsonShape(feed.lastTweets, 12), detail: jsonShape(feed.lastDetail, 12), act: jsonShape(feed.lastAct, 8), created: jsonShape(feed.lastCreated, 6), reactors: jsonShape(feed.lastReactors, 12), home: jsonShape(feed.lastHome, 12), likes: jsonShape(feed.lastLikes, 12), follows: jsonShape(feed.lastFollows, 12), deleted: jsonShape(feed.lastDeleted, 6), upload: jsonShape(feed.lastUpload, 3) },
    };
  }

  // ------------------------------------------------------------------ wiring
  async function runCommand(cmd) {
    switch (cmd.kind) {
      case 'selftest':
        scan();
        return selfTest();
      case 'diagnose':
        // With a conversation: opened first (quietly), so its items' shapes are in the answer.
        return cmd.conv ? serial(() => withConversation(cmd.conv, async () => diagnose(), { quiet: true })) : diagnose();
      case 'inbox':
        scan();
        return emitInbox(true);
      case 'history':
        return serial(() => cmdHistory(cmd));
      case 'send':
        return serial(() => cmdSend(cmd));
      case 'edit':
        return serial(() => cmdEdit(cmd));
      case 'unsend':
        return serial(() => cmdUnsend(cmd));
      case 'react':
        return serial(() => cmdReact(cmd));
      case 'markRead':
        return serial(() => cmdMarkRead(cmd));
      case 'media':
        return serial(() => cmdMedia(cmd));
      case 'reveal':
        return serial(() => cmdReveal(cmd));
      case 'sync':
        return serial(() => withConversation(cmd.conv, async () => ({ count: (emitMessages(cmd.conv) || { messages: [] }).messages.length })));
      case 'feed':
        return feedRead(cmd);
      case 'profile':
        return profileRead(cmd);
      case 'follows':
        return followsRead(cmd);
      case 'post':
        return postRead(cmd);
      case 'postAct':
        return postAct(cmd);
      case 'relate':
        return relate(cmd);
      case 'user':
        return userRead(cmd);
      case 'vote':
        return pollVote(cmd);
      case 'translate':
        return translatePost(cmd);
      case 'publish':
        return publish(cmd);
      case 'reactors':
        return reactorsRead(cmd);
      case 'home':
        return homeRead(cmd);
      case 'likes':
        return likesRead(cmd);
      case 'unpublish':
        return unpublish(cmd);
      case 'requests':
        await lookAtRequests();
        return emitRequests(true) || { requests: [], loading: false, more: false };
      case 'answer':
        return serial(() => cmdAnswer(cmd));
      case 'openDirect':
        return serial(() => cmdOpenDirect(cmd));
      case 'createGroup':
        return serial(() => cmdCreateGroup(cmd));
      case 'addMembers':
        return serial(() => cmdAddMembers(cmd));
      case 'about':
        return cmdAbout(cmd);
      case 'editGroup':
        return serial(() => editGroup(cmd.conv, { title: cmd.title, description: cmd.description }));
      case 'typing':
        return serial(() => cmdTyping(cmd));
      case 'forward':
        return serial(() => cmdForward(cmd));
      default:
        throw new Error('unknown command ' + cmd.kind);
    }
  }
  cloak.onDown((payload) => {
    if (payload.t === 'settings') {
      Object.assign(settings, payload.settings || {});
      return;
    }
    if (payload.t !== 'cmd') return;
    const done = watch.take(payload);
    if (!done) return;
    Promise.resolve()
      .then(() => runCommand(payload.cmd || {}))
      .then((result) => post({ t: 'reply', id: payload.id, ok: true, result }))
      .catch((err) => post({ t: 'reply', id: payload.id, ok: false, error: String((err && err.message) || err).slice(0, 300) }))
      .finally(done);
  });

  installDevtools();
  post({ t: 'hook', version: HOOK_VERSION, path: location.pathname });
  const poll = () => {
    try {
      scan();
      if (found.graph && !K.DmEvent) void findClasses();
      if (!hooks.self.ok) findSelf();
    } catch (e) {}
    try {
      feedProbe();
    } catch (e) {}
  };
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', poll);
  setInterval(poll, 5000);
  setTimeout(reportSelfTest, 1500);
  log('info', `hook ${HOOK_VERSION} installed; navigator.webdriver=${String(navigator.webdriver)}`);
})();
