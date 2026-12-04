/**
 * hook.js's part in `reveal` (hook.js "shown in the client"): a conversation opened in the chat and left open with
 * its read marks held (also when the UI draws it anew at the same address), the hook's own later opening and closing
 * going on as before, and a conversation the owner closes or opens by hand being theirs again. Run on hook-harness.ts:
 * the fake server and core, no browser. (What may be shown at all is reveal.test.ts.)
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { ALICE, DIRECT, GROUP, LEGACY } from '../../../test/fake-x.ts';
import { type Harness, harness, KEEP_MS, until } from './hook-harness.ts';

let h: Harness | null = null;
afterEach(() => {
  h?.stop();
  h = null;
});
async function started(): Promise<Harness> {
  h = await harness();
  await h.ready();
  return h;
}
/** Waits until the hook has held back at least `n` of the read marks the page made. */
async function held(x: Harness, n: number) {
  const end = Date.now() + 10_000;
  for (;;) {
    const t = await x.cmd({ kind: 'selftest' });
    if (t.counts.readsHeld >= n) return t.counts.readsHeld as number;
    if (Date.now() > end) throw new Error(`timed out waiting for ${n} held reads (${t.counts.readsHeld})`);
    await Bun.sleep(5);
  }
}
/**
 * Waits until the hook has said at least `n` messages of a conversation. How many a command had read by its reply
 * depends on when the page's own load came in (the hook's waits run faster here than the fake answers under load), so
 * a test waits for the messages themselves and not for a count in a reply.
 */
const said = (x: Harness, conv: string, n: number) => until(() => x.all('messages').some((p) => p.conv === conv && p.messages.length >= n), 10_000, `${n} messages of ${conv}`);
const closed = (x: Harness, conv: string) => until(() => x.all('closed').some((c) => c.conv === conv), 10_000, `${conv} to close`);

describe('hook.js shows a conversation in the client', () => {
  test('it is opened and stays open: no close is pending, and the read marks the page makes are held', async () => {
    const x = await started();
    expect(await x.cmd({ kind: 'reveal', conv: GROUP })).toEqual({ path: '/i/chat/g9001', ours: true, held: true });
    expect(x.open()).toBe(GROUP);
    // No close was set for it, as one is for a conversation opened to read.
    expect(x.asked(KEEP_MS)).toBe(0);
    // The page reported the unread messages on screen as read; the hook kept that from the client's core.
    const before = await held(x, 1);
    expect(x.reads()).toEqual([]);
    // It goes on holding them for as long as it is shown: a message arriving while it is open.
    const m = x.fake.deliver(GROUP, ALICE.id, 'see you there');
    await until(() => x.all('messages').some((p) => p.conv === GROUP && p.messages.some((y: any) => y.id === m.id)), 10_000, 'the new message');
    await held(x, before + 1);
    expect(x.reads()).toEqual([]);
    expect(x.fake.convs.get(GROUP)!.readSeq).toBe(0);
    expect(x.open()).toBe(GROUP);
    expect(x.asked(KEEP_MS)).toBe(0);
    expect(x.all('closed')).toEqual([]);
  });

  test('a command in the shown conversation leaves it shown, and mark read still sends its one read', async () => {
    const x = await started();
    await x.cmd({ kind: 'reveal', conv: GROUP });
    await held(x, 1);
    await x.cmd({ kind: 'history', conv: GROUP, limit: 3 });
    await said(x, GROUP, 3);
    await x.cmd({ kind: 'markRead', conv: GROUP });
    await until(() => x.reads().length, 10_000, 'the read');
    expect(x.reads()).toEqual([{ conv: GROUP, seq: 3 }]);
    // Neither set a close for it.
    expect(x.asked(KEEP_MS)).toBe(0);
    expect(x.open()).toBe(GROUP);
    // Shown again: the same conversation, still ours and held.
    expect(await x.cmd({ kind: 'reveal', conv: GROUP })).toEqual({ path: '/i/chat/g9001', ours: true, held: true });
    expect(x.all('closed')).toEqual([]);
  });

  test("the hook's own opening and closing go on after it: the next conversation replaces it and is closed again", async () => {
    const x = await started();
    await x.cmd({ kind: 'reveal', conv: GROUP });
    // A conversation opened for reading while one is shown: the UI has one, so the shown one is closed for it.
    await x.cmd({ kind: 'history', conv: LEGACY, limit: 5 });
    await said(x, LEGACY, 5);
    expect(x.all('closed')[0]).toEqual({ t: 'closed', conv: GROUP });
    // That one is closed again a little later, as ever: its close was set, and it comes.
    expect(x.asked(KEEP_MS)).toBe(1);
    await closed(x, LEGACY);
    expect(x.all('closed')).toEqual([{ t: 'closed', conv: GROUP }, { t: 'closed', conv: LEGACY }]);
    expect(x.open()).toBeNull();
    expect(x.path()).toBe('/i/chat');
    expect(x.reads()).toEqual([]);
    // And a conversation can be shown again after it.
    expect(await x.cmd({ kind: 'reveal', conv: DIRECT })).toEqual({ path: '/i/chat/3003-1001', ours: true, held: true });
    expect(x.open()).toBe(DIRECT);
    expect(x.asked(KEEP_MS)).toBe(1);
  });

  test('one opened for reading and still open is kept when it is then shown', async () => {
    const x = await started();
    // Sent one after the other, as the extractor's queue would: the second runs as soon as the first is done.
    const read = x.cmd({ kind: 'sync', conv: GROUP });
    const shown = x.cmd({ kind: 'reveal', conv: GROUP });
    await read;
    await said(x, GROUP, 3);
    expect(await shown).toEqual({ path: '/i/chat/g9001', ours: true, held: true });
    // The close the reading set is taken back, and none is set in its place.
    expect(x.asked(KEEP_MS)).toBe(1);
    expect(x.timers()).not.toContain(KEEP_MS);
    expect(x.open()).toBe(GROUP);
    expect(x.all('closed')).toEqual([]);
  });

  test('drawn anew at the same address, it is still the one shown: what the new component marks read is held too', async () => {
    const x = await started();
    await x.cmd({ kind: 'reveal', conv: GROUP });
    const before = await held(x, 1);
    // The UI throws the conversation's component away and the hook sees it gone, with the page still at its address.
    x.redraw.drop();
    await closed(x, GROUP);
    expect(x.path()).toBe('/i/chat/g9001');
    // A new component for the same conversation: it reports what is on screen as read, as the first one did.
    x.redraw.again();
    await held(x, before + 1);
    expect(x.reads()).toEqual([]);
    expect(x.fake.convs.get(GROUP)!.readSeq).toBe(0);
    // Still ours and shown: nothing closes it, and showing it again finds it as it was.
    expect(await x.cmd({ kind: 'reveal', conv: GROUP })).toEqual({ path: '/i/chat/g9001', ours: true, held: true });
    expect(x.asked(KEEP_MS)).toBe(0);
    expect(x.open()).toBe(GROUP);
  });

  test('closed by hand in the live view, it is no longer ours: opened by hand again, its reads are the owner’s', async () => {
    const x = await started();
    await x.cmd({ kind: 'reveal', conv: GROUP });
    await held(x, 1);
    x.back();
    await closed(x, GROUP);
    expect(x.reads()).toEqual([]);
    x.click(GROUP);
    await until(() => x.reads().length, 10_000, 'the read the owner made');
    expect(x.reads()).toEqual([{ conv: GROUP, seq: 3 }]);
  });

  test('one the owner has open by hand is shown as it is: nothing of ours, nothing held, nothing closed', async () => {
    const x = await started();
    x.click(LEGACY);
    await until(() => x.reads().length, 10_000, 'the read the owner made');
    expect(await x.cmd({ kind: 'reveal', conv: LEGACY })).toEqual({ path: '/i/chat/1001-2002', ours: false, held: false });
    expect(x.open()).toBe(LEGACY);
    expect(x.asked(KEEP_MS)).toBe(0);
    expect(x.all('closed')).toEqual([]);
  });

  test('what is not a conversation id is refused, and nothing moves', async () => {
    const x = await started();
    for (const conv of ['../settings', '', 'a b', `${'9'.repeat(81)}`]) await expect(x.cmd({ kind: 'reveal', conv })).rejects.toThrow('what to show?');
    expect(x.path()).toBe('/i/chat');
    expect(x.open()).toBeNull();
  });
});
