/**
 * `reveal` on X as the extractor decides it (src/reveal.ts): what the hook is asked, when the owner is asked first and
 * in which words, what a message id comes to, what is refused, and when the capability is offered.
 */
import { describe, expect, test } from 'bun:test';
import { ASK_READS, canReveal, NOTE_MESSAGE, NOTE_READS, type RevealCommand, revealPlan, revealResult } from '../src/reveal.ts';
import type { SelfTest } from '../src/raw.ts';
import { capabilitiesOf } from '../src/status.ts';
import { selfTest } from './fixtures.ts';

const DM = '1001-2002';
const GROUP = 'g9001';
const REQUEST = '1001:8004';
const POST = '1900000000000000001';
const FEED = 'feed:1001';
const POSTS = 'posts:1001';
const known = (conv: string) => [DM, GROUP, REQUEST].includes(conv);
const cmd = (conversation: string, more: Partial<RevealCommand> = {}): RevealCommand => ({ t: 'reveal', id: 'c1', conversation, ...more });
const plan = (c: RevealCommand, st = selfTest()) => revealPlan(c, { selfTest: st, known });
/** The read marks' hook as it is before any conversation was open: not found yet, not missing. */
const pending = (): SelfTest => ({ ...selfTest(), hooks: { ...selfTest().hooks, quietReads: { ok: false, via: 'pending' } } });

describe('a direct message conversation', () => {
  test('is opened in the chat with no question, since its read marks are held', () => {
    expect(plan(cmd(DM))).toEqual({ hook: { kind: 'reveal', conv: DM } });
    expect(plan(cmd(GROUP))).toEqual({ hook: { kind: 'reveal', conv: GROUP } });
    // A message request's conversation is one too.
    expect(plan(cmd(REQUEST))).toEqual({ hook: { kind: 'reveal', conv: REQUEST } });
  });

  test('a message in it: the conversation is shown, and the reply says X cannot go to one message', () => {
    const p = plan(cmd(DM, { message: 'm28' }));
    expect(p).toEqual({ hook: { kind: 'reveal', conv: DM }, note: NOTE_MESSAGE });
    expect(revealResult(p as never, { path: '/i/chat/1001-2002', ours: true, held: true })).toEqual({ note: 'The conversation is shown; X cannot be taken to one message in it.' });
  });

  test('while the hook that holds read marks is not found, nothing is done and the owner is asked', () => {
    for (const st of [pending(), selfTest(['quietReads']), null]) {
      const first = revealPlan(cmd(DM), { selfTest: st, known });
      expect(first).toEqual({ ask: 'X may mark this chat read, and tell them you have seen their messages, once it is open in its app.' });
      expect(first).toEqual({ ask: ASK_READS });
      expect(revealPlan(cmd(DM, { confirm: true }), { selfTest: st, known })).toEqual({ hook: { kind: 'reveal', conv: DM } });
    }
  });

  test('the reply: nothing to say when the reads were held, a note when they could not be', () => {
    const p = plan(cmd(DM)) as never;
    expect(revealResult(p, { path: '/i/chat/1001-2002', ours: true, held: true })).toEqual({});
    expect(revealResult(p, { path: '/i/chat/1001-2002', ours: true, held: false })).toEqual({ note: NOTE_READS });
    // Open already because someone opened it in the live view: nothing of ours happened to it.
    expect(revealResult(p, { path: '/i/chat/1001-2002', ours: false, held: false })).toEqual({});
    const withMessage = plan(cmd(DM, { message: 'm28' })) as never;
    expect(revealResult(withMessage, { ours: true, held: false })).toEqual({ note: `${NOTE_READS} ${NOTE_MESSAGE}` });
  });

  test('one X has not shown this account, or no id at all, is refused', () => {
    expect(() => plan(cmd('1001-7777'))).toThrow('X has not shown this account that conversation');
    expect(() => plan(cmd('../settings'))).toThrow('not an X conversation');
    expect(() => plan(cmd(''))).toThrow('reveal needs a conversation');
    expect(() => plan(cmd(DM, { message: '' }))).toThrow('not a message id');
    expect(() => plan(cmd(DM, { message: 'x'.repeat(201) }))).toThrow('not a message id');
  });
});

describe('the notifications and the logged posts', () => {
  test('are pages outside the chat: refused, asked or confirmed, with or without a message', () => {
    for (const conv of [FEED, 'feed', POSTS, 'posts']) {
      for (const more of [{}, { confirm: true as const }, { message: `post:${POST}` }, { message: `reply:${POST}`, confirm: true as const }]) {
        expect(() => plan(cmd(conv, more))).toThrow('only a chat is shown in X from here: open a post by its link');
      }
    }
  });
});

describe('the capability', () => {
  test("reveal is offered once the chat page's own objects were found", () => {
    expect(canReveal(selfTest())).toBe(true);
    expect(capabilitiesOf(selfTest())).toContain('reveal');
    // Not finding the hook that holds read marks only makes it ask first.
    expect(capabilitiesOf(selfTest(['quietReads']))).toContain('reveal');
    expect(capabilitiesOf(selfTest(['inbox']))).not.toContain('reveal');
    expect(capabilitiesOf(null)).not.toContain('reveal');
  });
});
