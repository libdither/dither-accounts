/**
 * Validated hook objects (raw.ts, validate.ts) → chat protocol facts. Native ids are X's own: user ids (digits),
 * conversation ids as the client names them (legacy one-to-one DMs are "<user>-<user>"), message ids as the client's
 * items carry them. Media is fetched through the page, so attachment URLs are `x-media://<conversation>/<message>/<n>`
 * and the hub asks for them with fetchMedia.
 */
import { systemFact } from '@dither-chat/protocol';
import type * as P from '@dither-chat/protocol';
import { attachmentKind, canonicalReactionKey } from '@dither-chat/protocol';
import type { RawAttachment, RawCall, RawConversation, RawMessage, RawNotice, RawReaction, RawSharedPost, RawUser } from './raw.ts';

export function identityFact(u: RawUser, selfId: string | null): P.IdentityFact {
  return {
    nativeId: u.id,
    ...(u.screenName ? { handle: u.screenName } : {}),
    ...(u.displayName ? { displayName: u.displayName } : {}),
    ...(u.avatarUrl && /^https:/.test(u.avatarUrl) ? { avatarUrl: u.avatarUrl } : {}),
    ...(selfId && u.id === selfId ? { isSelf: true } : {}),
  };
}

/** The other person in a one-to-one conversation: from the users the row names, else from a legacy id "<a>-<b>". */
export function peerOf(c: RawConversation, selfId: string | null): string | null {
  const others = c.users.map((u) => u.id).filter((id) => id !== selfId);
  if (others.length === 1) return others[0]!;
  const m = /^(\d+)-(\d+)$/.exec(c.id);
  if (m && selfId) return m[1] === selfId ? m[2]! : m[2] === selfId ? m[1]! : null;
  return others[0] ?? null;
}

export function shapeOf(c: RawConversation, selfId: string | null): P.Shape {
  if (c.group === true) return 'group';
  const others = c.users.filter((u) => u.id !== selfId);
  if (c.group === null && others.length > 1) return 'group';
  const peer = peerOf(c, selfId);
  if (selfId && peer === selfId) return 'self';
  const m = /^(\d+)-(\d+)$/.exec(c.id);
  if (m && m[1] === m[2]) return 'self';
  return 'direct';
}

export function conversationFact(c: RawConversation, selfId: string | null, participants?: string[]): P.ConversationFact {
  const shape = shapeOf(c, selfId);
  const people = new Set<string>();
  if (selfId) people.add(selfId);
  if (shape === 'direct') {
    const peer = peerOf(c, selfId);
    if (peer) people.add(peer);
  } else for (const u of c.users) people.add(u.id);
  for (const p of participants ?? []) people.add(p);
  return {
    nativeId: c.id,
    shape,
    ...(shape === 'group' && c.title ? { name: c.title } : {}),
    ...(shape === 'group' && c.description ? { topic: c.description } : {}),
    ...(shape === 'group' && c.avatarUrl && /^https:/.test(c.avatarUrl) ? { avatarUrl: c.avatarUrl } : {}),
    // XChat conversations are end-to-end encrypted; legacy DMs are not.
    ...(c.legacy === false ? { encrypted: true } : c.legacy === true ? { encrypted: false } : {}),
    ...(c.archived ? { archived: true } : {}),
    ...(c.muted ? { mute: { level: 'none' as const } } : {}),
    ...(people.size ? { participants: [...people] } : {}),
    ...(c.lastTs ? { lastMessageAt: c.lastTs } : {}),
  };
}

export const MEDIA_SCHEME = 'x-media://';
export function mediaRef(conv: string, message: string, index: number): string {
  return `${MEDIA_SCHEME}${encodeURIComponent(conv)}/${encodeURIComponent(message)}/${index}`;
}
export function parseMediaRef(url: string): { conv: string; message: string; index: number } | null {
  if (!url.startsWith(MEDIA_SCHEME)) return null;
  const parts = url.slice(MEDIA_SCHEME.length).split('/');
  if (parts.length !== 3 || !/^\d{1,2}$/.test(parts[2]!)) return null;
  try {
    return { conv: decodeURIComponent(parts[0]!), message: decodeURIComponent(parts[1]!), index: Number(parts[2]) };
  } catch {
    return null;
  }
}

const TYPE_KIND: Record<string, P.AttachmentKind> = { image: 'image', photo: 'image', gif: 'image', video: 'video', audio: 'audio', voice: 'audio', voicemessage: 'audio', file: 'file', document: 'file' };
export function attachmentFact(conv: string, message: string, a: RawAttachment): P.AttachmentFact {
  const type = a.type ? a.type.toLowerCase().replace(/[^a-z]/g, '') : '';
  const byType = TYPE_KIND[type];
  const kind = a.mime ? attachmentKind(a.mime) : (byType ?? 'file');
  // X's GIFs are short silent videos, and its voice messages audio with a length.
  const gif = type === 'gif' && kind === 'video';
  const voice = /^voice/.test(type) && kind !== 'video' && kind !== 'image';
  return {
    ...(gif ? { gif: true as const } : {}),
    ...(voice ? { voice: a.durationMs ? { seconds: Math.round(a.durationMs / 1000) } : {} } : {}),
    ...(a.id ? { nativeId: a.id } : {}),
    kind,
    ...(a.mime ? { mime: a.mime } : {}),
    ...(a.name ? { name: a.name } : {}),
    ...(a.size !== null ? { size: a.size } : {}),
    ...(a.width ? { width: a.width } : {}),
    ...(a.height ? { height: a.height } : {}),
    url: mediaRef(conv, message, a.index),
  };
}

/** Reactions on the message itself (X also reacts to single attachments; those are counted in extra, not shown). */
export function reactionFacts(list: RawReaction[], selfId: string | null): P.ReactionFact[] {
  const out = new Map<string, Set<string>>();
  for (const r of list) {
    if (r.attachmentId) continue;
    const key = canonicalReactionKey(r.emoji);
    const set = out.get(key) ?? new Set<string>();
    for (const u of r.users) set.add(u);
    if (r.mine && selfId) set.add(selfId);
    out.set(key, set);
  }
  return [...out.entries()].filter(([, s]) => s.size).map(([key, s]) => ({ key, authors: [...s] }));
}

export interface MessageContext {
  selfId: string | null;
  selfHandle?: string | null;
  /** The message id for a sequence number in this conversation, when known (replies name their target by it). */
  idForSeq?: (seq: string) => string | undefined;
  /** Whether the hub has heard of this person: only then is an @handle in the text made a mention of them. */
  knows?: (id: string) => boolean;
}

/** When a post was made, from its id (a snowflake: ms since 2010-11-04 in the bits above 22), or 0 for an older id. */
export function idTime(id: string): number {
  try {
    const ms = Number((BigInt(id) >> 22n) + 1288834974657n);
    return ms > 1288834974657 + 60_000 && ms < Date.now() + 86_400_000 ? ms : 0;
  } catch {
    return 0;
  }
}

/** X's short links in a message's text, each put back to where it goes. */
export function expandLinks(text: string, links: { url: string; expanded: string }[]): string {
  let out = text;
  for (const l of links) if (l.url && l.url !== l.expanded) out = out.split(l.url).join(l.expanded);
  return out;
}

const postIdOf = (url: string): string | null => /^https?:\/\/(?:www\.|mobile\.)?(?:x|twitter)\.com\/[^/?#]+\/status(?:es)?\/(\d+)/.exec(url)?.[1] ?? /^https?:\/\/(?:x|twitter)\.com\/i\/web\/status\/(\d+)/.exec(url)?.[1] ?? null;

/** The words a post could not be shown with, by the client's own state for it. */
const POST_GONE: Record<string, string> = {
  PostNotVisibleOrDeleted: 'This post is not visible to you, or was deleted.',
  FailedToLoad: 'X could not load this post.',
};

/**
 * A post sent in a message (feed.ts PostFact, as the feed's cards draw it). The client resolves it some time after the
 * message shows, so a first look may hold only its id: that is still a card that opens the post, and the next look
 * fills it in (the message is sent again when its fingerprint changes).
 */
export function sharedPostFact(p: RawSharedPost): P.PostFact {
  const handle = p.author?.screenName;
  const url = p.url && postIdOf(p.url) === p.id ? p.url : handle ? `https://x.com/${handle}/status/${p.id}` : `https://x.com/i/web/status/${p.id}`;
  const gone = p.state ? POST_GONE[p.state] : undefined;
  const media: P.PostMedia[] = p.media.map((m) => ({ kind: /video/i.test(m.type ?? '') ? 'video' : /gif/i.test(m.type ?? '') ? 'gif' : 'image', url: m.url }));
  return {
    id: p.id,
    url,
    ts: p.ts ?? idTime(p.id),
    ...(p.author ? { author: p.author.id } : {}),
    text: gone ? '' : (p.text ?? ''),
    ...(media.length && !gone ? { media } : {}),
    ...(gone ? { unavailable: gone } : {}),
  };
}

const clock = (ms: number): string => {
  const s = Math.round(ms / 1000);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const pad = (n: number) => String(n).padStart(2, '0');
  return h ? `${h}:${pad(m)}:${pad(s % 60)}` : `${m}:${pad(s % 60)}`;
};
/** A call's line, as the other networks word theirs (Signal, WhatsApp): what kind, how it went, how long. */
export function callWords(c: Pick<RawCall, 'state' | 'audioOnly' | 'group' | 'received' | 'durationMs'>): string {
  const video = c.audioOnly === false;
  const icon = video ? '📹' : '📞';
  const what = `${c.group ? 'group ' : ''}${video ? 'video' : 'voice'} call`;
  const cap = what[0]!.toUpperCase() + what.slice(1);
  if (c.state === 'missed') return c.received === false ? `${icon} ${cap}, no answer` : `${icon} Missed ${what}`;
  if (c.state === 'ended') return `${icon} ${cap}${c.durationMs ? `, ${clock(c.durationMs)}` : ' ended'}`;
  return `${icon} ${cap} started`;
}

/** "3 hours", "1 day", "30 seconds": a disappearing timer in words. */
export function spanWords(ms: number): string {
  const units: [number, string][] = [
    [7 * 86_400_000, 'week'],
    [86_400_000, 'day'],
    [3_600_000, 'hour'],
    [60_000, 'minute'],
    [1000, 'second'],
  ];
  for (const [size, name] of units) {
    if (ms >= size && ms % size === 0) return `${ms / size} ${name}${ms / size === 1 ? '' : 's'}`;
  }
  const [size, name] = units.find(([sz]) => ms >= sz) ?? units[4]!;
  const n = Math.round(ms / size);
  return `${n} ${name}${n === 1 ? '' : 's'}`;
}

const PINNED_WORDS: Record<string, string> = { Photo: 'a photo', Video: 'a video', Gif: 'a GIF', VoiceMessage: 'a voice message', File: 'a file', Link: 'a link', Post: 'a post' };

/**
 * What a conversation says between messages, as a system line (or a call's line): who did what to whom, in a
 * sentence, with the people as mentions. Null for a kind with nothing to say here (a new one is counted by the hook's
 * `other`, and X's own date lines never leave the page).
 */
export function noticeFact(n: RawNotice, selfId: string | null, peer?: string | null): P.MessageFact | null {
  // A call's line names nobody: in a one-to-one it is the other side's when received, yours when placed.
  const caller = /^AVCall/.test(n.kind) && n.received !== null ? (n.received ? (peer ?? null) : selfId) : null;
  const author = n.sender ?? (n.mine ? selfId : null) ?? caller ?? 'unknown';
  const mine = n.mine === true || (!!selfId && n.sender === selfId);
  const S = mine ? 'You' : n.sender ? `<@${n.sender}>` : 'Someone';
  const name = (id: string) => (id === selfId ? 'you' : `<@${id}>`);
  const list = n.users.length ? n.users.map(name).join(', ') : 'someone';
  const one = n.users.length <= 1;
  let body: string | null = null;
  let kind: P.MessageKind = 'system';
  let item: P.SystemItem | undefined;
  switch (n.kind) {
    case 'AddedGroupMembers':
      item = { kind: 'membership', event: 'added', subjects: n.users };
      body = `${S} added ${list}.`;
      break;
    case 'RemovedGroupMembers':
      item = { kind: 'membership', event: one && n.users[0] === n.sender ? 'left' : 'removed', subjects: n.users };
      if (n.accountDeleted) body = `${list} ${one ? 'is' : 'are'} no longer here: the account was deleted.`;
      else if (one && n.users[0] === n.sender) body = `${S} left.`;
      else body = `${S} removed ${list}.`;
      break;
    case 'AddedGroupAdmins':
      item = { kind: 'membership', event: 'promoted', subjects: n.users };
      body = `${S} made ${list} ${one ? 'an admin' : 'admins'}.`;
      break;
    case 'RemovedGroupAdmins':
      item = { kind: 'membership', event: 'demoted', subjects: n.users };
      body = `${S} removed ${list} as ${one ? 'admin' : 'admins'}.`;
      break;
    case 'ChangedGroupTitle':
      item = { kind: 'setting', field: 'name' };
      body = n.text ? `${S} named the group “${n.text}”.` : `${S} changed the group's name.`;
      break;
    case 'ChangedGroupDescription':
      item = { kind: 'setting', field: 'topic' };
      body = n.removed || !n.text ? (n.removed ? `${S} removed the group's description.` : `${S} changed the group's description.`) : `${S} changed the group's description: ${n.text}`;
      break;
    case 'ChangedGroupAvatar':
      item = { kind: 'setting', field: 'avatar' };
      body = `${S} changed the group's picture.`;
      break;
    case 'GroupInviteEnabled':
      item = { kind: 'group', section: 'invite' };
      body = `${S} turned the group's invite link on.`;
      break;
    case 'GroupInviteDisabled':
      item = { kind: 'group', section: 'invite' };
      body = `${S} turned the group's invite link off.`;
      break;
    case 'DefaultTtlChanged':
      item = { kind: 'setting', field: 'disappearing', seconds: Math.max(0, Math.round((n.ttlMs ?? 0) / 1000)) };
      body = n.ttlMs ? `${S} set messages to disappear after ${spanWords(n.ttlMs)}.` : `${S} turned disappearing messages off.`;
      break;
    case 'MessagePinned':
      item = { kind: 'pin', event: 'pinned' };
      body = n.text ? `${S} pinned a message: ${n.text}` : `${S} pinned ${(n.pinned && PINNED_WORDS[n.pinned]) || 'a message'}.`;
      break;
    case 'MessageRequestAccepted':
      // X's client also writes this line with nobody on it into a conversation the account started: nothing to say.
      if (!mine && !n.sender) return null;
      body = `${S} accepted the message request.`;
      break;
    case 'CKeyChanged':
      body = "This conversation's encryption keys changed.";
      break;
    case 'ConversationUpgraded':
      item = { kind: 'setting', field: 'encrypted' };
      body = 'This conversation is now encrypted.';
      break;
    case 'UndecryptableMessage':
      item = { kind: 'session', event: 'unreadable' };
      body = 'A message here could not be decrypted.';
      break;
    case 'AVCallStarted':
    case 'AVCallEnded':
    case 'AVCallMissed':
      kind = 'call';
      body = callWords({ state: n.kind === 'AVCallStarted' ? 'started' : n.kind === 'AVCallEnded' ? 'ended' : 'missed', audioOnly: n.audioOnly, group: n.group, received: n.received, durationMs: n.durationMs });
      break;
  }
  if (!body) return null;
  // Both the page and the validator cap affected users at 50. At that limit we cannot
  // distinguish an exact list from a prefix. Keep mentions but offer no exact total.
  if (item?.kind === 'membership' && n.users.length >= 50) item = { kind: 'group', section: 'members' };
  return { nativeId: n.id, conversation: n.conv, author, ts: n.ts, kind, body, ...(item ? { system: systemFact([item]) } : {}), extra: { ...(n.seq ? { seq: n.seq } : {}), notice: n.kind } };
}

/** Why nothing can be written in a conversation, in words, by X's own name for it (hook.js readOnlyOf). */
const READ_ONLY_WORDS: Record<string, string> = {
  AgeRestricted: 'X does not let this account message them: an age restriction.',
  GroupDoesNotExist: 'This group no longer exists.',
  InboxClosed: 'They do not take messages from this account: their inbox is closed to it.',
  IsBlockedByMe: 'You blocked them.',
  IsBlockingMe: 'They blocked this account.',
  IsDmBlockedByMe: 'You blocked their messages.',
  IsDmBlockingMe: 'They blocked messages from this account.',
  LatestCKeyFailure: "This conversation's encryption keys could not be read here.",
  MissingLatestKeypair: "This account's encryption keys are not on this browser: enter your XChat PIN in the live view.",
  NeedsPremium: 'X asks for Premium to message them.',
  NeedsSubscription: 'X asks for a subscription to them to message them.',
  AdminOnlySendMessages: 'Only admins can write in this group.',
  ReadOnlyAccount: 'X has made this account read-only.',
  RecipientHasNoPublicKey: 'They have not set up encrypted chat, so X cannot send to them.',
  RecipientRequiresEncryption: 'They only take encrypted messages, and this account has not set that up.',
  RemovedFromGroup: 'You are no longer in this group.',
  SuspendedFromXChat: 'X suspended this account from chat.',
  CreatorSuspended: "The group's creator is suspended.",
};
export function readOnlyWords(reason: string | null | undefined): string {
  return (reason && READ_ONLY_WORDS[reason]) || 'X does not let this account write here.';
}

const escapeRe = (v: string) => v.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

export function messageFact(m: RawMessage, ctx: MessageContext): P.MessageFact {
  const author = m.sender ?? (m.mine ? ctx.selfId : null) ?? 'unknown';
  const files = m.undecryptable ? [] : m.attachments.filter((a) => a.what === 'media');
  const others = m.undecryptable ? [] : m.attachments.filter((a) => a.what !== 'media');
  const shared = others.flatMap((a) => (a.what === 'post' && a.post ? [sharedPostFact(a.post)] : []));
  // A link's card: the hub draws it as it draws every network's link preview (extra.embeds, its picture through the
  // hub's own fetch). A card X draws itself has only an address.
  const embeds = others.flatMap((a) => {
    if ((a.what !== 'card' && a.what !== 'embed') || !a.card?.url) return [];
    const c = a.card;
    return [{ url: c.url!, ...(c.title ? { title: c.title } : {}), ...(c.site ? { provider: c.site } : {}), ...(c.image ? { image: c.image } : {}) }];
  });
  let body = m.undecryptable ? '' : expandLinks(m.text || m.forwardText || '', m.links);
  // The link X put in the text for a shared post says nothing the card under it does not.
  for (const p of shared) {
    const tail = new RegExp(`\\s*https?://(?:www\\.)?(?:x|twitter)\\.com/[^/\\s]+/status/${p.id}(?:[/?#]\\S*)?\\s*$`);
    body = body.replace(tail, '');
  }
  // What it holds that is neither words nor a file nor a card: said in a line, never left out.
  const lines: string[] = [];
  for (const a of others) {
    if (a.what === 'payment') {
      const p = a.payment;
      const amount = p?.amountMicro != null ? `${(p.amountMicro / 1_000_000).toFixed(2)}${p.currency ? ` ${p.currency}` : ''}` : null;
      lines.push(`💸 Payment${amount ? ` of ${amount}` : ''}${p?.pending ? ' (pending)' : ''}${p?.memo ? `: ${p.memo}` : ''}`);
    } else if (a.what === 'blocked') lines.push('A picture or file X holds back until the message request is accepted.');
    else if (a.what === 'unknown' || ((a.what === 'card' || a.what === 'embed') && !a.card?.url)) lines.push('Something X shows here cannot be shown yet. Open it on X.');
  }
  if (m.call) lines.unshift(callWords(m.call));
  if (lines.length) body = [body, ...new Set(lines)].filter(Boolean).join('\n');
  // People named in it, as mentions, where the hub knows who they are.
  let mentionsSelf = false;
  for (const who of m.mentions) {
    if (who.id === ctx.selfId && author !== ctx.selfId) mentionsSelf = true;
    if (who.id !== ctx.selfId && !ctx.knows?.(who.id)) continue;
    body = body.replace(new RegExp(`(^|[^\\w@/])@${escapeRe(who.handle)}(?!\\w)`, 'gi'), `$1<@${who.id}>`);
  }
  const attachments = files.map((a) => attachmentFact(m.conv, m.id, a));
  const kind: P.MessageKind = m.undecryptable ? 'encrypted' : m.call ? 'call' : !body && attachments.length ? 'media' : 'text';
  const replyTo = m.replyTo ? (m.replyTo.id ?? (m.replyTo.seq ? ctx.idForSeq?.(m.replyTo.seq) : undefined)) : undefined;
  const reactions = reactionFacts(m.reactions, ctx.selfId);
  const onAttachments = m.reactions.filter((r) => r.attachmentId).length;
  const handle = ctx.selfHandle;
  if (!mentionsSelf) mentionsSelf = !!handle && author !== ctx.selfId && new RegExp(`(^|[^\\w@])@${handle.replace(/[^\w]/g, '')}\\b`, 'i').test(body);
  return {
    nativeId: m.id,
    conversation: m.conv,
    author,
    ts: m.ts!,
    ...(kind !== 'text' ? { kind } : {}),
    body,
    ...(replyTo ? { replyTo } : {}),
    ...(mentionsSelf ? { mentionsSelf: true } : {}),
    ...(attachments.length ? { attachments } : {}),
    ...(reactions.length ? { reactions } : {}),
    ...(m.forwarded ? { forward: {} } : {}),
    extra: {
      ...(m.seq ? { seq: m.seq } : {}),
      ...(m.encrypted !== null ? { encrypted: m.encrypted } : {}),
      ...(m.edited ? { edited: true } : {}),
      ...(onAttachments ? { attachmentReactions: onAttachments } : {}),
      ...(shared.length ? { shared } : {}),
      ...(embeds.length ? { embeds } : {}),
      ...(m.ttlMs ? { expiresInSeconds: Math.max(1, Math.round(m.ttlMs / 1000)) } : {}),
    },
  };
}

/** Code spans and the rest, so nothing inside code changes. */
function splitCode(text: string): { code: boolean; v: string }[] {
  const out: { code: boolean; v: string }[] = [];
  let last = 0;
  for (const m of text.matchAll(/```[\s\S]+?```|`[^`\n]+`/g)) {
    if (m.index! > last) out.push({ code: false, v: text.slice(last, m.index) });
    out.push({ code: true, v: m[0] });
    last = m.index! + m[0].length;
  }
  if (last < text.length) out.push({ code: false, v: text.slice(last) });
  return out;
}

/**
 * dither-chat's Markdown → what an X message says. X has no formatting, so markers go, mentions become @handles and
 * links keep their address. Incoming text is kept as it is.
 */
export function toPlain(body: string, handleOf: (id: string) => string | undefined): string {
  return splitCode(body)
    .map(({ code, v }) => {
      if (code) return v.replace(/^```\w*\n?|```$/g, '').replace(/^`|`$/g, '');
      return v
        .replace(/<@([^>\s]+)>/g, (_, id: string) => `@${handleOf(id) ?? id}`)
        .replace(/<#([^>\s]+)>/g, '#$1')
        .replace(/\[([^\]\n]+)\]\((\S+?)\)/g, (_, t: string, u: string) => (t === u ? u : `${t} (${u})`))
        .replace(/\*\*(\S(?:[^*\n]*?\S)?)\*\*/g, '$1')
        .replace(/__(\S(?:[^_\n]*?\S)?)__/g, '$1')
        .replace(/~~(\S(?:[^~\n]*?\S)?)~~/g, '$1')
        .replace(/\|\|(\S(?:[^|\n]*?\S)?)\|\|/g, '$1')
        .replace(/(^|[\s(])\*(\S(?:[^*\n]*?\S)?)\*(?=$|[\s.,!?)])/g, '$1$2');
    })
    .join('');
}
