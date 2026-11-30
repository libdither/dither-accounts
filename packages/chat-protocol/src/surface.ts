/**
 * The account's own client as something you look at (docs/surfaces.md).
 *
 * Some accounts run their network's real client in a sandbox, and its screen is the account's live view. Two things
 * are built on that screen:
 *
 * - **Reveal**: show a conversation, or one message in it, in that client, so what the hub holds can be checked against
 *   what the network's own app shows.
 * - **Activities**: the apps a network runs inside its client (Discord's Activities: games, shared players). The
 *   account's own client opens the app, as it would for anyone, and says where on its screen the app is drawn; the
 *   page shows that part of the live view and sends clicks and keys back. The app's code never runs on the device.
 *
 * All additive: an adapter says it has each with a capability, and the hub and the app offer it only then.
 */
import type { MediaUrl } from './adapter.ts';

export type SurfaceCapability =
  /** Shows a conversation, or a message in it, in the account's own client (the `reveal` command), for its live view. */
  | 'reveal'
  /**
   * Says which apps run in a conversation (the `activities` event), joins and leaves one in the account's own client
   * (the `activity` command), and says where on the live view the app it is in is drawn (the `activitySurface` event).
   */
  | 'activities';

/** An app running in a conversation (native ids). */
export interface ActivityFact {
  /** The app's id on the network. */
  app: string;
  name?: string;
  icon?: MediaUrl;
  /** Who is in it. Only what the network's client was sent anyway. */
  participants: string[];
}

/** A rectangle of a live view, in its screen's pixels, from its top left corner. */
export interface ScreenRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** The app the account's own client has open, and where on its screen. */
export interface ActivitySurface {
  /** The conversation it runs in (native id). */
  conversation: string;
  app: string;
  name?: string;
  /** Where the app is drawn. Absent while the client is still opening it, or has it out of sight. */
  rect?: ScreenRect;
  /** The size of the screen the rect is in: the live view's. */
  screen?: { width: number; height: number };
  /**
   * Something of the client's own is drawn over the app and takes its clicks (a dialog asking to let the app see the
   * account, say): it is outside the rect, so only the whole screen shows what to answer.
   */
  covered?: true;
}

export type SurfaceEvent =
  /**
   * The apps running in conversations now: each conversation named with all of its apps (none: an empty list). With
   * `whole`, these are all there are: any other conversation this account said had one has none now (sent when the
   * adapter (re)connects, so nothing it missed stays). Only what the network's client was sent anyway, never a
   * request of the adapter's.
   */
  | { t: 'activities'; channels: { conversation: string; activities: ActivityFact[] }[]; whole?: true }
  /** The app the account's own client has open and where it is drawn, or null once it is in none. */
  | { t: 'activitySurface'; surface: ActivitySurface | null };

export type SurfaceCommand =
  /**
   * Show a conversation, or one message in it (native ids), in the account's own client (capability 'reveal'). Only on
   * the owner's click. It changes what the client's window shows and nothing else where the adapter can help it. Where
   * it cannot (a network whose client tells the others you have seen their messages as soon as the chat is open), the
   * adapter does nothing and answers with `confirm`, what the owner is asked first; sent again with `confirm: true`,
   * it shows it. reply.result: RevealResult
   */
  | { t: 'reveal'; id: string; conversation: string; message?: string; /** The owner agreed to what RevealResult.confirm said. */ confirm?: true }
  /**
   * Join an app that is running in a conversation, in the account's own client (capability 'activities'), the way a
   * click on its Join there would. Only on the owner's click. The `activitySurface` event says where it is drawn once
   * the client has it. reply.result: {}
   */
  | { t: 'activity'; id: string; op: 'join'; conversation: string; app: string }
  /** Leave the app the account's own client is in. reply.result: {} */
  | { t: 'activity'; id: string; op: 'leave' };

/** The `reveal` command's reply. */
export interface RevealResult {
  /**
   * Nothing was shown yet: showing it does this besides ("Messenger tells them you have seen their messages"), and
   * the owner is asked. The command sent again with `confirm: true` shows it.
   */
  confirm?: string;
  /** Something the owner should know afterwards: that the message could not be found, that the chat may count as read. */
  note?: string;
}

// ---------------------------------------------------------------- hub -> page

/** An app running in a conversation, in hub ids. */
export interface RunningActivityView {
  app: string;
  name: string | null;
  icon: string | null;
  /** Identity ids of who is in it. Empty while the adversarial `voice` setting is off: only that it runs is kept then. */
  participants: string[];
}

/** The apps running in one conversation (GET /api/surfaces, the `activities` page event). */
export interface ActivityChannelView {
  conversationId: string;
  /** From every connected account that sees the conversation. None: an empty list. */
  activities: RunningActivityView[];
  /** ms epoch the list was last heard. */
  at: number;
}

/** The app an account's own client has open: what the page crops that account's live view to. */
export interface ActivitySurfaceView {
  accountId: string;
  conversationId: string;
  app: string;
  name: string | null;
  rect: ScreenRect | null;
  screen: { width: number; height: number } | null;
  /** The client has something of its own over the app (ActivitySurface.covered): the page shows the whole screen meanwhile. */
  covered: boolean;
}

/** GET /api/surfaces. */
export interface ActivitiesView {
  channels: ActivityChannelView[];
  surfaces: ActivitySurfaceView[];
}

/** POST /api/conversations/:id/reveal `{ accountId?, messageId?, confirm? }`. */
export interface RevealView {
  /** The account whose client shows it: open that account's live view. */
  accountId: string;
  /** Not shown yet: ask the owner this, and post again with `confirm: true`. */
  confirm?: string;
  note?: string;
}

/** What may stand in a rect: finite numbers, a real size, inside a screen no bigger than any live view is. */
export function screenRect(x: unknown): ScreenRect | null {
  if (!x || typeof x !== 'object') return null;
  const r = x as Record<string, unknown>;
  const n = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? Math.round(v) : null);
  const [left, top, width, height] = [n(r.x), n(r.y), n(r.width), n(r.height)];
  if (left === null || top === null || width === null || height === null) return null;
  if (width < 16 || height < 16 || left < 0 || top < 0 || left + width > 16384 || top + height > 16384) return null;
  return { x: left, y: top, width, height };
}

/**
 * How the page places a live view so that only `rect` of it shows in a box of `box` pixels: the whole screen is drawn
 * `scale` times its size and moved by `left` and `top`, and the box is cut to `width` by `height` (the rect at that
 * scale, centred by the caller). The app keeps its shape: it is never stretched.
 */
export function cropLayout(rect: ScreenRect, screen: { width: number; height: number }, box: { width: number; height: number }): { scale: number; left: number; top: number; width: number; height: number; screenWidth: number; screenHeight: number } {
  const scale = Math.min(box.width / rect.width, box.height / rect.height);
  return {
    scale,
    left: -rect.x * scale,
    top: -rect.y * scale,
    width: rect.width * scale,
    height: rect.height * scale,
    screenWidth: screen.width * scale,
    screenHeight: screen.height * scale,
  };
}
