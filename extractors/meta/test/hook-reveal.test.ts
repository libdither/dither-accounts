/**
 * hook.js's part in `reveal` (hook.js "shown in the client") on the fake Messenger and the fake Instagram, with a
 * chat list standing in for the page's own (harness.ts `links`): the chat's link is clicked and the chat stays open,
 * the hook's own later opening of chats goes on as before, what cannot be shown is refused, and the hook point is
 * found only where the page has such links.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { IG, MS } from '../../../test/fake-messenger.ts';
import { harness, until } from './harness.ts';

let h: ReturnType<typeof harness> | null = null;
afterEach(() => {
  h?.stop();
  h = null;
});
const ready = (x: ReturnType<typeof harness>) => until(() => x.last('snapshot'), 8000, 'the snapshot');

const DIRECT = `/t/${MS.direct}/`;
const ENCRYPTED = `/e2ee/t/${MS.e2ee}/`;
const GROUP = `/t/${MS.group}/`;
const NOT_LISTED = 'that chat is not in the page’s chat list; open it once in the live view';

describe('the hook shows a chat on Messenger', () => {
  test('its link in the chat list is clicked once, and the chat stays open', async () => {
    h = harness({ site: 'messenger', links: [DIRECT, ENCRYPTED, GROUP] });
    await ready(h);
    expect(h.last('hooks').results['ls.reveal']).toEqual({ ok: true, via: 'the chat list’s links', need: 'optional' });
    const tasks = h.server.tasks.length;
    expect(await h.cmd({ kind: 'reveal', thread: MS.direct })).toEqual({ ok: true, path: DIRECT, was: 'opened' });
    expect(h.path()).toBe(DIRECT);
    expect(h.clicks).toEqual([DIRECT]);
    // Shown again: it is open already, and nothing is clicked.
    expect(await h.cmd({ kind: 'reveal', thread: MS.direct })).toEqual({ ok: true, path: DIRECT, was: 'open' });
    expect(h.clicks).toEqual([DIRECT]);
    expect(h.path()).toBe(DIRECT);
    // The hook sent nothing of its own for it: whatever is told to the others is the client's doing.
    expect(h.server.tasks.length).toBe(tasks);
  });

  test('an end-to-end encrypted chat and a group are opened the same way', async () => {
    h = harness({ site: 'messenger', links: [DIRECT, ENCRYPTED, GROUP] });
    await ready(h);
    expect(await h.cmd({ kind: 'reveal', thread: MS.e2ee })).toEqual({ ok: true, path: ENCRYPTED, was: 'opened' });
    expect(await h.cmd({ kind: 'reveal', thread: MS.group })).toEqual({ ok: true, path: GROUP, was: 'opened' });
    expect(h.clicks).toEqual([ENCRYPTED, GROUP]);
    expect(h.path()).toBe(GROUP);
  });

  test('the hook’s own opening of a chat goes on after it: the next one replaces the shown chat, and it can be shown again', async () => {
    h = harness({ site: 'messenger', links: [DIRECT, ENCRYPTED, GROUP] });
    await ready(h);
    await h.cmd({ kind: 'reveal', thread: MS.direct });
    // Marking a chat read, where the client's own task for it was not learned, is opening it.
    expect(await h.cmd({ kind: 'markRead', thread: MS.e2ee })).toEqual({ ok: true, via: 'opened' });
    expect(h.path()).toBe(ENCRYPTED);
    // The chat that opened is the shown one now: marking it read again clicks nothing.
    expect(await h.cmd({ kind: 'markRead', thread: MS.e2ee })).toEqual({ ok: true, via: 'opened' });
    expect(await h.cmd({ kind: 'reveal', thread: MS.e2ee })).toEqual({ ok: true, path: ENCRYPTED, was: 'open' });
    expect(await h.cmd({ kind: 'reveal', thread: MS.direct })).toEqual({ ok: true, path: DIRECT, was: 'opened' });
    expect(h.clicks).toEqual([DIRECT, ENCRYPTED, DIRECT]);
  });

  test('a chat the page does not hold, one that is not in its list, and what is no id are refused, and nothing moves', async () => {
    h = harness({ site: 'messenger', links: [DIRECT] });
    await ready(h);
    await expect(h.cmd({ kind: 'reveal', thread: '100000000000099' })).rejects.toThrow('unknown chat');
    await expect(h.cmd({ kind: 'reveal', thread: MS.group })).rejects.toThrow(NOT_LISTED);
    for (const thread of ['', '../settings', `${MS.direct}/x`, '1'.repeat(41)]) await expect(h.cmd({ kind: 'reveal', thread })).rejects.toThrow('what to show?');
    expect(h.clicks).toEqual([]);
    expect(h.path()).toBe('/');
  });

  test('a page with no chat links: the hook point is missing, and a chat cannot be shown', async () => {
    h = harness({ site: 'messenger', links: [] });
    await ready(h);
    expect(h.last('hooks').results['ls.reveal']).toEqual({ ok: false, via: null, need: 'optional' });
    await expect(h.cmd({ kind: 'reveal', thread: MS.direct })).rejects.toThrow(NOT_LISTED);
    expect(h.path()).toBe('/');
  });

  test('a page with no document at all: missing too, and said plainly', async () => {
    h = harness({ site: 'messenger' });
    await ready(h);
    expect(h.last('hooks').results['ls.reveal']).toEqual({ ok: false, via: null, need: 'optional' });
    await expect(h.cmd({ kind: 'reveal', thread: MS.direct })).rejects.toThrow('the page has no chat list to open a chat from');
  });
});

describe('the hook shows a chat on Instagram', () => {
  // The list's links as either id a chat has: its Instagram id, or its messaging id.
  const BY_IG = `/direct/t/${IG.directIg}/`;
  const BY_FBID = `/direct/t/${IG.group}/`;

  test('its link is found by either of its ids, clicked once, and the chat stays open', async () => {
    h = harness({ site: 'instagram', links: [BY_IG, BY_FBID] });
    await ready(h);
    expect(h.last('hooks').results['slide.reveal']).toEqual({ ok: true, via: 'the chat list’s links', need: 'optional' });
    const calls = h.server.calls.length;
    expect(await h.cmd({ kind: 'reveal', thread: IG.direct })).toEqual({ ok: true, path: BY_IG, was: 'opened' });
    expect(h.path()).toBe(BY_IG);
    expect(await h.cmd({ kind: 'reveal', thread: IG.direct })).toEqual({ ok: true, path: BY_IG, was: 'open' });
    expect(h.clicks).toEqual([BY_IG]);
    expect(await h.cmd({ kind: 'reveal', thread: IG.group })).toEqual({ ok: true, path: BY_FBID, was: 'opened' });
    expect(h.clicks).toEqual([BY_IG, BY_FBID]);
    expect(h.path()).toBe(BY_FBID);
    // The hook made no request of its own for any of it.
    expect(h.server.calls.length).toBe(calls);
  });

  test('the hook’s other commands go on after it, and leave the shown chat where it is', async () => {
    h = harness({ site: 'instagram', links: [BY_IG, BY_FBID] });
    await ready(h);
    await h.cmd({ kind: 'reveal', thread: IG.group });
    await h.cmd({ kind: 'markRead', thread: IG.direct, upTo: 'mid.$ig3' });
    expect(h.server.reads.at(-1)).toEqual({ thread: IG.direct, message: 'mid.$ig3' });
    const sent = await h.cmd({ kind: 'send', thread: IG.direct, text: 'hello after a chat was shown' });
    expect(sent.nativeId).toMatch(/^mid\.\$igsrv/);
    expect(h.path()).toBe(BY_FBID);
    expect(h.clicks).toEqual([BY_FBID]);
  });

  test('a chat the page does not hold, one that is not in its list, and what is no id are refused, and nothing moves', async () => {
    h = harness({ site: 'instagram', links: [BY_FBID] });
    await ready(h);
    await expect(h.cmd({ kind: 'reveal', thread: '340282366841710399' })).rejects.toThrow('unknown chat');
    await expect(h.cmd({ kind: 'reveal', thread: IG.direct })).rejects.toThrow(NOT_LISTED);
    for (const thread of ['', '../inbox', 'abc']) await expect(h.cmd({ kind: 'reveal', thread })).rejects.toThrow('what to show?');
    expect(h.clicks).toEqual([]);
    expect(h.path()).toBe('/direct/inbox/');
  });

  test('a page with no chat links: the hook point is missing', async () => {
    h = harness({ site: 'instagram', links: [] });
    await ready(h);
    expect(h.last('hooks').results['slide.reveal']).toEqual({ ok: false, via: null, need: 'optional' });
    h.stop();
    h = harness({ site: 'instagram' });
    await ready(h);
    expect(h.last('hooks').results['slide.reveal']).toEqual({ ok: false, via: null, need: 'optional' });
  });
});
