import { expect, test } from 'bun:test';
import { ingestInbox, ingestMessages, XState } from '../src/ingest.ts';
import type { RawInbox, RawMessages } from '../src/raw.ts';
import { ALICE, BOB, conv, file, msg, notice, SELF, T0 } from './fixtures.ts';

const inbox = (over: Partial<RawInbox> = {}): RawInbox => ({ conversations: [conv()], typing: [], loading: false, loadedFromDb: true, keysChecked: true, more: false, failed: false, ...over });
const open = (messages: RawMessages['messages'], over: Partial<RawMessages> = {}): RawMessages => ({ conv: '1001-2002', legacy: true, participants: [], readOnly: false, readOnlyReason: null, older: false, newest: false, quiet: true, messages, notices: [], other: {}, ...over });
const types = (evs: { t: string }[]) => evs.map((e) => e.t);

test('the inbox: people, then conversations, then read state; once each until something changes', () => {
  const st = new XState();
  st.selfId = SELF;
  const a = ingestInbox(st, inbox());
  expect(types(a.events)).toEqual(['identity', 'conversation', 'read']);
  expect(a.events[2]).toEqual({ t: 'read', conversation: '1001-2002', upToTs: T0, unread: 0 });
  // Nothing announced in it yet: worth a look.
  expect(a.newer).toEqual(['1001-2002']);
  expect(ingestInbox(st, inbox()).events).toEqual([]);
  const b = ingestInbox(st, inbox({ conversations: [conv({ unread: 2, lastSeq: '5', lastTs: T0 + 1000 })] }));
  expect(types(b.events)).toEqual(['conversation']);
  // Unread with no known message to put the mark at: no read event rather than a wrong one.
  expect(b.newer).toEqual(['1001-2002']);
});

test('after a restart, only conversations with something newer than what was announced', () => {
  const st = new XState({ '1001-2002': '3', g1: '9' });
  st.selfId = SELF;
  const r = ingestInbox(st, inbox({ conversations: [conv(), conv({ id: 'g1', group: true, lastSeq: '10' })] }));
  expect(r.newer).toEqual(['g1']);
});

test('typing: a start for who began, a stop for who ended', () => {
  const st = new XState();
  st.selfId = SELF;
  expect(ingestInbox(st, inbox({ typing: [{ conv: '1001-2002', users: [ALICE.id, SELF] }] })).events.filter((e) => e.t === 'typing')).toEqual([{ t: 'typing', conversation: '1001-2002', author: ALICE.id, ttl: 8000 }]);
  expect(ingestInbox(st, inbox({ typing: [] })).events.filter((e) => e.t === 'typing')).toEqual([{ t: 'typing', conversation: '1001-2002', author: ALICE.id, stop: true }]);
});

test('messages: backfill the first time; live once something is known and a newer one comes', () => {
  const st = new XState();
  st.selfId = SELF;
  ingestInbox(st, inbox());
  const first = ingestMessages(st, open([msg(), msg({ id: 'm2', seq: '2', ts: T0 + 1 })]), { now: T0 + 5000 });
  expect(first.filter((e) => e.t === 'message').map((e: any) => [e.message.nativeId, e.live])).toEqual([
    ['m1', false],
    ['m2', false],
  ]);
  // Alice was announced with the inbox: not again for her message.
  expect(first.filter((e) => e.t === 'identity')).toEqual([]);
  expect(st.seen.get('1001-2002')).toBe('2');
  const later = ingestMessages(st, open([msg(), msg({ id: 'm2', seq: '2', ts: T0 + 1 }), msg({ id: 'm3', seq: '3', ts: T0 + 60_000, sender: BOB.id, senderUser: BOB, text: 'new' })]), { now: T0 + 61_000 });
  expect(later.filter((e) => e.t === 'message').map((e: any) => [e.message.nativeId, e.live])).toEqual([['m3', true]]);
  // History is backfill whatever its times.
  const hist = ingestMessages(st, open([msg({ id: 'm0', seq: '0', ts: T0 - 1000 })]), { backfill: true, now: T0 + 62_000 });
  expect(hist.filter((e) => e.t === 'message').map((e: any) => e.live)).toEqual([false]);
  // A history page of messages sent before sends them again, as backfill: the hub counts a page by what comes with it.
  const again = ingestMessages(st, open([msg(), msg({ id: 'm2', seq: '2', ts: T0 + 1 })]), { backfill: true, now: T0 + 63_000 });
  expect(again.filter((e) => e.t === 'message').map((e: any) => [e.message.nativeId, e.live, e.message.editedTs])).toEqual([
    ['m1', false, undefined],
    ['m2', false, undefined],
  ]);
  // Outside backfill, unchanged messages are not sent again.
  expect(ingestMessages(st, open([msg(), msg({ id: 'm2', seq: '2', ts: T0 + 1 })]), { now: T0 + 64_000 }).filter((e) => e.t === 'message')).toEqual([]);
});

test('an edit sends the message again with when it was seen; reactions are diffed per person', () => {
  const st = new XState();
  st.selfId = SELF;
  ingestMessages(st, open([msg({ reactions: [{ emoji: '👍', users: [ALICE.id], mine: false, attachmentId: null }] })]), { now: T0 });
  const ev = ingestMessages(st, open([msg({ text: 'hi there', edited: true, reactions: [{ emoji: '❤️', users: [], mine: true, attachmentId: null }] })]), { now: T0 + 9 });
  expect(ev).toEqual([
    { t: 'message', message: expect.objectContaining({ nativeId: 'm1', body: 'hi there', editedTs: T0 + 9, extra: expect.objectContaining({ edited: true }) }), live: false },
    { t: 'reaction', conversation: '1001-2002', message: 'm1', author: SELF, key: '❤️' },
    { t: 'reaction', conversation: '1001-2002', message: 'm1', author: ALICE.id, key: '👍', remove: true },
  ]);
  expect(ingestMessages(st, open([msg({ text: 'hi there', edited: true, reactions: [{ emoji: '❤️', users: [], mine: true, attachmentId: null }] })]), { now: T0 + 10 })).toEqual([]);
});

test('deletes: a message the page hides, and one gone from inside the loaded range', () => {
  const st = new XState();
  st.selfId = SELF;
  const three = [msg(), msg({ id: 'm2', seq: '2' }), msg({ id: 'm3', seq: '3' })];
  ingestMessages(st, open(three));
  expect(ingestMessages(st, open([three[0]!, { ...three[1]!, hidden: 'Deleted' }, three[2]!]))).toEqual([{ t: 'delete', conversation: '1001-2002', nativeId: 'm2' }]);
  ingestMessages(st, open(three));
  // m2 vanished between m1 and m3: deleted. A window that no longer reaches m1 deletes nothing.
  expect(ingestMessages(st, open([three[0]!, three[2]!]))).toEqual([{ t: 'delete', conversation: '1001-2002', nativeId: 'm2' }]);
  expect(ingestMessages(st, open([msg({ id: 'm3', seq: '3' }), msg({ id: 'm4', seq: '4' })])).filter((e) => e.t === 'delete')).toEqual([]);
});

test('the newest message unsent: gone past the end of a list that reaches the newest, once the inbox row agrees', () => {
  const st = new XState();
  st.selfId = SELF;
  const row = (lastSeq: string) => ingestInbox(st, inbox({ conversations: [conv({ lastSeq })] }));
  const gone = (messages: RawMessages['messages'], over: Partial<RawMessages> = {}) => ingestMessages(st, open(messages, over)).filter((e) => e.t === 'delete');
  const [m1, m2, m3] = [msg({ id: 'm1', seq: '1' }), msg({ id: 'm2', seq: '2' }), msg({ id: 'm3', seq: '3' })];
  row('3');
  ingestMessages(st, open([m1, m2, m3], { newest: true }));
  // A page cut off before a time (history) holds no newest message: nothing past its end is taken for gone.
  row('2');
  expect(gone([m1, m2])).toEqual([]);
  // The row still names something as new as m3 (it has not caught up, or a reaction came after): m3 stays.
  row('3');
  expect(gone([m1, m2], { newest: true })).toEqual([]);
  row('2');
  expect(gone([m1, m2], { newest: true })).toEqual([{ t: 'delete', conversation: '1001-2002', nativeId: 'm3' }]);
  // Told once, and with one message left in the list too.
  row('1');
  expect(gone([m1], { newest: true })).toEqual([{ t: 'delete', conversation: '1001-2002', nativeId: 'm2' }]);
  expect(gone([m1], { newest: true })).toEqual([]);
});

test('a row that changes what it shows with no newer message (a reaction, an edit, an unsend) is looked at again', () => {
  const st = new XState({ '1001-2002': '3' });
  st.selfId = SELF;
  // The first mark after a start is only remembered: nothing to compare it with.
  expect(ingestInbox(st, inbox({ conversations: [conv({ mark: 'a' })] })).newer).toEqual([]);
  expect(ingestInbox(st, inbox({ conversations: [conv({ mark: 'a', unread: 1 })] })).newer).toEqual([]);
  expect(ingestInbox(st, inbox({ conversations: [conv({ mark: 'b' })] })).newer).toEqual(['1001-2002']);
  expect(ingestInbox(st, inbox({ conversations: [conv({ mark: 'b' })] })).newer).toEqual([]);
  // A row with no mark (an older page) neither forgets the last one nor asks for a look.
  expect(ingestInbox(st, inbox({ conversations: [conv()] })).newer).toEqual([]);
  expect(ingestInbox(st, inbox({ conversations: [conv({ mark: 'b' })] })).newer).toEqual([]);
});

test('replies name their target by sequence number once it is known; participants update the conversation', () => {
  const st = new XState();
  st.selfId = SELF;
  ingestInbox(st, inbox({ conversations: [conv({ id: 'g1', group: true, legacy: false, users: [ALICE] })] }));
  const ev = ingestMessages(st, open([msg({ conv: 'g1', id: 'a', seq: '1' }), msg({ conv: 'g1', id: 'b', seq: '2', replyTo: { seq: '1', id: null } })], { conv: 'g1', participants: [SELF, ALICE.id, BOB.id] }));
  expect(ev[0]).toEqual({ t: 'conversation', conversation: expect.objectContaining({ nativeId: 'g1', participants: [SELF, ALICE.id, BOB.id] }) });
  expect(ev.filter((e) => e.t === 'message').map((e: any) => e.message.replyTo)).toEqual([undefined, 'a']);
});

test('notices are system lines told once, their people told first; one gone from inside the range is deleted', () => {
  const st = new XState();
  st.selfId = SELF;
  ingestInbox(st, inbox({ conversations: [conv({ id: 'g1', group: true, legacy: false, users: [ALICE] })] }));
  const page = (notices: RawMessages['notices']) => open([msg({ conv: 'g1', id: 'a', seq: '1' }), msg({ conv: 'g1', id: 'c', seq: '3' })], { conv: 'g1', notices });
  const added = notice({ conv: 'g1', id: 'n2', seq: '2', users: [BOB.id], people: [BOB] });
  const ev = ingestMessages(st, page([added]), { now: T0 });
  expect(ev.slice(0, 2)).toEqual([
    { t: 'identity', identity: expect.objectContaining({ nativeId: BOB.id }) },
    { t: 'message', message: expect.objectContaining({ nativeId: 'n2', kind: 'system', body: '<@2002> added <@3003>.' }), live: false },
  ]);
  expect(ingestMessages(st, page([added]), { now: T0 })).toEqual([]);
  // A page of history sends it again, as it does messages.
  expect(types(ingestMessages(st, page([added]), { backfill: true }))).toEqual(['message', 'message', 'message']);
  expect(ingestMessages(st, page([]))).toEqual([{ t: 'delete', conversation: 'g1', nativeId: 'n2' }]);
});

test('a missed call that just came in is live; other notices never notify', () => {
  const st = new XState({ '1001-2002': '3' });
  st.selfId = SELF;
  const ev = ingestMessages(st, open([], { notices: [notice({ id: 'n4', seq: '4', kind: 'AVCallMissed', audioOnly: true, received: true }), notice({ id: 'n5', seq: '5', kind: 'MessageRequestAccepted' })] }), { now: T0 + 1000 });
  expect(ev.filter((e) => e.t === 'message')).toEqual([
    { t: 'message', message: expect.objectContaining({ kind: 'call', body: '📞 Missed voice call' }), live: true },
    { t: 'message', message: expect.objectContaining({ kind: 'system' }), live: false },
  ]);
  expect(st.seen.get('1001-2002')).toBe('5');
});

test('my messages the other side read: one receipt for them, once, with the time of the newest', () => {
  const st = new XState();
  st.selfId = SELF;
  ingestInbox(st, inbox());
  const mine = (id: string, seq: string, read: string | null, ts = T0) => msg({ id, seq, ts, sender: SELF, senderUser: null, mine: true, read });
  expect(ingestMessages(st, open([mine('m1', '1', 'Sent'), mine('m2', '2', 'Sent', T0 + 5)])).filter((e) => e.t === 'receipt')).toEqual([]);
  const ev = ingestMessages(st, open([mine('m1', '1', 'Read'), mine('m2', '2', 'Read', T0 + 5), msg({ id: 'm3', seq: '3', read: 'Read' })]));
  expect(ev.filter((e) => e.t === 'receipt')).toEqual([{ t: 'receipt', conversation: '1001-2002', messages: ['m1', 'm2'], who: ALICE.id, state: 'read', ts: T0 + 5 }]);
  expect(ingestMessages(st, open([mine('m1', '1', 'Read'), mine('m2', '2', 'Read', T0 + 5)]))).toEqual([]);
});

test('in a group a message is read once X says everyone saw it: a receipt from each of the others', () => {
  const st = new XState();
  st.selfId = SELF;
  ingestInbox(st, inbox({ conversations: [conv({ id: 'g1', group: true, legacy: false, users: [ALICE, BOB] })] }));
  const mine = (seenBy: 'everyone' | number | null) => msg({ conv: 'g1', sender: SELF, senderUser: null, mine: true, read: 'Read', seenBy });
  const o = { conv: 'g1', participants: [SELF, ALICE.id, BOB.id] };
  expect(ingestMessages(st, open([mine(1)], o)).filter((e) => e.t === 'receipt')).toEqual([]);
  expect(ingestMessages(st, open([mine('everyone')], o)).filter((e) => e.t === 'receipt')).toEqual([
    { t: 'receipt', conversation: 'g1', messages: ['m1'], who: ALICE.id, state: 'read', ts: T0 },
    { t: 'receipt', conversation: 'g1', messages: ['m1'], who: BOB.id, state: 'read', ts: T0 },
  ]);
});

test('a shared post: its author is told before the message, and the message is sent again once the client resolved the post', () => {
  const st = new XState();
  st.selfId = SELF;
  const bare = { id: '1800000000000000001', url: null, state: 'NeedsResolution', text: null, ts: null, author: null, media: [] };
  const first = ingestMessages(st, open([msg({ attachments: [file({ what: 'post', post: bare })] })]));
  expect((first.at(-1) as any).message.extra.shared[0]).toMatchObject({ id: bare.id, text: '' });
  const ev = ingestMessages(st, open([msg({ attachments: [file({ what: 'post', post: { ...bare, state: 'ResolvedPost', text: 'Seedlings are up', ts: T0, author: BOB } })] })]), { now: T0 + 50 });
  expect(types(ev)).toEqual(['identity', 'message']);
  expect((ev[1] as any).message.extra.shared[0]).toMatchObject({ text: 'Seedlings are up', author: BOB.id });
  // Resolving it is no edit of the message.
  expect((ev[1] as any).message.editedTs).toBeUndefined();
});

test('why a conversation cannot be written in is kept while it holds, and forgotten when it can be again', () => {
  const st = new XState();
  st.selfId = SELF;
  ingestMessages(st, open([msg()], { readOnly: true, readOnlyReason: 'InboxClosed' }));
  expect(st.readOnly.get('1001-2002')).toBe('InboxClosed');
  ingestMessages(st, open([msg()], { readOnly: true }));
  expect(st.readOnly.get('1001-2002')).toBe('Unknown');
  ingestMessages(st, open([msg()]));
  expect(st.readOnly.has('1001-2002')).toBe(false);
});
