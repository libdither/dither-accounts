/** surface.ts: the hook's ACTIVITIES and ACTIVITY_SURFACE as facts, the capabilities, and the hook commands. */
import { describe, expect, test } from 'bun:test';
import { activityHookCommand, revealHookCommand, revealResult, surfaceCapabilities, surfaceDispatch } from '../src/surface.ts';

const CHAN = '300000000000000200';
const CHESS = '800000000000000001';
const ALICE = '400000000000000001';
const BOB = '400000000000000002';
const ICON = `https://cdn.discordapp.com/app-icons/${CHESS}/abc123.png?size=64`;

describe('capabilities follow what the hook found', () => {
  test('reveal needs the router and the selected channel; activities the store and the launch module too', () => {
    expect(surfaceCapabilities({})).toEqual([]);
    expect(surfaceCapabilities({ Router: true })).toEqual([]);
    expect(surfaceCapabilities({ Router: true, SelectedChannelStore: true })).toEqual(['reveal']);
    expect(surfaceCapabilities({ Router: true, SelectedChannelStore: true, EmbeddedActivitiesStore: true })).toEqual(['reveal']);
    expect(surfaceCapabilities({ Router: true, SelectedChannelStore: true, EmbeddedActivitiesStore: true, ActivityActions: true })).toEqual(['reveal', 'activities']);
    expect(surfaceCapabilities({ EmbeddedActivitiesStore: true, ActivityActions: true })).toEqual([]);
  });
});

describe('ACTIVITIES', () => {
  test("each channel's whole list, an empty one for none", () => {
    const evs = surfaceDispatch('ACTIVITIES', {
      channels: [
        { channelId: CHAN, activities: [{ applicationId: CHESS, name: ' Chess ', icon: ICON, userIds: [ALICE, BOB, ALICE] }] },
        { channelId: '300000000000000300', activities: [] },
      ],
    });
    expect(evs).toEqual([
      {
        t: 'activities',
        channels: [
          { conversation: CHAN, activities: [{ app: CHESS, name: 'Chess', icon: ICON, participants: [ALICE, BOB] }] },
          { conversation: '300000000000000300', activities: [] },
        ],
      },
    ]);
  });

  test('said as all there are: whole, even when that is none', () => {
    expect(surfaceDispatch('ACTIVITIES', { channels: [{ channelId: CHAN, activities: [{ applicationId: CHESS }] }], whole: true })).toEqual([
      { t: 'activities', channels: [{ conversation: CHAN, activities: [{ app: CHESS, participants: [] }] }], whole: true },
    ]);
    expect(surfaceDispatch('ACTIVITIES', { channels: [], whole: true })).toEqual([{ t: 'activities', channels: [], whole: true }]);
    expect(surfaceDispatch('ACTIVITIES', { channels: [], whole: 'yes' })).toEqual([]);
  });

  test('what an app could have put there is dropped: an icon from elsewhere, a long name, ids that are not ids', () => {
    const [ev] = surfaceDispatch('ACTIVITIES', {
      channels: [
        {
          channelId: CHAN,
          activities: [
            { applicationId: CHESS, name: 'x'.repeat(300), icon: 'https://example.com/x.png', userIds: [ALICE, 'drop table', 7 as unknown as string] },
            { applicationId: 'not-an-id', name: 'Bad' },
            null as unknown as { applicationId: string },
          ],
        },
      ],
    }) as unknown as [{ channels: { activities: unknown }[] }];
    expect(ev.channels[0].activities).toEqual([{ app: CHESS, name: 'x'.repeat(100), participants: [ALICE] }]);
  });

  test('a channel without an id, or no list at all, says nothing', () => {
    expect(surfaceDispatch('ACTIVITIES', { channels: [{ channelId: 'x', activities: [] }] })).toEqual([]);
    expect(surfaceDispatch('ACTIVITIES', null)).toEqual([]);
    expect(surfaceDispatch('ACTIVITIES', { channels: 'no' })).toEqual([]);
    expect(surfaceDispatch('SOMETHING_ELSE', {})).toEqual([]);
  });
});

describe('ACTIVITY_SURFACE', () => {
  test('the app the client is in, with its rect and screen', () => {
    expect(surfaceDispatch('ACTIVITY_SURFACE', { surface: { channelId: CHAN, applicationId: CHESS, name: 'Chess', rect: { x: 312, y: 135, width: 960, height: 600 }, screen: { width: 1280, height: 800 } } })).toEqual([
      { t: 'activitySurface', surface: { conversation: CHAN, app: CHESS, name: 'Chess', rect: { x: 312, y: 135, width: 960, height: 600 }, screen: { width: 1280, height: 800 } } },
    ]);
  });

  test("covered by something of the client's own: said only as a plain yes", () => {
    const of = (covered: unknown) => (surfaceDispatch('ACTIVITY_SURFACE', { surface: { channelId: CHAN, applicationId: CHESS, covered } }) as unknown as [{ surface: { covered?: true } }])[0].surface.covered;
    expect(of(true)).toBe(true);
    expect(of(false)).toBeUndefined();
    expect(of('yes')).toBeUndefined();
  });

  test('in none: null', () => {
    expect(surfaceDispatch('ACTIVITY_SURFACE', { surface: null })).toEqual([{ t: 'activitySurface', surface: null }]);
    expect(surfaceDispatch('ACTIVITY_SURFACE', null)).toEqual([{ t: 'activitySurface', surface: null }]);
  });

  test('still opening: no rect yet', () => {
    expect(surfaceDispatch('ACTIVITY_SURFACE', { surface: { channelId: CHAN, applicationId: CHESS } })).toEqual([{ t: 'activitySurface', surface: { conversation: CHAN, app: CHESS } }]);
  });

  test('a rect that is no rectangle of that screen is left out', () => {
    const rectOf = (rect: unknown, screen: unknown = { width: 1280, height: 800 }) => {
      const [ev] = surfaceDispatch('ACTIVITY_SURFACE', { surface: { channelId: CHAN, applicationId: CHESS, rect, screen } }) as unknown as [{ surface: { rect?: unknown } }];
      return ev.surface.rect;
    };
    expect(rectOf({ x: 0, y: 0, width: 1280, height: 800 })).toEqual({ x: 0, y: 0, width: 1280, height: 800 });
    expect(rectOf({ x: 400, y: 0, width: 960, height: 600 })).toBeUndefined();
    expect(rectOf({ x: 0, y: 300, width: 960, height: 600 })).toBeUndefined();
    expect(rectOf({ x: -5, y: 0, width: 100, height: 100 })).toBeUndefined();
    expect(rectOf({ x: 0, y: 0, width: 4, height: 100 })).toBeUndefined();
    expect(rectOf({ x: 0, y: 0, width: Number.NaN, height: 100 })).toBeUndefined();
    expect(rectOf({ x: '0', y: 0, width: 100, height: 100 })).toBeUndefined();
    expect(rectOf('everything')).toBeUndefined();
    // Fractions are rounded; a screen that is not one is left out, and the rect stands by itself.
    expect(rectOf({ x: 10.4, y: 20.6, width: 100.2, height: 99.5 }, 'big')).toEqual({ x: 10, y: 21, width: 100, height: 100 });
  });

  test('ids that are not ids say nothing', () => {
    expect(surfaceDispatch('ACTIVITY_SURFACE', { surface: { channelId: 'c', applicationId: CHESS } })).toEqual([]);
    expect(surfaceDispatch('ACTIVITY_SURFACE', { surface: { channelId: CHAN, applicationId: '../x' } })).toEqual([]);
  });
});

describe('the hook commands', () => {
  test('reveal: a channel, or a message in it', () => {
    expect(revealHookCommand({ t: 'reveal', id: 'c1', conversation: CHAN })).toEqual({ kind: 'reveal', channelId: CHAN });
    expect(revealHookCommand({ t: 'reveal', id: 'c1', conversation: CHAN, message: '900000000000000123' })).toEqual({ kind: 'reveal', channelId: CHAN, messageId: '900000000000000123' });
    // Only the owner's own yes goes on: anything else is no agreement.
    expect(revealHookCommand({ t: 'reveal', id: 'c1', conversation: CHAN, confirm: true })).toEqual({ kind: 'reveal', channelId: CHAN, confirm: true });
    expect(revealHookCommand({ t: 'reveal', id: 'c1', conversation: CHAN, confirm: 'yes' as any })).toEqual({ kind: 'reveal', channelId: CHAN });
    expect(() => revealHookCommand({ t: 'reveal', id: 'c1', conversation: '@me/../x' })).toThrow();
    expect(() => revealHookCommand({ t: 'reveal', id: 'c1', conversation: CHAN, message: 'x' })).toThrow();
  });

  test("reveal's reply: the hook's question when it asked one, else a note when acks were not held", () => {
    expect(revealResult({ confirm: 'This is a voice channel.' })).toEqual({ confirm: 'This is a voice channel.' });
    expect(revealResult({ held: true })).toEqual({});
    expect(revealResult({ held: false })).toEqual({ note: expect.stringContaining('mark this channel read') });
    expect(revealResult(null)).toEqual({ note: expect.stringContaining('mark this channel read') });
    // A question is words: anything else is not one.
    expect(revealResult({ held: true, confirm: { toString: () => 'x' } })).toEqual({});
  });

  test('activity: join names the channel and the app, leave nothing', () => {
    expect(activityHookCommand({ t: 'activity', id: 'c1', op: 'join', conversation: CHAN, app: CHESS })).toEqual({ kind: 'activity', op: 'join', channelId: CHAN, applicationId: CHESS });
    expect(activityHookCommand({ t: 'activity', id: 'c1', op: 'leave' })).toEqual({ kind: 'activity', op: 'leave' });
    expect(() => activityHookCommand({ t: 'activity', id: 'c1', op: 'join', conversation: CHAN, app: 'chess' })).toThrow();
    expect(() => activityHookCommand({ t: 'activity', id: 'c1', op: 'start' } as never)).toThrow();
  });
});
