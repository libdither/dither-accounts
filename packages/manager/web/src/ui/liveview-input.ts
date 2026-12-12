/**
 * Pure input helpers for LiveView (packages/manager/web/src/ui/LiveView.tsx):
 *
 * - WheelAccumulator: replaces noVNC's built-in `_handleWheel`, which zeroes its 50 px accumulator after firing a
 *   single button 4/5 tick (2x overshoot on smooth trackpads, hard 1-tick ceiling on fast flicks, and stale leftover
 *   delta across pauses or direction reversals). Here deltas normalize to pixels, accumulate with remainders intact,
 *   emit multiple ticks proportionally (capped per event), reset on idle/reversal, and softly lock the primary axis
 *   against incidental trackpad drift.
 * - Clipboard helpers: capability detection for RFB Extended Clipboard (UTF-8, supported by KasmVNC, TigerVNC,
 *   wayvnc, w0vncserver — not legacy x11vnc) and echo-loop suppression.
 */

/** Pixels of input per discrete RFB wheel detent (matches Chromium's ~100–120 px scroll per detent). */
export const WHEEL_STEP_PX = 100;
/** Assumed pixel height per line for DOM_DELTA_LINE (Firefox mouse wheel sends ~3 lines/notch → ~102 px). */
export const WHEEL_LINE_PX = 34;
/** Assumed pixel jump for DOM_DELTA_PAGE (4 detents per page). */
export const WHEEL_PAGE_PX = 400;
/** Pause after which leftover fractional trackpad delta is discarded so the next scroll starts fresh. */
export const WHEEL_IDLE_MS = 150;
/** Cap on RFB wheel ticks emitted from one browser wheel event. */
export const WHEEL_MAX_TICKS = 8;

/** RFB button-mask bits for scroll directions. */
export const RFB_WHEEL_UP = 1 << 3;
export const RFB_WHEEL_DOWN = 1 << 4;
export const RFB_WHEEL_LEFT = 1 << 5;
export const RFB_WHEEL_RIGHT = 1 << 6;

export interface WheelInput {
  deltaX: number;
  deltaY: number;
  deltaMode: number;
  now?: number;
}

export interface WheelStep {
  axis: 'x' | 'y';
  bit: number;
}

export class WheelAccumulator {
  private accX = 0;
  private accY = 0;
  private lastAt = 0;

  constructor(private opts: { stepPx?: number; idleMs?: number; maxTicks?: number } = {}) {}

  reset() {
    this.accX = 0;
    this.accY = 0;
    this.lastAt = 0;
  }

  /** Consume a DOM wheel event and return the ordered RFB scroll button bits to emit. */
  push(ev: WheelInput): WheelStep[] {
    const step = this.opts.stepPx ?? WHEEL_STEP_PX;
    const idleMs = this.opts.idleMs ?? WHEEL_IDLE_MS;
    const maxTicks = this.opts.maxTicks ?? WHEEL_MAX_TICKS;
    const now = ev.now ?? Date.now();

    if (this.lastAt > 0 && now - this.lastAt > idleMs) {
      this.accX = 0;
      this.accY = 0;
    }
    this.lastAt = now;

    const scale = ev.deltaMode === 1 ? WHEEL_LINE_PX : ev.deltaMode === 2 ? WHEEL_PAGE_PX : 1;
    let dx = ev.deltaX * scale;
    let dy = ev.deltaY * scale;

    // Soft axis lock: ignore minor perpendicular drift during single-axis trackpad swipes.
    if (Math.abs(dy) > 2.5 * Math.abs(dx) && Math.abs(dx) < 20) dx = 0;
    else if (Math.abs(dx) > 2.5 * Math.abs(dy) && Math.abs(dy) < 20) dy = 0;

    // Discard stale fractional delta when the user reverses direction.
    if (dx !== 0 && this.accX !== 0 && Math.sign(dx) !== Math.sign(this.accX)) this.accX = 0;
    if (dy !== 0 && this.accY !== 0 && Math.sign(dy) !== Math.sign(this.accY)) this.accY = 0;

    this.accX += dx;
    this.accY += dy;

    const steps: WheelStep[] = [];
    this.drain('x', step, maxTicks, steps);
    this.drain('y', step, maxTicks, steps);
    return steps;
  }

  private drain(axis: 'x' | 'y', step: number, maxTicks: number, out: WheelStep[]) {
    let acc = axis === 'x' ? this.accX : this.accY;
    let emitted = 0;
    while (Math.abs(acc) >= step && emitted < maxTicks) {
      const neg = acc < 0;
      const bit = axis === 'x' ? (neg ? RFB_WHEEL_LEFT : RFB_WHEEL_RIGHT) : neg ? RFB_WHEEL_UP : RFB_WHEEL_DOWN;
      out.push({ axis, bit });
      acc -= neg ? -step : step;
      emitted++;
    }
    // If capped, drop excess beyond one step so a huge burst does not keep scrolling afterward.
    if (emitted >= maxTicks && Math.abs(acc) >= step) acc %= step;
    if (axis === 'x') this.accX = acc;
    else this.accY = acc;
  }
}

/** Convert DOM MouseEvent.buttons bitmask to RFB button mask (matching noVNC's RFB._convertButtonMask). */
export function domButtonsToRfbMask(buttons: number): number {
  let mask = 0;
  if (buttons & 1) mask |= 1 << 0; // left
  if (buttons & 2) mask |= 1 << 2; // right
  if (buttons & 4) mask |= 1 << 1; // middle
  if (buttons & 8) mask |= 1 << 7; // back
  if (buttons & 16) mask |= 1 << 8; // forward
  return mask;
}

const EXT_CLIP_TEXT = 1;
const EXT_CLIP_NOTIFY = 1 << 27;

/** True when the connected RFB server negotiated Extended Clipboard (UTF-8 text both ways). */
export function supportsExtendedClipboard(rfb: any): boolean {
  return !!(rfb?._clipboardServerCapabilitiesFormats?.[EXT_CLIP_TEXT] && rfb?._clipboardServerCapabilitiesActions?.[EXT_CLIP_NOTIFY]);
}

/**
 * Decide whether text sent to the sandbox should be typed as keystrokes instead of pasted over the RFB clipboard.
 * - Masked passwords (single-line, short) are typed so they never sit on the sandbox clipboard at all.
 * - Legacy servers without Extended Clipboard (x11vnc) cannot carry UTF-8 or reliably serve GTK/JavaFX paste targets,
 *   so short single-line or non-Latin-1 strings fall back to keystrokes there.
 * - On servers with Extended Clipboard (KasmVNC, TigerVNC, wayvnc, w0vncserver), normal pastes always go through the
 *   clipboard so UTF-8, emoji, multi-line and long text arrive intact and instantly.
 */
export function shouldTypeInsteadOfPaste(value: string, opts: { masked?: boolean; extendedClipboard: boolean }): boolean {
  if (!value) return false;
  const shortOneLine = value.length <= 512 && !/[\r\n]/.test(value);
  if (opts.masked && shortOneLine && /^[\x20-\x7e]+$/.test(value)) return true;
  if (!opts.extendedClipboard && (shortOneLine || /[^\x00-\xff]/.test(value))) return true;
  return false;
}

/** Compact single-line preview of remote clipboard text for UI tooltips/labels. */
export function clipPreview(text: string, max = 36): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  if (!flat) return `${text.length} chars`;
  return flat.length <= max ? flat : `${flat.slice(0, max - 1)}…`;
}
