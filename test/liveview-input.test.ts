/**
 * Unit tests for LiveView's input helpers (packages/manager/web/src/ui/liveview-input.ts):
 * remainder-preserving wheel accumulation, fast-flick proportionality, idle/direction resets,
 * horizontal axis lock, and Extended Clipboard paste vs keystroke fallback rules.
 */
import { describe, expect, test } from 'bun:test';
import {
  clipPreview,
  domButtonsToRfbMask,
  RFB_WHEEL_DOWN,
  RFB_WHEEL_LEFT,
  RFB_WHEEL_RIGHT,
  RFB_WHEEL_UP,
  shouldTypeInsteadOfPaste,
  supportsExtendedClipboard,
  WHEEL_IDLE_MS,
  WHEEL_MAX_TICKS,
  WHEEL_STEP_PX,
  WheelAccumulator,
} from '../packages/manager/web/src/ui/liveview-input.ts';

describe('WheelAccumulator', () => {
  test('smooth trackpad micro-deltas preserve remainders without 2x overshoot', () => {
    const w = new WheelAccumulator();
    let ticks = 0;
    let t = 1000;
    // 10 events x 12 px = 120 px total → 1 tick (100 px) with 20 px remainder, NOT 2 ticks (noVNC's old 50 px zeroing).
    for (let i = 0; i < 10; i++) {
      const out = w.push({ deltaX: 0, deltaY: 12, deltaMode: 0, now: t });
      t += 16;
      ticks += out.length;
      for (const s of out) expect(s).toEqual({ axis: 'y', bit: RFB_WHEEL_DOWN });
    }
    expect(ticks).toBe(1);
    // Continuing another 80 px (total 200 px) crosses the second 100 px threshold cleanly.
    const more = w.push({ deltaX: 0, deltaY: 80, deltaMode: 0, now: t });
    expect(more).toEqual([{ axis: 'y', bit: RFB_WHEEL_DOWN }]);
  });

  test('fast flick emits proportional multi-step ticks instead of clamping to 1', () => {
    const w = new WheelAccumulator();
    const out = w.push({ deltaX: 0, deltaY: 350, deltaMode: 0, now: 1000 });
    expect(out.length).toBe(3);
    expect(out.every((s) => s.bit === RFB_WHEEL_DOWN)).toBe(true);
    // 50 px remainder kept: another 50 px emits the 4th tick.
    expect(w.push({ deltaX: 0, deltaY: 50, deltaMode: 0, now: 1016 })).toEqual([{ axis: 'y', bit: RFB_WHEEL_DOWN }]);
  });

  test('huge burst is capped at WHEEL_MAX_TICKS and drops runaway excess', () => {
    const w = new WheelAccumulator();
    const out = w.push({ deltaX: 0, deltaY: 2000, deltaMode: 0, now: 1000 });
    expect(out.length).toBe(WHEEL_MAX_TICKS);
    // Next small delta does not trigger leftover ticks from the 2000 px burst.
    expect(w.push({ deltaX: 0, deltaY: 10, deltaMode: 0, now: 1016 })).toEqual([]);
  });

  test('line mode (Firefox) and page mode normalize to expected detent counts', () => {
    const w = new WheelAccumulator();
    // Firefox mouse wheel notch: deltaMode=1, deltaY=-3 → -102 px → 1 up tick.
    expect(w.push({ deltaX: 0, deltaY: -3, deltaMode: 1, now: 1000 })).toEqual([{ axis: 'y', bit: RFB_WHEEL_UP }]);
    // Page mode: 1 page → 4 down ticks.
    expect(w.push({ deltaX: 0, deltaY: 1, deltaMode: 2, now: 2000 }).length).toBe(4);
  });

  test('idle pause and direction reversal discard stale fractional remainders', () => {
    const w = new WheelAccumulator();
    expect(w.push({ deltaX: 0, deltaY: WHEEL_STEP_PX - 10, deltaMode: 0, now: 1000 })).toEqual([]);
    // After idle pause, 20 px alone is not enough to trigger a tick.
    expect(w.push({ deltaX: 0, deltaY: 20, deltaMode: 0, now: 1000 + WHEEL_IDLE_MS + 50 })).toEqual([]);

    // Reversing direction clears positive remainder immediately.
    expect(w.push({ deltaX: 0, deltaY: 70, deltaMode: 0, now: 2000 })).toEqual([]);
    expect(w.push({ deltaX: 0, deltaY: -70, deltaMode: 0, now: 2016 })).toEqual([]);
    expect(w.push({ deltaX: 0, deltaY: -40, deltaMode: 0, now: 2032 })).toEqual([{ axis: 'y', bit: RFB_WHEEL_UP }]);
  });

  test('soft axis lock suppresses minor perpendicular trackpad drift while preserving real horizontal scroll', () => {
    const w = new WheelAccumulator();
    // Vertical swipe with small incidental horizontal drift (6 px per event x 20 = 120 px if unlocked).
    const xs: number[] = [];
    let t = 1000;
    for (let i = 0; i < 20; i++) {
      for (const s of w.push({ deltaX: 6, deltaY: 30, deltaMode: 0, now: t })) if (s.axis === 'x') xs.push(s.bit);
      t += 16;
    }
    expect(xs).toEqual([]);

    // Deliberate horizontal scroll passes through both directions.
    expect(w.push({ deltaX: 110, deltaY: 2, deltaMode: 0, now: t + 200 })).toEqual([{ axis: 'x', bit: RFB_WHEEL_RIGHT }]);
    expect(w.push({ deltaX: -110, deltaY: 0, deltaMode: 0, now: t + 216 })).toEqual([{ axis: 'x', bit: RFB_WHEEL_LEFT }]);
  });
});

describe('clipboard and pointer helpers', () => {
  test('domButtonsToRfbMask maps left, right, middle, back, forward', () => {
    expect(domButtonsToRfbMask(0)).toBe(0);
    expect(domButtonsToRfbMask(1)).toBe(1);
    expect(domButtonsToRfbMask(2)).toBe(4);
    expect(domButtonsToRfbMask(4)).toBe(2);
    expect(domButtonsToRfbMask(1 | 2 | 4)).toBe(7);
    expect(domButtonsToRfbMask(8 | 16)).toBe((1 << 7) | (1 << 8));
  });

  test('supportsExtendedClipboard checks text format + notify action', () => {
    expect(supportsExtendedClipboard(null)).toBe(false);
    expect(supportsExtendedClipboard({ _clipboardServerCapabilitiesFormats: { 1: true }, _clipboardServerCapabilitiesActions: {} })).toBe(false);
    expect(
      supportsExtendedClipboard({
        _clipboardServerCapabilitiesFormats: { 1: true },
        _clipboardServerCapabilitiesActions: { [1 << 27]: true },
      }),
    ).toBe(true);
  });

  test('shouldTypeInsteadOfPaste uses clipboard on Extended Clipboard servers, except masked ASCII passwords', () => {
    expect(shouldTypeInsteadOfPaste('hello € 😀', { extendedClipboard: true })).toBe(false);
    expect(shouldTypeInsteadOfPaste('short', { extendedClipboard: true })).toBe(false);
    expect(shouldTypeInsteadOfPaste('s3cr3t-pass', { extendedClipboard: true, masked: true })).toBe(true);
    expect(shouldTypeInsteadOfPaste('line1\nline2', { extendedClipboard: true, masked: true })).toBe(false);
    // Legacy x11vnc fallback: short single-line or non-Latin-1 typed as keysyms.
    expect(shouldTypeInsteadOfPaste('short', { extendedClipboard: false })).toBe(true);
    expect(shouldTypeInsteadOfPaste('€'.repeat(600), { extendedClipboard: false })).toBe(true);
    expect(shouldTypeInsteadOfPaste('a'.repeat(600), { extendedClipboard: false })).toBe(false);
  });

  test('clipPreview collapses whitespace and truncates cleanly', () => {
    expect(clipPreview('  hello\n\tworld  ')).toBe('hello world');
    expect(clipPreview('   ')).toBe('3 chars');
    expect(clipPreview('a'.repeat(50), 10)).toBe('aaaaaaaaa…');
  });
});
