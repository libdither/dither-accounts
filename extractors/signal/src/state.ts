/**
 * Adapter state that signal-cli does not keep for us, in <accountDir>/state.sqlite:
 *
 *   dms       peers we have a 1:1 with (Signal has no conversation list)
 *   index     recent message ids -> conversation, text, quoted message, files:
 *             read syncs and receipts carry no conversation, quotes and edits
 *             want the original, deletions remove the downloaded files. Every
 *             edit's own id (anyone's) points at the message it edits, and that
 *             message keeps its newest edit's timestamp: Signal names an edited
 *             message by its newest version in reactions, quotes, deletes, pins,
 *             receipts and further edits (docs/signal.md "Edits")
 *   unread    incoming messages not yet acknowledged with a read receipt
 *   expiring  disappearing messages and when their timer started
 *   pins      pins that end by themselves, and when
 *   groups    last seen group details, to describe group updates and admin changes
 *   abouts    the About text and emoji last seen for each contact, to tell a change
 *   heard     1:1 peers who wrote to you, and when their first message came: a message request, unless the
 *             conversation is yours (`ours`) or signal-cli says it was accepted (add.ts isMessageRequest)
 *   ours      1:1 peers you wrote to (here or on another device) or whose request you accepted here
 *   invites   groups you are invited to: who invited you (when a group update said) and since when
 *   keys      each person's identity key as last seen (people.ts KnownKey), to tell when their safety number changes
 *   username  your username and its link as updateAccount last said them (signal-cli cannot read the link otherwise)
 *   seenAt    when the daemon was last up and read, to tell a long outage (a sync request follows one)
 *   syncedAt  when a sync request last went to your phone
 *   stories   the owner turned stories on (off unless they did; the daemon reads it when it starts)
 *   storyFiles  files signal-cli downloaded for stories, and when each story ends: deleted then
 *
 * Each debounced flush commits one transaction.
 */

import { Database } from 'bun:sqlite';
import { closeSync, existsSync, openSync, readFileSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import type { PinTimer, QuoteSource } from './mapping.ts';
import type { KnownKey } from './people.ts';
import type { SigGroup } from './types.ts';

export interface Expiring {
  id: string;
  conversation: string;
  ts: number;
  ttl: number; // seconds
  started?: number; // ms epoch; unset until read
  files?: string[];
}

interface StateFile {
  v: 1;
  dms: string[];
  index: [id: string, entry: IndexEntry][];
  unread: Record<string, [author: string, ts: number][]>;
  expiring: Expiring[];
  pins?: PinTimer[];
  groups: Record<string, SigGroup>;
  abouts?: Record<string, About>;
  heard?: Record<string, number>;
  ours?: string[];
  invites?: Record<string, Invite>;
  keys?: Record<string, KnownKey>;
  username?: { name: string; link?: string } | null;
  seenAt?: number;
  syncedAt?: number;
  stories?: boolean;
  storyFiles?: [path: string, until: number][];
}

/** An invitation to a group: who sent it, when a group update named them, and since when (ms epoch). */
export interface Invite {
  by?: string;
  ts: number;
}

/** Someone's About as last seen: text and emoji, each left out when not set. */
export interface About {
  t?: string;
  e?: string;
}

interface IndexEntry {
  c: string; // conversation
  t: string; // plain text (truncated)
  r?: string; // quoted message id
  f?: string[]; // downloaded attachment files
  o?: string; // the message this edit's id stands for
  l?: number; // the newest edit's timestamp, on the message it edits
  q?: QuoteSource; // what a reply to it quotes
}

const INDEX_MAX = 5000;
const TEXT_MAX = 280;
const UNREAD_MAX = 500;

// A delete followed by a set must also move the row to the end of the message index.
// Keep both operations pending until the transaction commits, including on write failure.
class PendingMap<T> extends Map<string, T> {
  readonly removed = new Set<string>();
  readonly changed = new Set<string>();

  override set(key: string, value: T) {
    this.changed.add(key);
    return super.set(key, value);
  }

  override delete(key: string) {
    if (!super.delete(key)) return false;
    this.changed.delete(key);
    this.removed.add(key);
    return true;
  }

  override clear() {
    for (const key of this.keys()) this.delete(key);
  }

  committed() {
    this.changed.clear();
    this.removed.clear();
  }
}

export class AdapterState {
  dms = new Set<string>();
  /** insertion-ordered; oldest first */
  private index = new PendingMap<IndexEntry>();
  unread = new PendingMap<[string, number][]>();
  readonly expiring = new PendingMap<Expiring>();
  pins: PinTimer[] = [];
  groups = new Map<string, SigGroup>();
  abouts = new Map<string, About>();
  heard = new Map<string, number>();
  ours = new Set<string>();
  invites = new Map<string, Invite>();
  keys = new Map<string, KnownKey>();
  username: { name: string; link?: string } | null = null;
  seenAt = 0;
  syncedAt = 0;
  stories = false;
  storyFiles: [path: string, until: number][] = [];
  private timer?: Timer;
  private closed = false;

  private readonly db: Database;
  private readonly collections = { index: this.index, unread: this.unread, expiring: this.expiring };
  private readonly saved = new Map<string, string>();

  constructor(dir: string) {
    const path = join(dir, 'state.sqlite');
    const legacy = join(dir, 'state.json');
    if (!existsSync(path)) closeSync(openSync(path, 'wx', 0o600));
    this.db = new Database(path);
    try {
      this.db.exec('PRAGMA secure_delete = ON; PRAGMA synchronous = EXTRA');
      this.db.exec('CREATE TABLE IF NOT EXISTS entries (section TEXT, name TEXT, value TEXT NOT NULL, PRIMARY KEY(section, name))');
      if (this.db.query("SELECT 1 FROM entries WHERE section='meta' AND name='v'").get()) {
        this.restore();
      } else {
        if (existsSync(legacy)) {
          const raw = readFileSync(legacy, 'utf8');
          let data: StateFile;
          try {
            data = JSON.parse(raw);
          } catch {
            throw new Error('Invalid Signal state.json');
          }
          if (data?.v !== 1) throw new Error('Unknown Signal state format');
          this.load(data);
        }
        this.flush();
      }
      // Only remove the old copy after commit. A crash in between must never replay it.
      if (existsSync(legacy)) unlinkSync(legacy);
    } catch (err) {
      this.db.close();
      throw err;
    }
  }

  private restore() {
    const meta = this.db.query<{ name: string; value: string }, []>("SELECT name, value FROM entries WHERE section='meta'").all();
    for (const { name, value } of meta) this.saved.set(name, value);
    const data = Object.fromEntries(meta.map(({ name, value }) => [name, JSON.parse(value)]));
    if (data.v !== 1) throw new Error('Unknown Signal state format');
    this.load(data);
    const rows = this.db.query<{ name: string; value: string }, [string]>('SELECT name, value FROM entries WHERE section=? ORDER BY rowid');
    for (const [section, map] of Object.entries(this.collections)) {
      for (const { name, value } of rows.iterate(section)) map.set(name, JSON.parse(value));
      map.committed();
    }
  }

  private load(s: Partial<StateFile>) {
    for (const d of s.dms ?? []) this.dms.add(d);
    for (const [id, e] of s.index ?? []) if (e && typeof e === 'object') this.index.set(id, e);
    // From before messages kept their newest edit: the edits' own ids (yours, then) say it.
    for (const [id, e] of this.index) {
      const o = e.o ? this.index.get(e.o) : undefined;
      const ts = Number(id.slice(id.lastIndexOf(':') + 1));
      if (o && Number.isSafeInteger(ts) && ts > (o.l ?? 0)) o.l = ts;
    }
    for (const [c, list] of Object.entries(s.unread ?? {})) this.unread.set(c, list);
    for (const e of s.expiring ?? []) this.expiring.set(e.id, e);
    this.pins = s.pins ?? [];
    for (const [id, g] of Object.entries(s.groups ?? {})) this.groups.set(id, g);
    for (const [id, a] of Object.entries(s.abouts ?? {})) this.abouts.set(id, a);
    for (const [id, ts] of Object.entries(s.heard ?? {})) if (typeof ts === 'number') this.heard.set(id, ts);
    for (const id of s.ours ?? []) this.ours.add(id);
    for (const [id, inv] of Object.entries(s.invites ?? {})) if (inv && typeof inv.ts === 'number') this.invites.set(id, inv);
    for (const [id, k] of Object.entries(s.keys ?? {})) if (k && typeof k.f === 'string') this.keys.set(id, k);
    if (s.username?.name) this.username = s.username;
    this.seenAt = typeof s.seenAt === 'number' ? s.seenAt : 0;
    this.syncedAt = typeof s.syncedAt === 'number' ? s.syncedAt : 0;
    this.stories = s.stories === true;
    this.storyFiles = (s.storyFiles ?? []).filter((x) => Array.isArray(x) && typeof x[0] === 'string' && typeof x[1] === 'number');
    // From before message requests were kept: who wrote in a 1:1 and is still unread, as when their first message came.
    if (s.heard === undefined) {
      for (const [c, list] of this.unread) {
        const m = /^dm:([^:]+):([^:]+)$/.exec(c);
        if (!m || m[1] === m[2]) continue;
        const ts = list.filter(([a]) => a === m[2]).map(([, t]) => t);
        if (ts.length) this.heard.set(m[2], Math.min(...ts));
      }
    }
  }

  clear() {
    this.dms.clear();
    this.index.clear();
    this.unread.clear();
    this.expiring.clear();
    this.pins = [];
    this.groups.clear();
    this.abouts.clear();
    this.heard.clear();
    this.ours.clear();
    this.invites.clear();
    this.keys.clear();
    this.username = null;
    this.seenAt = 0;
    this.syncedAt = 0;
    this.save();
  }

  remember(id: string, conversation: string, text: string, replyTo?: string, files?: string[], quote?: QuoteSource) {
    const prev = this.index.get(id);
    this.index.delete(id);
    const r = replyTo ?? prev?.r;
    const f = files?.length ? files : prev?.f;
    // An edit keeps the files of the message it edits, and a quote of it shows them still.
    const q = quote ? { ...quote, ...(!quote.a && prev?.q?.a ? { a: prev.q.a } : {}) } : prev?.q;
    const t = text.length > TEXT_MAX ? text.slice(0, TEXT_MAX - 1) + '…' : text;
    this.index.set(id, { c: conversation, t, ...(r ? { r } : {}), ...(f ? { f } : {}), ...(q ? { q } : {}), ...(prev?.o ? { o: prev.o } : {}), ...(prev?.l ? { l: prev.l } : {}) });
    while (this.index.size > INDEX_MAX) this.index.delete(this.index.keys().next().value!);
    this.save();
  }

  /** Drop a deleted message and its edits' ids; returns its downloaded files. */
  forget(id: string): string[] {
    const e = this.index.get(id);
    if (!e) return [];
    this.index.delete(id);
    if (e.l) for (const [k, x] of this.index) if (x.o === id) this.index.delete(k);
    this.save();
    return e.f ?? [];
  }

  conversationOf(id: string) {
    return this.index.get(id)?.c;
  }

  /**
   * An edit, by its own id (`<author>:<edit's timestamp>`): what names it later (a receipt, a reaction, the next edit)
   * counts for the message it edits, however many edits came between. The message keeps the newest edit's timestamp.
   */
  alias(editId: string, target: string, conversation: string) {
    const original = this.originalOf(target) ?? target;
    if (editId === original) return;
    const ts = Number(editId.slice(editId.lastIndexOf(':') + 1));
    this.index.delete(editId);
    this.index.set(editId, { c: conversation, t: '', o: original });
    const e = this.index.get(original);
    if (Number.isSafeInteger(ts) && ts > (e?.l ?? 0)) {
      if (e) this.index.set(original, { ...e, l: ts });
      // Not seen here (linked later): a place for its newest timestamp until it is.
      else this.index.set(original, { c: conversation, t: '', l: ts });
    }
    while (this.index.size > INDEX_MAX) this.index.delete(this.index.keys().next().value!);
    this.save();
  }

  /** The message an edit's own id stands for. */
  originalOf(id: string) {
    return this.index.get(id)?.o;
  }

  /** The timestamp Signal names a message by now: its newest edit's, when it has been edited (else undefined). */
  latestTsOf(id: string) {
    return this.index.get(this.originalOf(id) ?? id)?.l;
  }

  textOf(id: string) {
    return this.index.get(id)?.t;
  }

  replyOf(id: string) {
    return this.index.get(id)?.r;
  }

  /** What a reply to this message quotes, when this device has seen it since quotes were kept. */
  quoteOf(id: string) {
    return this.index.get(id)?.q;
  }

  addUnread(conversation: string, author: string, ts: number) {
    const list = this.unread.get(conversation) ?? [];
    if (!list.some(([a, t]) => a === author && t === ts)) list.push([author, ts]);
    if (list.length > UNREAD_MAX) list.splice(0, list.length - UNREAD_MAX);
    this.unread.set(conversation, list);
    this.save();
  }

  /** Remove and return unread entries up to `upToTs`. */
  takeUnread(conversation: string, upToTs: number): [string, number][] {
    const list = this.unread.get(conversation) ?? [];
    const taken = list.filter(([, t]) => t <= upToTs);
    const left = list.filter(([, t]) => t > upToTs);
    if (left.length) this.unread.set(conversation, left);
    else this.unread.delete(conversation);
    if (taken.length) this.save();
    return taken;
  }

  save() {
    if (this.closed || this.timer) return;
    this.timer = setTimeout(() => {
      try {
        this.flush();
      } catch {
        console.error('[signal] could not persist adapter state');
      }
    }, 1000);
  }

  flush() {
    clearTimeout(this.timer);
    this.timer = undefined;
    // Compare the smaller, infrequently changed sections individually. The hot collections
    // above only serialize rows that changed, even with many pending expiry timers.
    const data: Omit<StateFile, 'index' | 'unread' | 'expiring'> = {
      v: 1,
      dms: [...this.dms],
      pins: this.pins,
      groups: Object.fromEntries(this.groups),
      abouts: Object.fromEntries(this.abouts),
      heard: Object.fromEntries(this.heard),
      ours: [...this.ours],
      invites: Object.fromEntries(this.invites),
      keys: Object.fromEntries(this.keys),
      username: this.username,
      seenAt: this.seenAt,
      syncedAt: this.syncedAt,
      stories: this.stories,
      storyFiles: this.storyFiles,
    };
    const updates = new Map<string, string>();
    for (const [key, item] of Object.entries(data)) {
      const value = JSON.stringify(item);
      if (this.saved.get(key) !== value) updates.set(key, value);
    }
    const put = this.db.query('INSERT INTO entries VALUES (?, ?, ?) ON CONFLICT(section, name) DO UPDATE SET value=excluded.value');
    const remove = this.db.query('DELETE FROM entries WHERE section=? AND name=?');
    this.db.transaction(() => {
      for (const [key, value] of updates) put.run('meta', key, value);
      for (const [section, map] of Object.entries(this.collections)) {
        for (const key of map.removed) remove.run(section, key);
        for (const key of map.changed) put.run(section, key, JSON.stringify(map.get(key)));
      }
    })();
    for (const [key, value] of updates) this.saved.set(key, value);
    for (const map of Object.values(this.collections)) map.committed();
  }

  close() {
    if (this.closed) return;
    this.flush();
    this.db.close();
    this.closed = true;
  }
}
