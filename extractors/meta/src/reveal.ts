/**
 * `reveal` (packages/chat-protocol surface.ts, docs/chat.md "Shown in the client, and apps inside it") on Messenger and
 * Instagram: what showing a chat in the site's own client takes, worked out here from the command so it is tested
 * without a page. The hook does the opening (extension/hook.js "shown in the client"): a click on the chat's own link
 * in the page's chat list, and the chat is left open.
 *
 * Opening a chat in either client marks it read, and tells the others you have seen their messages: on Messenger the
 * hook's own way to mark a chat read is to open it, and Instagram's thread view commits its mark-read mutation. Nothing
 * here can hold that back, so the first `reveal` does nothing and answers what the owner is asked; only one sent again
 * with `confirm: true` reaches the page. Neither client is taken to one message: the chat is shown, and the reply's
 * `note` says so.
 */
import type * as P from '@dither-chat/protocol';

export type RevealCommand = Extract<P.AdapterCommand, { t: 'reveal' }>;
export type RevealHookCommand = { kind: 'reveal'; thread: string };
export type RevealPlan =
  /** Nothing is done yet: the owner is asked this, and the command comes again with `confirm: true`. */
  | { ask: string }
  /** What the hook is asked, and what the owner is told after. */
  | { hook: RevealHookCommand; note?: string };

/**
 * What the owner is asked first, with the site's name (Messenger, Instagram). The chat is left open, and an open chat
 * goes on marking what arrives in it read: the question says so, since it is the one time the owner is asked.
 */
export const revealAsk = (site: string) => `${site} marks the chat read, and tells them you have seen their messages, once it is open in its app, and goes on doing so for each new message while it stays open there.`;
export const revealNote = (site: string) => `The chat is shown; ${site} cannot be taken to one message in it.`;
export const revealUnavailable = (site: string) => `${site}: reveal is not available here (the links of its chat list were not found in the page; see the account's layers)`;

/** The hook point `reveal` rests on, for the mailbox the account runs on (hook.js probe). */
export const revealHook = (backend: 'ls' | 'slide') => `${backend}.reveal`;
/** Whether it can be offered: the page has its chat list's links, which is what the hook clicks. */
export const canReveal = (backend: 'ls' | 'slide' | null, hooks: Record<string, { ok: boolean } | undefined>) => !!backend && !!hooks[revealHook(backend)]?.ok;

const bad = (message: string) => Object.assign(new Error(message), { status: 400 });

/** What to do for a `reveal`. Throws what is refused. */
export function revealPlan(site: string, cmd: RevealCommand): RevealPlan {
  // Both sites' chats have numbers for ids (a thread key, a messaging id).
  if (typeof cmd.conversation !== 'string' || !/^\d{1,40}$/.test(cmd.conversation)) throw bad(`reveal: not the id of a chat on ${site}`);
  if (cmd.message !== undefined && (typeof cmd.message !== 'string' || !cmd.message || cmd.message.length > 200)) throw bad('reveal: not a message id');
  if (cmd.confirm !== true) return { ask: revealAsk(site) };
  return { hook: { kind: 'reveal', thread: cmd.conversation }, ...(cmd.message ? { note: revealNote(site) } : {}) };
}

/**
 * The command, start to end. `page.can` is whether the hook found what it needs, and `page.open` sends the hook its
 * command (paced, by the extractor): it is not called until the owner has agreed.
 */
export async function reveal(site: string, cmd: RevealCommand, page: { can: boolean; open: (cmd: RevealHookCommand) => Promise<unknown> }): Promise<P.RevealResult> {
  if (!page.can) throw Object.assign(new Error(revealUnavailable(site)), { status: 501 });
  const plan = revealPlan(site, cmd);
  if ('ask' in plan) return { confirm: plan.ask };
  await page.open(plan.hook);
  return plan.note ? { note: plan.note } : {};
}
