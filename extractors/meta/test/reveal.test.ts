/**
 * `reveal` on Messenger and Instagram as the extractor decides it (src/reveal.ts): the owner is asked first, in which
 * words, and the page is asked nothing until they agree; what a message id comes to; what is refused; and when the
 * capability is offered.
 */
import { describe, expect, test } from 'bun:test';
import { canReveal, type RevealCommand, type RevealHookCommand, reveal, revealAsk, revealNote, revealPlan } from '../src/reveal.ts';

const CHAT = '100000000000002';
const cmd = (conversation: string, more: Partial<RevealCommand> = {}): RevealCommand => ({ t: 'reveal', id: 'c1', conversation, ...more });
/** The page as the extractor reaches it: what it was asked to open, in order. */
function page(can = true) {
  const opened: RevealHookCommand[] = [];
  return { opened, can, open: async (c: RevealHookCommand) => void opened.push(c) };
}

describe('showing a chat in the client', () => {
  test('the first time nothing is done: the owner is asked, in a sentence that names the site', async () => {
    const p = page();
    expect(await reveal('Messenger', cmd(CHAT), p)).toEqual({ confirm: 'Messenger marks the chat read, and tells them you have seen their messages, once it is open in its app, and goes on doing so for each new message while it stays open there.' });
    expect(await reveal('Instagram', cmd(CHAT), p)).toEqual({ confirm: 'Instagram marks the chat read, and tells them you have seen their messages, once it is open in its app, and goes on doing so for each new message while it stays open there.' });
    // Anything but a plain yes is still the question.
    expect(await reveal('Messenger', cmd(CHAT, { confirm: false as never }), p)).toEqual({ confirm: revealAsk('Messenger') });
    expect(await reveal('Messenger', cmd(CHAT, { confirm: 'yes' as never }), p)).toEqual({ confirm: revealAsk('Messenger') });
    expect(await reveal('Messenger', cmd(CHAT, { message: 'mid.$a2' }), p)).toEqual({ confirm: revealAsk('Messenger') });
    expect(p.opened).toEqual([]);
  });

  test('sent again with the owner’s yes, the chat is opened once and there is nothing more to say', async () => {
    const p = page();
    expect(await reveal('Messenger', cmd(CHAT, { confirm: true }), p)).toEqual({});
    expect(p.opened).toEqual([{ kind: 'reveal', thread: CHAT }]);
  });

  test('a message in it: the chat is shown, and the reply says the client cannot go to one message', async () => {
    const p = page();
    expect(await reveal('Messenger', cmd(CHAT, { message: 'mid.$a2', confirm: true }), p)).toEqual({ note: 'The chat is shown; Messenger cannot be taken to one message in it.' });
    expect(await reveal('Instagram', cmd(CHAT, { message: 'mid.$ig3', confirm: true }), p)).toEqual({ note: revealNote('Instagram') });
    expect(p.opened).toEqual([
      { kind: 'reveal', thread: CHAT },
      { kind: 'reveal', thread: CHAT },
    ]);
  });

  test('what is not a chat or a message id is refused, with or without a yes, and the page is asked nothing', async () => {
    const p = page();
    for (const confirm of [undefined, true] as const) {
      await expect(reveal('Messenger', cmd('../settings', { confirm }), p)).rejects.toThrow('reveal: not the id of a chat on Messenger');
      await expect(reveal('Instagram', cmd('', { confirm }), p)).rejects.toThrow('reveal: not the id of a chat on Instagram');
      await expect(reveal('Messenger', cmd('1'.repeat(41), { confirm }), p)).rejects.toThrow('not the id of a chat on Messenger');
      await expect(reveal('Messenger', cmd(CHAT, { message: '', confirm }), p)).rejects.toThrow('reveal: not a message id');
      await expect(reveal('Messenger', cmd(CHAT, { message: 'x'.repeat(201), confirm }), p)).rejects.toThrow('reveal: not a message id');
    }
    expect(p.opened).toEqual([]);
    expect(() => revealPlan('Messenger', cmd('abc'))).toThrow('not the id of a chat on Messenger');
  });

  test('where the page has no chat list to click, it is refused plainly and nobody is asked', async () => {
    const p = page(false);
    for (const confirm of [undefined, true] as const) {
      await expect(reveal('Messenger', cmd(CHAT, { confirm }), p)).rejects.toThrow("Messenger: reveal is not available here (the links of its chat list were not found in the page; see the account's layers)");
    }
    expect(p.opened).toEqual([]);
  });

  test('what the page could not do comes back as it said it', async () => {
    const refuses = { can: true, open: async () => Promise.reject(new Error('that chat is not in the page’s chat list; open it once in the live view')) };
    await expect(reveal('Messenger', cmd(CHAT, { confirm: true }), refuses)).rejects.toThrow('that chat is not in the page’s chat list');
  });

  test('the capability rests on the chat list’s links being found, for the mailbox the account runs on', () => {
    const ok = { ok: true };
    expect(canReveal('ls', { 'ls.reveal': ok })).toBe(true);
    expect(canReveal('slide', { 'slide.reveal': ok })).toBe(true);
    expect(canReveal('ls', { 'ls.reveal': { ok: false } })).toBe(false);
    expect(canReveal('ls', { 'slide.reveal': ok })).toBe(false);
    expect(canReveal('slide', { 'ls.reveal': ok })).toBe(false);
    expect(canReveal('slide', {})).toBe(false);
    expect(canReveal(null, { 'ls.reveal': ok, 'slide.reveal': ok })).toBe(false);
  });
});
