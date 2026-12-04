/*
 * MAIN-world content script on www.patreon.com, at document_start. patreon.com is a Next.js app; everything it shows
 * comes from:
 *   - its own JSON:API under /api on the same origin, sent with the session cookie, `Accept: application/vnd.api+json`,
 *     `json-api-version=1.0` and `json-api-use-default-includes=false` on every call, and on every write the header
 *     `X-CSRF-Signature` with the value of the page's `<meta name="csrf-token">`;
 *   - Stream Chat (chat.stream-io-api.com) for direct messages and community chats, signed with the token
 *     `POST /api/stream-chat/user-token` gives (the page keeps it in the cookie `stream_user_token`).
 * docs/patreon.md lists every call and where in the bundle it was read.
 *
 * This hook makes only the calls in CALLS below, each as the page makes it, with ids and cursors checked first. It
 * never calls what marks something read or seen: Stream's read and delivered marks, joining or leaving a chat, the
 * notifications' seen mark, the home feed's feedback. Its chat socket connects invisibly. A check for people (error
 * 115, reCAPTCHA, Cloudflare's "Just a moment…") stops it with an error that says so; it never answers one.
 *
 * It talks to content.js over the channel in main-world.js (put in below when the extension is copied). Plain JS on
 * purpose (no build step).
 */
(() => {
  'use strict';
  /*@include main-world@*/
  /*@include command-watch@*/
  if (!cloak.once()) return;
  const HOOK_VERSION = 1;
  const settings = { testOrigin: null };
  // The page's fetch and WebSocket as they were at document_start, before any of its scripts ran.
  const pageFetch = window.fetch;
  const PageWS = window.WebSocket;
  // Patreon's Stream Chat app key, as its bundle passes it to StreamChat.getInstance (a public key; docs/patreon.md).
  const STREAM_KEY = 'ezwwjrd7jqah';
  const STREAM_CLIENT = 'stream-chat-js-v9.31.0-browser';

  const post = (payload) => cloak.send(payload);
  const log = (level, msg) => post({ t: 'log', level, msg: String(msg).slice(0, 300) });
  const watch = commandWatch({ post, log });
  const streamBase = () => (settings.testOrigin ? settings.testOrigin + '/__stream' : 'https://chat.stream-io-api.com');
  const wsBase = () => (settings.testOrigin ? settings.testOrigin.replace(/^http/, 'ws') + '/__stream' : 'wss://chat.stream-io-api.com');
  const uuid = () => (crypto.randomUUID ? crypto.randomUUID() : Date.now().toString(36) + Math.random().toString(36).slice(2));

  // --------------------------------------------------------------- checks
  const ID = /^\d{1,20}$/;
  const MID = /^[\w-]{1,128}$/;
  const SID = /^[\w!@.-]{1,128}$/;
  const CHAT_TYPES = ['dm_creator_to_fan', 'community_chat_lounge'];
  const bad = (what) => {
    throw new Error('not ' + what);
  };
  const id = (v, what) => (ID.test(String(v)) ? String(v) : bad('a Patreon ' + what + ' id'));
  const mid = (v) => (typeof v === 'string' && MID.test(v) ? v : bad('a chat message id'));
  const chatType = (v) => (CHAT_TYPES.indexOf(v) >= 0 ? v : bad('a Patreon chat type'));
  const chatId = (v) => (typeof v === 'string' && SID.test(v) ? v : bad('a Patreon chat id'));
  const text = (v, max) => (typeof v === 'string' && v.trim() && v.length <= max ? v : bad('words to send (1 to ' + max + ' characters)'));
  const cursor = (v) => (v === undefined || v === null || v === '' ? undefined : typeof v === 'string' && /^[\w\-.:=+/%]{1,2000}$/.test(v) ? v : bad('a Patreon cursor'));
  const reaction = (v) => (typeof v === 'string' && v.length && v.length <= 32 && !/[\s/?#&%]/.test(v) ? v : bad('a reaction'));
  const item = (v) => (typeof v === 'string' && /^[\w:.-]{1,80}$/.test(v) ? encodeURIComponent(v) : bad('a Patreon comment thread id'));
  const limitOf = (v) => (Number.isInteger(v) && v > 0 && v <= 100 ? v : 50);

  // ------------------------------------------------------------- the page
  /** Cloudflare's interstitial, or a challenge frame on the page: a check for people is showing. */
  function challenged() {
    try {
      if (/^Just a moment/i.test(document.title || '')) return true;
      return !!document.querySelector('#challenge-form, #cf-challenge-running, iframe[src*="challenges.cloudflare.com"]');
    } catch (e) {
      return false;
    }
  }
  let me = null; // the current_user answer (id, name, picture, vanity), or null
  let signedOut = false;
  let meAt = 0;
  async function checkMe() {
    meAt = Date.now();
    try {
      const r = await api('GET', '/current_user', [['fields[user]', USER_FIELDS]]);
      const d = r && r.data;
      me = d && d.type === 'user' && ID.test(String(d.id)) ? { data: { id: String(d.id), type: 'user', attributes: d.attributes || {} } } : null;
      signedOut = !me;
    } catch (e) {
      if (e.status === 401) {
        me = null;
        signedOut = true;
      }
    }
    void reportPage();
  }
  function pageState() {
    if (challenged()) return 'challenge';
    if (/^\/(login|auth|signup)(\/|$)/.test(location.pathname)) return 'login';
    if (me) return 'ready';
    return signedOut ? 'login' : 'loading';
  }
  let lastPage = '';
  function reportPage() {
    const state = pageState();
    const s = JSON.stringify([state, location.pathname, me && me.data.id]);
    if (s === lastPage) return;
    lastPage = s;
    post({ t: 'page', state, path: location.pathname.slice(0, 200), self: state === 'ready' ? me : null });
  }

  // ------------------------------------------------------------ the API
  function csrf() {
    try {
      const m = document.querySelector('meta[name="csrf-token"]');
      return (m && m.getAttribute('content')) || '';
    } catch (e) {
      return '';
    }
  }
  /**
   * One call as the page's request helper makes it: `/api<path>` with the query in the order given, then its own
   * json-api parameters; JSON:API headers; the CSRF header on a write. The JSON answer, or an Error in Patreon's words.
   */
  async function api(method, path, query, body, extraHeaders) {
    const q = new URLSearchParams();
    for (const [k, v] of query || []) if (v !== undefined && v !== null) q.append(k, String(v));
    q.append('json-api-version', '1.0');
    q.append('json-api-use-default-includes', 'false');
    const headers = Object.assign({ Accept: 'application/vnd.api+json' }, extraHeaders || {});
    if (body !== undefined) headers['Content-Type'] = 'application/vnd.api+json';
    if (method !== 'GET') headers['X-CSRF-Signature'] = csrf();
    const init = { method, headers, credentials: 'include' };
    if (body !== undefined) init.body = JSON.stringify(body);
    const res = await pageFetch.call(window, '/api' + path + '?' + q.toString(), init);
    const type = (res.headers.get('content-type') || '').toLowerCase();
    let json = null;
    if (type.indexOf('json') >= 0) {
      try {
        json = await res.json();
      } catch (e) {}
    }
    const err = json && Array.isArray(json.errors) ? json.errors[0] : null;
    if (!res.ok || err) {
      let e;
      if (err && (Number(err.code) === 115 || err.challenge_metadata || err.challengeMetadata)) e = new Error('Patreon asked for a check for people: open the live view');
      else if (!json && (res.status === 403 || res.status === 503) && type.indexOf('html') >= 0) e = new Error('Patreon answered with a check for people (' + res.status + '): open the live view');
      else if (res.status === 401) e = new Error('Patreon is not signed in (live view)');
      else e = new Error('Patreon answered ' + res.status + (err && (err.detail || err.title) ? ': ' + String(err.detail || err.title).slice(0, 160) : ''));
      e.status = res.status;
      if (res.status === 401 && path !== '/current_user') {
        me = null;
        signedOut = true;
        reportPage();
      }
      throw e;
    }
    return json;
  }
  /** `include`, then `fields[type]` pairs, as the page's helper puts them. */
  const shape = (include, fields) => [['include', include], ...Object.keys(fields).map((t) => ['fields[' + t + ']', fields[t]])];

  const USER_FIELDS = 'full_name,image_url,url,vanity';
  const POST_INCLUDE = 'campaign,user,images,media,attachments_media,audio,poll.choices,poll.current_user_responses.choice,access_rules.tier';
  const POST_FIELDS = {
    post: 'title,content,teaser_text,post_type,published_at,edited_at,url,current_user_can_view,current_user_can_comment,current_user_has_liked,like_count,comment_count,min_cents_pledged_to_view,is_paid,embed,image,thumbnail,post_file',
    campaign: 'name,url,vanity,avatar_photo_image_urls',
    user: USER_FIELDS,
    media: 'image_urls,download_url,metadata,file_name,mimetype,size_bytes',
    access_rule: 'access_rule_type,amount_cents',
    reward: 'title,amount_cents,currency',
  };
  const COMMENT_INCLUDE = [
    'conversation_comment.comment.commenter',
    'conversation_comment.comment.parent',
    'conversation_comment.comment.media',
    'conversation_unavailable_comment',
    'loaded_replies.conversation_comment.comment.commenter',
    'loaded_replies.conversation_comment.comment.parent',
  ].join(',');
  const COMMENT_FIELDS = { comment: 'body,created,current_user_vote,deleted_at,reply_count,vote_sum,visibility_state,is_liked_by_creator', user: USER_FIELDS };
  // The header the page's comment list sends with every read of it.
  const CONVERSATION_HEADERS = { 'Conversation-Capabilities': 'single_thread_conversation,media_comments' };

  // ------------------------------------------------------------ Stream
  let stream = null; // { token, user, expires }: never sent anywhere but Stream
  function jwtUser(t) {
    try {
      const p = t.split('.')[1].replace(/-/g, '+').replace(/_/g, '/');
      const j = JSON.parse(atob(p + '==='.slice((p.length + 3) % 4)));
      return typeof j.user_id === 'string' ? j.user_id : null;
    } catch (e) {
      return null;
    }
  }
  function cookieToken() {
    try {
      const m = /(?:^|;\s*)stream_user_token=([^;]*)/.exec(document.cookie || '');
      if (!m) return null;
      const j = JSON.parse(decodeURIComponent(m[1]));
      const token = j && typeof j.token === 'string' ? j.token : null;
      const user = token && jwtUser(token);
      const expires = j && j.expiresAt ? Date.parse(j.expiresAt) || Number(j.expiresAt) || 0 : 0;
      return user ? { token, user, expires } : null;
    } catch (e) {
      return null;
    }
  }
  /** The chat token: the page's own while it has two minutes left, else a fresh one as the page asks for it. */
  async function streamAuth(fresh) {
    const soon = Date.now() + 120000;
    if (!fresh && stream && (!stream.expires || stream.expires > soon)) return stream;
    const kept = fresh ? null : cookieToken();
    if (kept && (!kept.expires || kept.expires > soon)) return (stream = kept);
    const r = await api('POST', '/stream-chat/user-token', [], {});
    const a = (r && r.data && r.data.attributes) || {};
    const token = typeof a.token === 'string' ? a.token : null;
    const user = token && jwtUser(token);
    if (!token || !user) throw new Error('Patreon gave no chat sign-in');
    stream = { token, user, expires: Date.parse(a.expires_at || '') || 0 };
    return stream;
  }
  // Stream's own marks of reading and delivery, and joining or leaving: never made from here (docs/patreon.md).
  const NEVER = /\/(read|unread|delivered)$|\/mark|\/(join|leave)$|channel_action/;
  /** One Stream REST call as the page's Stream client makes it, signed with the chat token; `extra` is more query. */
  async function sc(method, path, json, extra, again) {
    if (NEVER.test(path)) throw new Error('refusing a Stream call that marks or joins');
    const s = await streamAuth(false);
    const q = new URLSearchParams(extra || []);
    q.set('user_id', s.user);
    q.set('api_key', STREAM_KEY);
    if (socket.connection) q.set('connection_id', socket.connection);
    const init = { method, headers: { Authorization: s.token, 'stream-auth-type': 'jwt', 'X-Stream-Client': STREAM_CLIENT } };
    if (json !== undefined) {
      init.body = JSON.stringify(json);
      init.headers['Content-Type'] = 'application/json';
    }
    const res = await pageFetch.call(window, streamBase() + path + '?' + q.toString(), init);
    let body = null;
    try {
      body = await res.json();
    } catch (e) {}
    if (res.status === 401 && !again) {
      stream = null;
      await streamAuth(true);
      return sc(method, path, json, extra, true);
    }
    if (!res.ok) throw Object.assign(new Error('Patreon chat answered ' + res.status + (body && body.message ? ': ' + String(body.message).slice(0, 160) : '')), { status: res.status });
    return body;
  }

  // The socket: connected invisibly (user_details.invisible), so nobody sees you online; it listens, never marks.
  const LIVE = ['message.new', 'message.updated', 'message.deleted', 'reaction.new', 'reaction.updated', 'reaction.deleted', 'notification.message_new'];
  const socket = { ws: null, connection: null, want: false, backoff: 1000, ping: null, client: null };
  function trimEvent(e) {
    const ch = e.channel && typeof e.channel === 'object' ? e.channel : null;
    const out = { type: e.type, cid: e.cid, channel_type: e.channel_type, channel_id: e.channel_id, created_at: e.created_at };
    if (e.message) out.message = e.message;
    if (e.reaction) out.reaction = e.reaction;
    if (e.user) out.user = { id: e.user.id, name: e.user.name, image: e.user.image };
    if (ch) out.channel = { id: ch.id, type: ch.type, name: ch.name, image: ch.image, campaign_id: ch.campaign_id, last_message_at: ch.last_message_at };
    if (e.hard_delete) out.hard_delete = true;
    return out;
  }
  async function connectSocket() {
    socket.want = true;
    if (socket.ws && (socket.ws.readyState === 0 || socket.ws.readyState === 1)) return { state: socket.connection ? 'open' : 'connecting' };
    const s = await streamAuth(false);
    socket.client = s.user + '--' + uuid();
    const p = new URLSearchParams();
    p.set('json', JSON.stringify({ user_id: s.user, user_details: { id: s.user, invisible: true }, client_request_id: uuid() }));
    p.set('api_key', STREAM_KEY);
    p.set('authorization', s.token);
    p.set('stream-auth-type', 'jwt');
    p.set('X-Stream-Client', STREAM_CLIENT);
    const ws = new PageWS(wsBase() + '/connect?' + p.toString());
    socket.ws = ws;
    post({ t: 'chatSocket', state: 'connecting' });
    ws.onmessage = (m) => {
      let e;
      try {
        e = JSON.parse(m.data);
      } catch (err) {
        return;
      }
      if (!e || typeof e !== 'object') return;
      if (e.type === 'connection.ok' || (e.type === 'health.check' && typeof e.connection_id === 'string' && !socket.connection)) {
        const was = socket.connection;
        socket.connection = typeof e.connection_id === 'string' ? e.connection_id : socket.connection;
        socket.backoff = 1000;
        if (!was && socket.connection) post({ t: 'chatSocket', state: 'open' });
        return;
      }
      if (e.type === 'connection.error' || e.error) {
        // An expired token: a fresh one on the next try.
        stream = null;
        return;
      }
      if (LIVE.indexOf(e.type) >= 0) post({ t: 'stream', ev: trimEvent(e) });
    };
    ws.onclose = () => {
      if (socket.ws !== ws) return;
      socket.ws = null;
      socket.connection = null;
      clearInterval(socket.ping);
      post({ t: 'chatSocket', state: 'closed' });
      if (!socket.want) return;
      setTimeout(() => void connectSocket().catch((e) => log('warn', 'chat socket: ' + e.message)), socket.backoff);
      socket.backoff = Math.min(socket.backoff * 2, 5 * 60000);
    };
    ws.onerror = () => {
      try {
        ws.close();
      } catch (e) {}
    };
    clearInterval(socket.ping);
    // As the SDK keeps its connection: a health check every 25 s.
    socket.ping = setInterval(() => {
      try {
        if (socket.ws === ws && ws.readyState === 1) ws.send(JSON.stringify([{ type: 'health.check', client_id: socket.client }]));
      } catch (e) {}
    }, 25000);
    return { state: 'connecting' };
  }
  function closeSocket() {
    socket.want = false;
    const ws = socket.ws;
    socket.ws = null;
    socket.connection = null;
    clearInterval(socket.ping);
    try {
      if (ws) ws.close();
    } catch (e) {}
    return { state: 'off' };
  }

  // ------------------------------------------------------------ media
  const MEDIA = /(^|\.)patreonusercontent\.com$|^c\d+\.patreon\.com$|^[\w-]+\.stream-io-cdn\.com$/;
  async function media(u) {
    let url;
    try {
      url = new URL(String(u));
    } catch (e) {
      throw new Error('not a picture address');
    }
    const test = settings.testOrigin && String(u).indexOf(settings.testOrigin + '/') === 0;
    const own = url.protocol === 'https:' && url.hostname === 'www.patreon.com' && url.pathname === '/file';
    if (!test && !own && !(url.protocol === 'https:' && MEDIA.test(url.hostname))) throw new Error('refusing a picture from outside Patreon');
    // As an <img> or a download link loads it: cookies only on Patreon's own file links.
    const res = await pageFetch.call(window, url.href, test ? {} : { credentials: own ? 'include' : 'omit' });
    if (!res.ok) throw new Error('picture answered ' + res.status);
    const buf = new Uint8Array(await res.arrayBuffer());
    if (buf.length > 25 * 1024 * 1024) throw new Error('picture too large');
    let bin = '';
    for (let i = 0; i < buf.length; i += 0x8000) bin += String.fromCharCode.apply(null, buf.subarray(i, i + 0x8000));
    return { mime: res.headers.get('content-type') || 'application/octet-stream', base64: btoa(bin) };
  }

  // Writes one at a time, in the order asked.
  let chain = Promise.resolve();
  const serial = (f) => {
    const r = chain.then(f, f);
    chain = r.catch(() => {});
    return r;
  };

  /**
   * Every call this hook makes. Reads: who you are, your memberships, the Following timeline, a post, its comments
   * and replies, the notifications and the bell's count, a person, a creator's page, the chats, a chat's messages, a
   * thread's replies. Writes: a post's like, a comment's vote, a comment or reply, deleting your comment, and in the
   * chats sending, editing, deleting and reacting.
   */
  const CALLS = {
    currentUser: () => api('GET', '/current_user', [['fields[user]', USER_FIELDS]]),
    memberships: () =>
      api('GET', '/current_user', [
        ['include', 'active_memberships.campaign,active_memberships.campaign.creator'],
        ['fields[campaign]', 'avatar_photo_image_urls,creation_name,is_nsfw,name,published_at,summary,url,vanity'],
        ['fields[member]', 'is_free_member,is_free_trial,access_expires_at,patron_status'],
        ['fields[user]', USER_FIELDS],
      ]),
    // The Following timeline, newest first, a page.
    home: (c) => api('GET', '/stream', [...shape(POST_INCLUDE, POST_FIELDS), ['filter[is_following]', 'true'], ['sort', '-published_at'], ['page[cursor]', cursor(c.cursor)]]),
    post: (c) => api('GET', '/posts/' + id(c.id, 'post'), shape(POST_INCLUDE, POST_FIELDS)),
    comments: (c) => api('GET', '/posts/' + id(c.id, 'post') + '/conversations', [...shape(COMMENT_INCLUDE, COMMENT_FIELDS), ['sort', '-created'], ['page[size]', 10], ['page[cursor]', cursor(c.cursor)]], undefined, CONVERSATION_HEADERS),
    replies: (c) =>
      api('GET', '/posts/' + id(c.id, 'post') + '/conversations/' + item(c.item), [...shape(COMMENT_INCLUDE, COMMENT_FIELDS), ['sort', 'created'], ['page[size]', 10], ['page[cursor]', cursor(c.cursor)]], undefined, CONVERSATION_HEADERS),
    // The bell's list (unconfirmed: docs/patreon.md). A read only: nothing here marks it seen.
    notifications: (c) => api('GET', '/notifications', [['page[size]', 20], ['page[cursor]', cursor(c.cursor)]]),
    badges: () => api('GET', '/badges', []),
    user: (c) => api('GET', '/user/' + id(c.id, 'user'), [['fields[user]', USER_FIELDS + ',about']]),
    campaign: (c) =>
      api('GET', '/campaigns/' + id(c.id, 'campaign'), [
        ['include', 'creator,rewards'],
        ['fields[campaign]', 'name,vanity,url,summary,avatar_photo_image_urls'],
        ['fields[reward]', 'title,amount_cents,currency,description'],
        ['fields[user]', USER_FIELDS],
      ]),
    likePost: (c) => serial(() => api(c.remove ? 'DELETE' : 'POST', '/posts/' + id(c.id, 'post') + '/likes', [])),
    voteComment: (c) =>
      serial(() => {
        const cid = id(c.id, 'comment');
        return api('POST', '/comments/' + cid + '/votes', [], { data: { type: 'comment-vote', attributes: { vote: c.remove ? '0' : '1' }, relationships: { comment: { data: { type: 'comment', id: cid } } } } });
      }),
    comment: (c) =>
      serial(() => {
        const rel = { post: { data: { type: 'post', id: id(c.post, 'post') } } };
        if (c.parent !== undefined) rel.parent = { data: { type: 'comment', id: id(c.parent, 'comment') } };
        return api('POST', '/comments', [['include', 'commenter'], ['fields[user]', USER_FIELDS]], { data: { type: 'comment', attributes: { body: text(c.text, 100000) }, relationships: rel } });
      }),
    uncomment: (c) => serial(() => api('DELETE', '/comments/' + id(c.id, 'comment'), [])),
    chatSelf: () => streamAuth(false).then((s) => ({ user: s.user })),
    chatConnect: () => connectSocket(),
    chatClose: () => closeSocket(),
    // Your chats, newest first, as the Messages page lists them (with the socket open, watched for their changes).
    chats: (c) => {
      const offset = c.offset === undefined ? 0 : Number.isInteger(c.offset) && c.offset >= 0 && c.offset < 1000 ? c.offset : bad('an offset');
      return streamAuth(false).then((s) =>
        sc('POST', '/channels', {
          filter_conditions: { $and: [{ type: { $in: CHAT_TYPES } }, { members: { $in: [s.user] } }, { last_message_at: { $exists: true } }] },
          sort: [{ field: 'last_message_at', direction: -1 }],
          state: true,
          watch: !!socket.connection,
          presence: false,
          limit: 30,
          offset,
          message_limit: 25,
        }),
      );
    },
    chat: (c) => {
      const before = c.before === undefined ? undefined : mid(c.before);
      const limit = limitOf(c.limit);
      return sc('POST', '/channels/' + chatType(c.type) + '/' + chatId(c.id) + '/query', { state: true, watch: false, presence: false, messages: before ? { limit, id_lt: before } : { limit } });
    },
    // A thread's replies, as the SDK's getReplies asks for them.
    thread: (c) => {
      const extra = [['limit', String(limitOf(c.limit))]];
      if (c.before !== undefined) extra.push(['id_lt', mid(c.before)]);
      return sc('GET', '/messages/' + mid(c.parent) + '/replies', undefined, extra);
    },
    chatSend: (c) => serial(() => sc('POST', '/channels/' + chatType(c.type) + '/' + chatId(c.id) + '/message', { message: { text: text(c.text, 5000), ...(c.parent !== undefined ? { parent_id: mid(c.parent) } : {}) } })),
    chatEdit: (c) => serial(() => sc('POST', '/messages/' + mid(c.message), { message: { id: mid(c.message), text: text(c.text, 5000) } })),
    chatDelete: (c) => serial(() => sc('DELETE', '/messages/' + mid(c.message))),
    chatReact: (c) =>
      serial(() => {
        const msg = mid(c.message);
        const type = reaction(c.type);
        return c.remove ? sc('DELETE', '/messages/' + msg + '/reaction/' + encodeURIComponent(type)) : sc('POST', '/messages/' + msg + '/reaction', { reaction: { type }, enforce_unique: true });
      }),
    media: (c) => media(c.url),
    self: async () => {
      if (!me && Date.now() - meAt > 5000) await checkMe();
      return { state: pageState(), self: me, path: location.pathname.slice(0, 200), version: HOOK_VERSION };
    },
  };

  async function runCommand(cmd) {
    const f = Object.prototype.hasOwnProperty.call(CALLS, cmd.kind) ? CALLS[cmd.kind] : null;
    if (!f) throw new Error('unknown command ' + cmd.kind);
    const state = pageState();
    if (cmd.kind !== 'self' && cmd.kind !== 'media' && cmd.kind !== 'chatClose') {
      if (state === 'challenge') throw new Error('Patreon is showing a check for people: open the live view');
      if (state === 'login') throw new Error('Patreon is not signed in (live view)');
    }
    return f(cmd);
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
      .catch((err) => post({ t: 'reply', id: payload.id, ok: false, error: String((err && err.message) || err).slice(0, 300), ...(err && err.status ? { status: err.status } : {}) }))
      .finally(done);
  });

  post({ t: 'hook', version: HOOK_VERSION, path: location.pathname.slice(0, 200) });
  const loaded = () => {
    reportPage();
    void checkMe();
  };
  if (document.readyState === 'complete') loaded();
  else window.addEventListener('load', loaded);
  setInterval(() => {
    // Who is signed in, again every five minutes (and half a minute after a sign-out, to see a sign-in).
    if (Date.now() - meAt > 5 * 60000 || (signedOut && Date.now() - meAt > 30000)) void checkMe();
    else reportPage();
  }, 3000);
  log('info', 'hook ' + HOOK_VERSION + ' installed');
})();
