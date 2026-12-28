import { expect, test } from 'bun:test';
import { callWords, conversationFact, expandLinks, identityFact, mediaRef, messageFact, noticeFact, parseMediaRef, peerOf, readOnlyWords, sharedPostFact, spanWords, toPlain } from '../src/map.ts';
import { Drops, notice as validateNotice } from '../src/validate.ts';
import { ALICE, BOB, conv, file, msg, notice, SELF, T0 } from './fixtures.ts';

test('people: handle, name, picture; the account itself marked', () => {
  expect(identityFact(ALICE, SELF)).toEqual({ nativeId: ALICE.id, handle: 'alice_a', displayName: 'Alice A', avatarUrl: ALICE.avatarUrl! });
  expect(identityFact({ id: SELF, screenName: 'pat_x', displayName: null, avatarUrl: 'blob:x' }, SELF)).toEqual({ nativeId: SELF, handle: 'pat_x', isSelf: true });
});

test('a legacy DM: direct, not encrypted, the peer from its users or from its id', () => {
  expect(conversationFact(conv(), SELF)).toEqual({ nativeId: '1001-2002', shape: 'direct', encrypted: false, participants: [SELF, ALICE.id], lastMessageAt: T0 });
  expect(peerOf(conv({ users: [] }), SELF)).toBe(ALICE.id);
  expect(conversationFact(conv({ id: '1001-1001', users: [] }), SELF).shape).toBe('self');
});

test('an XChat group: named, with its picture, encrypted, everyone in it', () => {
  const f = conversationFact(conv({ id: 'g9001', legacy: false, group: true, title: 'Weekend plans', avatarUrl: 'https://pbs.twimg.com/dm_group_img/1/x.jpg', users: [ALICE, BOB] }), SELF);
  expect(f).toEqual({ nativeId: 'g9001', shape: 'group', name: 'Weekend plans', avatarUrl: 'https://pbs.twimg.com/dm_group_img/1/x.jpg', encrypted: true, participants: [SELF, ALICE.id, BOB.id], lastMessageAt: T0 });
  // Not said whether it is a group: more than one other person makes it one.
  expect(conversationFact(conv({ id: 'c1', group: null, legacy: null, users: [ALICE, BOB] }), SELF).shape).toBe('group');
  expect(conversationFact(conv({ id: 'c1', group: null, legacy: null }), SELF)).not.toHaveProperty('encrypted');
});

test('a message: body as it is, the sender, replies by id or sequence number, reactions per key', () => {
  const f = messageFact(msg({ text: 'see *this* @pat_x', replyTo: { seq: '7', id: null }, reactions: [{ emoji: '❤', users: [ALICE.id], mine: true, attachmentId: null }, { emoji: '❤️', users: [BOB.id], mine: false, attachmentId: null }, { emoji: '😂', users: [BOB.id], mine: false, attachmentId: 'a1' }] }), { selfId: SELF, selfHandle: 'pat_x', idForSeq: (s) => (s === '7' ? 'm7' : undefined) });
  expect(f).toEqual({
    nativeId: 'm1',
    conversation: '1001-2002',
    author: ALICE.id,
    ts: T0,
    body: 'see *this* @pat_x',
    replyTo: 'm7',
    mentionsSelf: true,
    reactions: [{ key: '❤️', authors: [ALICE.id, SELF, BOB.id] }],
    extra: { seq: '1', encrypted: false, attachmentReactions: 1 },
  });
});

test('your own message without a sender id is yours; one XChat cannot decrypt is an encrypted placeholder', () => {
  expect(messageFact(msg({ sender: null, mine: true }), { selfId: SELF }).author).toBe(SELF);
  expect(messageFact(msg({ text: 'secret', undecryptable: true, encrypted: true, attachments: [file({ index: 0, id: 'a', kind: null, type: 'Image', mime: null, name: null, size: null, width: null, height: null, url: null })] }), { selfId: SELF })).toMatchObject({ kind: 'encrypted', body: '' });
});

test('attachments are fetched through the page: x-media references, the kind from the type or the mime', () => {
  const f = messageFact(msg({ text: '', attachments: [file({ index: 0, id: 'att1', kind: 'MediaAttachment', type: 'Image', mime: null, name: 'p.png', size: 10, width: 2, height: 3, url: 'blob:x' }), file({ index: 1, id: null, kind: null, type: null, mime: 'video/mp4', name: null, size: null, width: null, height: null, url: null })] }), { selfId: SELF });
  expect(f.kind).toBe('media');
  expect(f.attachments).toEqual([
    { nativeId: 'att1', kind: 'image', name: 'p.png', size: 10, width: 2, height: 3, url: 'x-media://1001-2002/m1/0' },
    { kind: 'video', mime: 'video/mp4', url: 'x-media://1001-2002/m1/1' },
  ]);
  expect(parseMediaRef(mediaRef('3003:1001', 'id/with/slash', 2))).toEqual({ conv: '3003:1001', message: 'id/with/slash', index: 2 });
  expect(parseMediaRef('https://x.com/a')).toBeNull();
  expect(parseMediaRef('x-media://a/b/c')).toBeNull();
});

test("outgoing: dither-chat's Markdown flattened to what an X message says", () => {
  const handle = (id: string) => (id === ALICE.id ? 'alice_a' : undefined);
  expect(toPlain('**bold** and *it* and ~~gone~~ ||spoiler|| <@2002> <@9>', handle)).toBe('bold and it and gone spoiler @alice_a @9');
  expect(toPlain('[site](https://e.example) https://x.com `**code**`', handle)).toBe('site (https://e.example) https://x.com **code**');
  expect(toPlain('2*3*4 stays', handle)).toBe('2*3*4 stays');
});

// ---------------------------------------------------------------- what a message holds beyond words and files

const POST = { id: '1800000000000000001', url: 'https://x.com/bob_b/status/1800000000000000001', state: 'ResolvedPost', text: 'Seedlings are up', ts: T0 - 5000, author: BOB, media: [{ url: 'https://pbs.twimg.com/media/abc.jpg', type: 'Photo' }] };

test("X's short links in the text are put back to where they go", () => {
  expect(expandLinks('see https://t.co/abc and https://t.co/abc', [{ url: 'https://t.co/abc', expanded: 'https://example.org/a' }])).toBe('see https://example.org/a and https://example.org/a');
  const f = messageFact(msg({ text: 'read https://t.co/q1', links: [{ url: 'https://t.co/q1', expanded: 'https://example.org/long/page' }] }), { selfId: SELF });
  expect(f.body).toBe('read https://example.org/long/page');
});

test('a post sent in a message is a post under its words, never a file, and its own link leaves the text', () => {
  const f = messageFact(msg({ text: 'look https://t.co/p1', links: [{ url: 'https://t.co/p1', expanded: POST.url }], attachments: [file({ what: 'post', post: POST })] }), { selfId: SELF });
  expect(f.body).toBe('look');
  expect(f.attachments).toBeUndefined();
  expect(f.kind).toBeUndefined();
  expect(f.extra!.shared).toEqual([{ id: POST.id, url: POST.url, ts: T0 - 5000, author: BOB.id, text: 'Seedlings are up', media: [{ kind: 'image', url: 'https://pbs.twimg.com/media/abc.jpg' }] }]);
});

test('a shared post the client has not resolved is its id and address; one that is gone says so', () => {
  const bare = sharedPostFact({ id: '1800000000000000001', url: null, state: 'NeedsResolution', text: null, ts: null, author: null, media: [] });
  expect(bare).toEqual({ id: '1800000000000000001', url: 'https://x.com/i/web/status/1800000000000000001', ts: 1717988417039, text: '' });
  const gone = sharedPostFact({ ...POST, state: 'PostNotVisibleOrDeleted' });
  expect(gone.unavailable).toBe('This post is not visible to you, or was deleted.');
  expect(gone.text).toBe('');
  expect(gone.media).toBeUndefined();
  // An address that names another post is not believed.
  expect(sharedPostFact({ ...POST, url: 'https://x.com/bob_b/status/42' }).url).toBe('https://x.com/bob_b/status/1800000000000000001');
});

test("a link's card is an embed the hub draws; a card X draws itself with no address is said in a line", () => {
  const f = messageFact(msg({ text: 'https://example.org/a', attachments: [file({ what: 'card', card: { url: 'https://example.org/a', title: 'A page', site: 'example.org', image: 'https://pbs.twimg.com/card_img/1/a.jpg', state: 'Resolved' } })] }), { selfId: SELF });
  expect(f.extra!.embeds).toEqual([{ url: 'https://example.org/a', title: 'A page', provider: 'example.org', image: 'https://pbs.twimg.com/card_img/1/a.jpg' }]);
  expect(f.attachments).toBeUndefined();
  const g = messageFact(msg({ text: '', attachments: [file({ what: 'embed', card: { url: null, title: null, site: null, image: null, state: null } }), file({ index: 1, what: 'unknown' })] }), { selfId: SELF });
  expect(g.body).toBe('Something X shows here cannot be shown yet. Open it on X.');
  expect(g.extra!.embeds).toBeUndefined();
});

test('a payment and media held until a request is accepted are lines of words', () => {
  const f = messageFact(msg({ text: 'thanks', attachments: [file({ what: 'payment', payment: { amountMicro: 12_500_000, currency: 'USD', memo: 'lunch', pending: true } })] }), { selfId: SELF });
  expect(f.body).toBe('thanks\n💸 Payment of 12.50 USD (pending): lunch');
  expect(messageFact(msg({ text: '', attachments: [file({ what: 'blocked' })] }), { selfId: SELF }).body).toBe('A picture or file X holds back until the message request is accepted.');
});

test("a call's card is a call line: what kind, how it went, how long", () => {
  expect(callWords({ state: 'missed', audioOnly: true, group: false, received: true, durationMs: null })).toBe('📞 Missed voice call');
  expect(callWords({ state: 'missed', audioOnly: false, group: false, received: false, durationMs: null })).toBe('📹 Video call, no answer');
  expect(callWords({ state: 'ended', audioOnly: true, group: true, received: true, durationMs: 3_725_000 })).toBe('📞 Group voice call, 1:02:05');
  expect(callWords({ state: 'ended', audioOnly: null, group: null, received: null, durationMs: 65_000 })).toBe('📞 Voice call, 1:05');
  expect(callWords({ state: 'started', audioOnly: false, group: false, received: true, durationMs: null })).toBe('📹 Video call started');
  const f = messageFact(msg({ text: '', call: { state: 'ended', audioOnly: true, group: false, received: true, durationMs: 9000 } }), { selfId: SELF });
  expect(f).toMatchObject({ kind: 'call', body: '📞 Voice call, 0:09' });
});

test('a forwarded message keeps its own words; a disappearing one says its timer', () => {
  const f = messageFact(msg({ text: null, forwarded: true, forwardText: 'passed along' }), { selfId: SELF });
  expect(f).toMatchObject({ body: 'passed along', forward: {} });
  expect(messageFact(msg({ ttlMs: 3_600_000, ttlFrom: T0 }), { selfId: SELF }).extra!.expiresInSeconds).toBe(3600);
  expect(messageFact(msg(), { selfId: SELF }).extra!.expiresInSeconds).toBeUndefined();
});

test('people named in the text are mentions where the hub knows them, and a mention of you is one whatever the handle', () => {
  const m = msg({ text: 'ask @Bob_B or @stranger, mail bob@bob_b.example', mentions: [{ id: BOB.id, handle: 'bob_b' }, { id: '9009', handle: 'stranger' }] });
  expect(messageFact(m, { selfId: SELF, knows: (id) => id === BOB.id }).body).toBe('ask <@3003> or @stranger, mail bob@bob_b.example');
  expect(messageFact(m, { selfId: SELF }).body).toBe('ask @Bob_B or @stranger, mail bob@bob_b.example');
  const me = messageFact(msg({ text: 'hey @me_now', mentions: [{ id: SELF, handle: 'me_now' }] }), { selfId: SELF, selfHandle: 'an_old_handle' });
  expect(me).toMatchObject({ mentionsSelf: true, body: 'hey <@1001>' });
});

test('a GIF is a looping video and a voice message a voice note with its length', () => {
  const f = messageFact(msg({ text: '', attachments: [file({ type: 'Gif', mime: 'video/mp4' }), file({ index: 1, type: 'VoiceMessage', durationMs: 4400 }), file({ index: 2, type: 'Video', mime: 'video/mp4', durationMs: 9000 })] }), { selfId: SELF });
  expect(f.attachments).toEqual([
    { gif: true, kind: 'video', mime: 'video/mp4', url: 'x-media://1001-2002/m1/0' },
    { voice: { seconds: 4 }, kind: 'audio', url: 'x-media://1001-2002/m1/1' },
    { kind: 'video', mime: 'video/mp4', url: 'x-media://1001-2002/m1/2' },
  ]);
});

test('what a conversation says between messages is a system line with its people as mentions', () => {
  const body = (over: Parameters<typeof notice>[0]) => noticeFact(notice(over), SELF)?.body;
  expect(noticeFact(notice({ users: [BOB.id] }), SELF)).toEqual({ nativeId: 'n1', conversation: '1001-2002', author: ALICE.id, ts: T0, kind: 'system', body: '<@2002> added <@3003>.', system: { v: 1, items: [{ kind: 'membership', event: 'added', subjects: [BOB.id] }] }, extra: { seq: '5', notice: 'AddedGroupMembers' } });
  expect(body({ users: [SELF, BOB.id], mine: false })).toBe('<@2002> added you, <@3003>.');
  expect(body({ sender: SELF, mine: true, users: [BOB.id] })).toBe('You added <@3003>.');
  expect(body({ kind: 'RemovedGroupMembers', users: [ALICE.id] })).toBe('<@2002> left.');
  expect(body({ kind: 'RemovedGroupMembers', users: [BOB.id] })).toBe('<@2002> removed <@3003>.');
  expect(body({ kind: 'RemovedGroupMembers', sender: null, users: [BOB.id], accountDeleted: true })).toBe('<@3003> is no longer here: the account was deleted.');
  expect(body({ kind: 'AddedGroupAdmins', users: [BOB.id] })).toBe('<@2002> made <@3003> an admin.');
  expect(body({ kind: 'RemovedGroupAdmins', users: [BOB.id, '4004'] })).toBe('<@2002> removed <@3003>, <@4004> as admins.');
  expect(body({ kind: 'ChangedGroupTitle', text: 'Allotment' })).toBe('<@2002> named the group “Allotment”.');
  expect(body({ kind: 'ChangedGroupDescription', text: 'Plots and plans' })).toBe("<@2002> changed the group's description: Plots and plans");
  expect(body({ kind: 'ChangedGroupDescription', removed: true })).toBe("<@2002> removed the group's description.");
  expect(body({ kind: 'ChangedGroupAvatar' })).toBe("<@2002> changed the group's picture.");
  expect(body({ kind: 'GroupInviteEnabled' })).toBe("<@2002> turned the group's invite link on.");
  expect(body({ kind: 'GroupInviteDisabled', sender: null })).toBe("Someone turned the group's invite link off.");
  expect(body({ kind: 'DefaultTtlChanged', ttlMs: 86_400_000 })).toBe('<@2002> set messages to disappear after 1 day.');
  expect(noticeFact(notice({ users: [] }), SELF)?.system?.items).toEqual([{ kind: 'group', section: 'members' }]);
  expect(noticeFact(notice({ kind: 'DefaultTtlChanged', ttlMs: 1750 }), SELF)?.system?.items).toEqual([{ kind: 'setting', field: 'disappearing', seconds: 2 }]);
  expect(noticeFact(notice({ kind: 'DefaultTtlChanged', ttlMs: null }), SELF)?.system?.items).toEqual([{ kind: 'setting', field: 'disappearing', seconds: 0 }]);
  expect(body({ kind: 'DefaultTtlChanged', ttlMs: null })).toBe('<@2002> turned disappearing messages off.');
  expect(body({ kind: 'MessagePinned', text: 'Water on Tuesday' })).toBe('<@2002> pinned a message: Water on Tuesday');
  expect(body({ kind: 'MessagePinned', pinned: 'Photo' })).toBe('<@2002> pinned a photo.');
  expect(body({ kind: 'MessagePinned' })).toBe('<@2002> pinned a message.');
  expect(body({ kind: 'MessageRequestAccepted', sender: SELF, mine: true })).toBe('You accepted the message request.');
  // X also writes it with nobody on it, into a conversation the account started: no line.
  expect(noticeFact(notice({ kind: 'MessageRequestAccepted', sender: null, mine: null }), SELF)).toBeNull();
  expect(body({ kind: 'ConversationUpgraded' })).toBe('This conversation is now encrypted.');
  expect(noticeFact(notice({ kind: 'AVCallMissed', audioOnly: true, received: true }), SELF)).toMatchObject({ kind: 'call', body: '📞 Missed voice call' });
  expect(noticeFact(notice({ kind: 'AVCallEnded', audioOnly: false, durationMs: 61_000 }), SELF)).toMatchObject({ kind: 'call', body: '📹 Video call, 1:01' });
  // A call names nobody: in a one-to-one, the other side's when it came in and yours when you placed it.
  expect(noticeFact(notice({ kind: 'AVCallMissed', sender: null, senderUser: null, received: true }), SELF, BOB.id)!.author).toBe(BOB.id);
  expect(noticeFact(notice({ kind: 'AVCallEnded', sender: null, senderUser: null, received: false }), SELF, BOB.id)!.author).toBe(SELF);
  expect(noticeFact(notice({ kind: 'AVCallMissed', sender: null, senderUser: null, received: true }), SELF)!.author).toBe('unknown');
  // A kind this does not know says nothing rather than something wrong.
  expect(noticeFact(notice({ kind: 'SomethingNew' }), SELF)).toBeNull();
});

test('a timer in words, and why a conversation cannot be written in', () => {
  expect([spanWords(30_000), spanWords(3_600_000), spanWords(7 * 86_400_000), spanWords(90 * 60_000), spanWords(5_400_500)]).toEqual(['30 seconds', '1 hour', '1 week', '90 minutes', '2 hours']);
  expect(readOnlyWords('InboxClosed')).toBe('They do not take messages from this account: their inbox is closed to it.');
  expect(readOnlyWords('SomethingNew')).toBe('X does not let this account write here.');
  expect(readOnlyWords(null)).toBe('X does not let this account write here.');
});

test('a capped membership notice never presents the limit as an exact count', () => {
  for (const size of [49, 50, 51]) {
    const users = Array.from({ length: size }, (_, i) => String(4000 + i));
    const raw = notice({ users });
    const checked = validateNotice(raw, raw.conv, new Drops())!;
    const fact = noticeFact(checked, SELF)!;
    expect(fact.body).toContain('<@4000>');
    expect(fact.system?.items).toEqual(size < 50
      ? [{ kind: 'membership', event: 'added', subjects: users }]
      : [{ kind: 'group', section: 'members' }]);
  }
});
