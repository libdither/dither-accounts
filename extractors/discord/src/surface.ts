/**
 * The account's own client as something you look at (packages/chat-protocol surface.ts, docs/chat.md "Shown in the
 * client, and apps inside it"), from what the hook relays (extension/hook.js "shown in the client", "apps inside the
 * client"):
 *
 * - ACTIVITIES: the apps running in channels now, after they changed: an `activities` event, each channel's whole list.
 * - ACTIVITY_SURFACE: the app this account's own client is in and where on its screen the client drew it:
 *   `activitySurface` events.
 * - `reveal` and `activity` as hook commands: the client's own navigation and its own Join and Leave.
 */
import type * as P from '@dither-chat/protocol';
import { screenRect } from '@dither-chat/protocol';

export const SURFACE_DISPATCHES = new Set(['ACTIVITIES', 'ACTIVITY_SURFACE']);

/** What the hook says of one app in a channel. */
export interface RawActivity {
  applicationId: string;
  name?: string;
  icon?: string;
  userIds?: string[];
}
export interface RawActivities {
  channels: { channelId: string; activities: RawActivity[] }[];
  /** These are all there are (the hook's activitySync). */
  whole?: boolean;
}
export interface RawSurface {
  surface: { channelId: string; applicationId: string; name?: string; icon?: string; rect?: unknown; screen?: unknown; covered?: unknown } | null;
}

/** Each only when the hook found the client's own modules for it. */
export function surfaceCapabilities(found: Record<string, boolean>): P.Capability[] {
  const caps: P.Capability[] = [];
  if (found.Router && found.SelectedChannelStore) caps.push('reveal');
  if (found.Router && found.SelectedChannelStore && found.EmbeddedActivitiesStore && found.ActivityActions) caps.push('activities');
  return caps;
}

const isId = (x: unknown): x is string => typeof x === 'string' && /^\d{1,24}$/.test(x);
const nameOf = (x: unknown): string | undefined => (typeof x === 'string' && x.trim() ? x.trim().slice(0, 100) : undefined);
/** An app's icon only from Discord's own CDN: the name comes from an app, and so could anything else. */
const iconOf = (x: unknown): string | undefined => (typeof x === 'string' && /^https:\/\/cdn\.discordapp\.com\/app-icons\/\d+\/[a-f0-9_]+\.png(\?size=\d+)?$/i.test(x) ? x : undefined);

function activityFact(raw: RawActivity): P.ActivityFact | null {
  if (!raw || !isId(raw.applicationId)) return null;
  const name = nameOf(raw.name);
  const icon = iconOf(raw.icon);
  return { app: raw.applicationId, ...(name ? { name } : {}), ...(icon ? { icon } : {}), participants: [...new Set((Array.isArray(raw.userIds) ? raw.userIds : []).filter(isId))] };
}

function screenOf(x: unknown): { width: number; height: number } | undefined {
  const s = x as { width?: unknown; height?: unknown } | null;
  if (!s || typeof s.width !== 'number' || typeof s.height !== 'number') return undefined;
  const [width, height] = [Math.round(s.width), Math.round(s.height)];
  return width >= 16 && height >= 16 && width <= 16384 && height <= 16384 ? { width, height } : undefined;
}

/** The facts for one of the hook's surface events. */
export function surfaceDispatch(event: string, data: unknown): P.AdapterEvent[] {
  if (event === 'ACTIVITIES') {
    const raw = data as RawActivities | null;
    if (!Array.isArray(raw?.channels)) return [];
    const channels = raw.channels
      .filter((c) => c && isId(c.channelId))
      .map((c) => ({ conversation: c.channelId, activities: (Array.isArray(c.activities) ? c.activities : []).map(activityFact).filter((a): a is P.ActivityFact => !!a) }));
    if (raw.whole === true) return [{ t: 'activities', channels, whole: true }];
    return channels.length ? [{ t: 'activities', channels }] : [];
  }
  if (event === 'ACTIVITY_SURFACE') {
    const raw = (data as RawSurface | null)?.surface;
    if (!raw) return [{ t: 'activitySurface', surface: null }];
    if (!isId(raw.channelId) || !isId(raw.applicationId)) return [];
    const name = nameOf(raw.name);
    const screen = screenOf(raw.screen);
    let rect = screenRect(raw.rect) ?? undefined;
    // A rect that does not fit the screen it is said to be in is not one to cut a live view to.
    if (rect && screen && (rect.x + rect.width > screen.width || rect.y + rect.height > screen.height)) rect = undefined;
    return [{ t: 'activitySurface', surface: { conversation: raw.channelId, app: raw.applicationId, ...(name ? { name } : {}), ...(rect ? { rect } : {}), ...(screen ? { screen } : {}), ...(raw.covered === true ? { covered: true } : {}) } }];
  }
  return [];
}

/**
 * The hook's answer to `reveal` as the command's reply: its question when it asked one (nothing was opened), else a
 * note when the channel's acks could not be held (the owner agreed to that, and is told again).
 */
export function revealResult(r: { held?: boolean; confirm?: unknown } | null | undefined): P.RevealResult {
  if (typeof r?.confirm === 'string' && r.confirm) return { confirm: r.confirm.slice(0, 300) };
  return r?.held ? {} : { note: 'Discord may mark this channel read while it is open there.' };
}

/** reveal, activity, activitySync: what the hook runs for these (extension/hook.js). */
export type SurfaceHookCommand =
  | { kind: 'reveal'; channelId: string; messageId?: string; /** The owner agreed to what the hook's `confirm` said. */ confirm?: true }
  | { kind: 'activity'; op: 'join'; channelId: string; applicationId: string }
  | { kind: 'activity'; op: 'leave' }
  /** Every channel's apps and the client's own, said again from nothing. */
  | { kind: 'activitySync' };

export function revealHookCommand(cmd: Extract<P.AdapterCommand, { t: 'reveal' }>): SurfaceHookCommand {
  if (!isId(cmd.conversation)) throw new Error('reveal needs a conversation');
  if (cmd.message !== undefined && !isId(cmd.message)) throw new Error('reveal: not a message id');
  return { kind: 'reveal', channelId: cmd.conversation, ...(cmd.message ? { messageId: cmd.message } : {}), ...(cmd.confirm === true ? { confirm: true as const } : {}) };
}

export function activityHookCommand(cmd: Extract<P.AdapterCommand, { t: 'activity' }>): SurfaceHookCommand {
  if (cmd.op === 'leave') return { kind: 'activity', op: 'leave' };
  if (cmd.op !== 'join') throw new Error('unknown activity op');
  if (!isId(cmd.conversation) || !isId(cmd.app)) throw new Error('activity join needs a conversation and an app');
  return { kind: 'activity', op: 'join', channelId: cmd.conversation, applicationId: cmd.app };
}
