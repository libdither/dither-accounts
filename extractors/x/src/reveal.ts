/**
 * `reveal` (packages/chat-protocol surface.ts, docs/chat.md "Shown in the client, and apps inside it"): what showing a
 * conversation in x.com's own client takes, worked out here from the command and what the extractor knows, so it is
 * tested without a page. The hook does the opening (extension/hook.js "shown in the client").
 *
 * - A DM conversation is opened in the chat as reading opens one, quietly: the read marks the UI makes are held
 *   (hook `quietReads`), so nobody is told anything and no question is asked. Until that hook is found (it is checked
 *   only once a conversation has been open) or when it is missing, the owner is asked first.
 * - Only the chat. The Notifications conversation and the logged posts are pages outside the chat: showing one would
 *   take the client off its Chat page, where nothing is read meanwhile, and would mark the notifications seen or count
 *   a view. They are refused: a post has a link of its own to open.
 * - X's client is never taken to one message of a DM: the conversation is shown and the reply's `note` says so.
 */
import type * as P from '@dither-chat/protocol';
import type { SelfTest } from './raw.ts';

export type RevealCommand = Extract<P.AdapterCommand, { t: 'reveal' }>;
/** What the hook runs: a conversation of the chat by its id. */
export type RevealHookCommand = { kind: 'reveal'; conv: string };
/** What the hook answers: where the client is, and for a conversation whether we opened it and its reads are held. */
export interface RevealReply {
  path?: string;
  ours?: boolean;
  held?: boolean;
}

export type RevealPlan =
  /** Nothing is done yet: the owner is asked this, and the command comes again with `confirm: true`. */
  | { ask: string }
  /** What the hook is asked, and what the owner is told after. */
  | { hook: RevealHookCommand; note?: string };

export const ASK_READS = 'X may mark this chat read, and tell them you have seen their messages, once it is open in its app.';
export const NOTE_MESSAGE = 'The conversation is shown; X cannot be taken to one message in it.';
export const NOTE_READS = 'X may have marked this chat read while it was opened there.';

const isFeed = (conv: string) => /^feed(:\d{1,25})?$/.test(conv);
const isPosts = (conv: string) => /^posts(:\d{1,25})?$/.test(conv);

/** Whether showing things in the client can be offered: the chat page's own objects were found. */
export const canReveal = (st: SelfTest | null) => !!st?.hooks.inbox?.ok;

/**
 * What to do for a `reveal`. `known` says whether the extractor has seen that DM conversation (in the inbox, or as a
 * request). Throws what is refused.
 */
export function revealPlan(cmd: RevealCommand, ctx: { selfTest: SelfTest | null; known: (conv: string) => boolean }): RevealPlan {
  const conv = cmd.conversation;
  const message = cmd.message;
  if (typeof conv !== 'string' || !conv) throw new Error('reveal needs a conversation');
  if (message !== undefined && (typeof message !== 'string' || !message || message.length > 200)) throw new Error('reveal: not a message id');
  const confirmed = cmd.confirm === true;

  if (isFeed(conv) || isPosts(conv)) throw new Error('only a chat is shown in X from here: open a post by its link');
  if (!/^[\w:-]{1,80}$/.test(conv)) throw new Error('reveal: not an X conversation');
  if (!ctx.known(conv)) throw new Error('X has not shown this account that conversation');
  // Held read marks are certain only once the hook has wrapped the conversation's events; otherwise the owner decides.
  if (!ctx.selfTest?.hooks.quietReads?.ok && !confirmed) return { ask: ASK_READS };
  return { hook: { kind: 'reveal', conv }, ...(message ? { note: NOTE_MESSAGE } : {}) };
}

/** The command's reply, from the plan and what the hook said it did. */
export function revealResult(plan: Extract<RevealPlan, { hook: unknown }>, reply: RevealReply | null | undefined): P.RevealResult {
  const notes: string[] = [];
  // A conversation we opened whose read marks could not be held after all.
  if (reply?.ours === true && reply.held !== true) notes.push(NOTE_READS);
  if (plan.note) notes.push(plan.note);
  return notes.length ? { note: notes.join(' ') } : {};
}
