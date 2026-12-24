/**
 * `browser`: the account's own signed-in browser, driven the way a person drives it (docs/browser.md), for the one-off
 * jobs its kind has no operation for: put something in a cart, look at a page, fill in a form.
 *
 * - Only in tabs this interface opened: the kind's own tabs (its pulls, its sign-in) are never read or touched.
 * - Only on the kind's own site: a URL outside the extension's host permissions is refused, and a page that leaves it
 *   can't be read.
 * - Real input: a click is a real mouse click on the account's display, typing is real key presses, so the site sees
 *   what it sees from a person (no synthetic events, no DevTools, no automation flags).
 * - Elements are named by the refs `browser.read` hands out (e1, e2…), valid until the page changes; read again after
 *   a click that loads a page.
 * - Buttons that buy, pay, send or delete (by their words) are refused to `browser.click` and to a key pressed on them;
 *   only `browser.press`, at `manage`, presses one. So `write` may fill a cart, not check it out. Best effort, by the
 *   button's words; the grant is the real line.
 * - A captcha or checkpoint is the owner's: answers carry `challenge` and nothing here solves one.
 * - While the kind is pulling, writes answer 409 busy.
 */
import { ev, iface, op, s } from '@dither-accounts/spec';

export interface BrowserTab {
  tabId: number;
  /** The whole URL. */
  url: string;
  title: string;
  /** In front on the display (the live view shows it). */
  active: boolean;
}

export interface BrowserElement {
  /** What click/type take: e1, e2… */
  ref: string;
  /** link, button, textbox, checkbox, radio, combobox, option, tab, menuitem… (the role, else the tag). */
  role: string;
  /** Its accessible name or text, cut to 120 characters. */
  name: string;
  /** A field's value, a checkbox's checked state, a select's chosen option. */
  value?: string;
  href?: string;
  disabled?: boolean;
  /** Inside the window right now (else a click scrolls it in first). */
  inView: boolean;
  /** Pressing it buys, pays, sends or deletes, by its words: only browser.press (manage) presses it. */
  guarded?: boolean;
  /** Password, card, CVV, expiry, routing or SSN field: its value is never returned (only `(filled)` or empty). */
  sensitive?: boolean;
}

export interface BrowserPage {
  tabId: number;
  url: string;
  title: string;
  /** The page's visible text, cut to `maxText` (default 20 000 characters). */
  text: string;
  textCut: boolean;
  /** Up to `maxElements` (default 300) interactive elements, in page order. */
  elements: BrowserElement[];
  elementsCut: boolean;
  /** What the page asks only a person to do (a captcha, "I am human", a code), when it looks like one. */
  challenge: string | null;
}

/** What a write answers: where the tab is after it, and a challenge if one showed up. */
export interface BrowserAfter {
  tabId: number;
  url: string;
  title: string;
  challenge: string | null;
}

/** Result of manager-brokered secret-blind `browser.fillCard` (never includes PAN, CVV or expiry). */
export interface BrowserFillCardResult {
  tabId: number;
  url: string;
  title: string;
  cardId: string;
  lastFour: string | null;
  memo: string;
  filled: ('pan' | 'exp' | 'cvv')[];
  approvedBy: string;
  challenge: string | null;
}

/** Result of manager-brokered secret-blind `browser.fillEmailCode` (never includes the verification code). */
export interface BrowserFillEmailCodeResult extends BrowserAfter {
  mailAccount: string;
  messageId: string;
  from: string;
  subject: string;
  receivedAt: number;
  codeLength: number;
  submitted: boolean;
  approvedBy: string;
}

/** Result of phone-confirmed `browser.confirmPress` bound to a redacted screenshot SHA-256. */
export interface BrowserConfirmPressResult extends BrowserAfter {
  button: string;
  shotSha256: string;
  approvedBy: string;
}

/** Result of `browser.waitClear` waiting for a visible captcha or checkpoint to clear. */
export interface BrowserWaitClearResult {
  tabId: number;
  cleared: boolean;
  url: string;
  title: string;
  challenge: string | null;
}

const tab = { tabId: s.optional(s.integer) };

export const browser = iface({
  name: 'browser',
  version: 1,
  describe: "The account's signed-in browser, driven like a person drives it, in tabs of its own.",
  levels: {
    read: "See and read the pages it opened in your account's browser",
    write: "Open pages of the account's site in its browser and click and type in them (not buy, pay, send or delete)",
    manage: 'Also press buttons that buy, pay, send or delete',
  },
  ops: {
    'browser.tabs': op('read', 'The tabs this interface opened, newest first', s.object({}), s.typed<{ tabs: BrowserTab[] }>()),
    'browser.read': op(
      'read',
      "A tab's text and interactive elements, with the refs click and type take (default: the newest tab)",
      s.object({ ...tab, maxText: s.optional(s.integer), maxElements: s.optional(s.integer) }),
      s.typed<BrowserPage>(),
      60_000,
    ),
    'browser.shot': op(
      'read',
      "A PNG of the account's display with the tab brought to the front; sensitive card/password fields, payment iframes and card PAN text are automatically masked with opaque overlays",
      s.object(tab),
      s.typed<{ tabId: number; mime: 'image/png'; base64: string; redactedCount: number }>(),
      60_000,
    ),
    'browser.open': op('write', "Open a URL of the account's site in a new tab, in front, and wait for it to load", s.object({ url: s.string }), s.typed<BrowserAfter>(), 75_000),
    'browser.go': op('write', 'Load a URL in a tab', s.object({ ...tab, url: s.string }), s.typed<BrowserAfter>(), 75_000),
    'browser.click': op('write', 'Click an element (a real mouse click), then wait for a page it loads', s.object({ ...tab, ref: s.string }), s.typed<BrowserAfter>(), 75_000),
    'browser.type': op(
      'write',
      'Click a field and type into it with real key presses; clear: select what is there first; enter: press Enter after',
      s.object({ ...tab, ref: s.string, text: s.string, clear: s.optional(s.boolean), enter: s.optional(s.boolean) }),
      s.typed<BrowserAfter>(),
      75_000,
    ),
    'browser.select': op('write', "Pick a select's option by its text or value", s.object({ ...tab, ref: s.string, option: s.string }), s.typed<BrowserAfter>(), 75_000),
    'browser.key': op('write', 'Press keys (xdotool names: Return, Tab, Escape, ctrl+a, Page_Down…)', s.object({ ...tab, keys: s.string }), s.typed<BrowserAfter>(), 75_000),
    'browser.scroll': op('write', 'Scroll the page by about a screen', s.object({ ...tab, direction: s.enum('up', 'down') }), s.typed<BrowserAfter>()),
    'browser.press': op('manage', 'Click an element even when it buys, pays, sends or deletes', s.object({ ...tab, ref: s.string }), s.typed<BrowserAfter>(), 75_000),
    'browser.confirmPress': op(
      'write',
      'Capture a redacted screenshot, ask paired approver devices to sign pressing a guarded button (bound to shot-sha256), re-check URL and button label, then click',
      s.object({ ...tab, ref: s.string, reason: s.optional(s.string), waitSec: s.optional(s.integer), requirePhone: s.optional(s.boolean) }),
      s.typed<BrowserConfirmPressResult>(),
      3_780_000, // One hour for approval plus preview, revalidation and click.
    ),
    'browser.fillLogin': op(
      'write',
      'Request a one-time Bitwarden fill in an active Website tab with laptop fingerprint approval. The owner submits in the live view.',
      s.object({ tabId: s.integer }),
      s.typed<{ filled: true }>(),
      90_000,
    ),
    'browser.fillCard': op(
      'write',
      'Ask paired approver devices to approve filling a virtual card from a Privacy account directly into this tab with real keystrokes; PAN, expiry and CVV never reach the caller',
      s.object({
        ...tab,
        cardAccount: s.string,
        cardId: s.string,
        panRef: s.optional(s.string),
        expRef: s.optional(s.string),
        cvvRef: s.optional(s.string),
        focusRef: s.optional(s.string),
        focusFrame: s.optional(s.boolean),
        expFormat: s.optional(s.enum('MMYY', 'MM/YY', 'MM/YYYY')),
        reason: s.optional(s.string),
        waitSec: s.optional(s.integer),
      }),
      s.typed<BrowserFillCardResult>(),
      320_000,
    ),
    'browser.fillEmailCode': op(
      'write',
      'Ask paired phone approver devices to approve extracting a recent email verification code from a mail account and typing it directly into this tab with real keystrokes; the code never reaches the caller',
      s.object({
        ...tab,
        mailAccount: s.string,
        ref: s.optional(s.string),
        sender: s.optional(s.string),
        subject: s.optional(s.string),
        sinceSec: s.optional(s.integer),
        clear: s.optional(s.boolean),
        enter: s.optional(s.boolean),
        submitRef: s.optional(s.string),
        reason: s.optional(s.string),
        waitSec: s.optional(s.integer),
      }),
      s.typed<BrowserFillEmailCodeResult>(),
      3_780_000,
    ),
    'browser.waitClear': op(
      'read',
      'If the tab shows a visible captcha or checkpoint, notify paired approver devices with a live-view link and wait until the owner clears it',
      s.object({ ...tab, timeoutSec: s.optional(s.integer), reason: s.optional(s.string), notify: s.optional(s.boolean) }),
      s.typed<BrowserWaitClearResult>(),
      320_000,
    ),
    'browser.close': op('write', 'Close a tab this interface opened', s.object(tab), s.object({ closed: s.boolean })),
  },
  events: {
    hello: ev('The extractor started', s.typed<Record<string, unknown>>(), true),
    status: ev("The account's state", s.typed<Record<string, unknown>>(), true),
  },
});
