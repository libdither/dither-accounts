/**
 * The `browser` interface (packages/interfaces/src/browser.ts, docs/browser.md) for a kind on BrowserHost: the
 * account's signed-in browser, driven like a person drives it, in tabs of its own.
 *
 * The extension (browser.js, appended to the driver) reads the page and says where an element is on the screen; the
 * input itself is real: the sandbox's screen (packages/browser screen.ts) moves the mouse, clicks and presses keys on
 * the account's own display, which this extractor owns (xdotool on X; on Wayland the compositor's virtual pointer and
 * keyboard, through the live view's own socket). Nothing is synthesized in the page but a <select>'s choice
 * (browser.select).
 *
 * Only tabs this interface opened are read or touched, only URLs inside the extension's host permissions are loaded,
 * buttons that buy, pay, send or delete are pressed only by browser.press (manage), and while the kind is busy (a
 * pull) a call that brings a tab forward answers 409. Typed text and page contents never reach the log.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { ScreenInput } from '@dither-accounts/browser';
import { type Command, StatusError } from '@dither-accounts/link';
import type { BrowserHost } from './tabs.ts';

/** Words on a button that commits money, a message or a deletion. Best effort; the grant is the real line. */
export const GUARD =
  "\\b(buy now|buy it now|place (your )?order|complete (your )?(order|purchase)|confirm (and pay|purchase|payment|order)|pay( now|\\b)|submit (order|payment)|checkout|check out|proceed to (checkout|payment)|send( money| payment|\\b)|transfer|withdraw|delete|remove account|close account|subscribe( now)?|start (my |your )?(free )?trial|purchase|donate)\\b";

const IDLE_MS = 15 * 60_000;
const SETTLE_MS = 1500;
const LOAD_MS = 30_000;
const CHECK_WAIT_MS = 8000;
/**
 * How long a call waits for the browser to come up (it was asleep and this call woke it, or it just started) before
 * answering 503: within the 30 s an op without a time of its own has.
 */
const UP_WAIT_MS = 20_000;

export interface BrowserOpsOpts {
  host: BrowserHost;
  log: (level: 'debug' | 'info' | 'warn' | 'error', msg: string, data?: unknown) => void;
  /** Why the kind can't lend its browser now (a pull is running), else null. */
  busy?: () => string | null;
  /** Owner-only handoff. Also blocks reads, screenshots and idle cleanup. */
  privateTab?: () => number | null;
}

type After = { tabId: number; url: string; title: string; challenge: string | null };
type Point = { x: number; y: number; guarded: boolean; name: string; tag: string; covered: string | null; error?: string };

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** chrome match pattern → RegExp over a whole URL: https://www.example.com/*, *://*.example.com/*. */
export function matchPattern(p: string): RegExp | null {
  const m = /^(\*|https?):\/\/(\*|\*\.[^/*]+|[^/*]+)(\/.*)$/.exec(p);
  if (!m) return null;
  const esc = (s: string) => s.replace(/[.+?^${}()|[\]\\]/g, '\\$&');
  const scheme = m[1] === '*' ? 'https?' : m[1];
  const host = m[2] === '*' ? '[^/]+' : m[2].startsWith('*.') ? `([^/]+\\.)?${esc(m[2].slice(2))}` : esc(m[2]);
  const path = esc(m[3]).replace(/\*/g, '.*');
  return new RegExp(`^${scheme}://${host}(:\\d+)?${path}$`);
}

export class BrowserOps {
  /** Tabs this interface opened → when last used. */
  private own = new Map<number, number>();
  private timer: Timer;
  private chain: Promise<unknown> = Promise.resolve();

  constructor(private o: BrowserOpsOpts) {
    this.timer = setInterval(() => void this.reap(), 60_000);
    this.timer.unref?.();
  }

  stop() {
    clearInterval(this.timer);
  }

  /** Tabs an app opened here and has not closed (closed after 15 idle minutes): a sleep would close them (link.sleep). */
  inUse(): string | null {
    return this.own.size ? `${this.own.size} browser tab(s) an app opened` : null;
  }

  /** The `browser` ops; undefined for anything else. One at a time: two callers' clicks never interleave. */
  handle(cmd: Command): Promise<unknown> | undefined {
    if (!cmd.t.startsWith('browser.')) return undefined;
    return this.exclusive(() => {
      if (this.o.privateTab?.() != null) throw new StatusError('finish the private login and close its tab in the live view', 409, 'busy');
      return this.run(cmd);
    });
  }

  /** Take over the display only after any app input or screen capture in progress has finished. */
  exclusive<T>(act: () => Promise<T>): Promise<T> {
    const run = this.chain.then(act);
    this.chain = run.catch(() => {});
    return run;
  }

  private async run(cmd: Command): Promise<unknown> {
    const i = cmd as Record<string, any>;
    const { host } = this.o;
    for (const end = Date.now() + UP_WAIT_MS; !host.attached && Date.now() < end; ) await sleep(250);
    if (!host.attached) throw new StatusError('the browser is not ready yet', 503, 'unavailable');
    switch (cmd.t) {
      case 'browser.tabs': {
        const tabs = [];
        for (const id of [...this.own.keys()].reverse()) {
          const t = await this.info(id).catch(() => null);
          if (t) tabs.push({ tabId: t.tabId, url: t.url, title: t.title, active: t.active });
        }
        return { tabs };
      }
      case 'browser.read': {
        const id = await this.tab(i.tabId);
        const maxText = clamp(i.maxText, 1000, 200_000, 20_000);
        const maxElements = clamp(i.maxElements, 10, 2000, 300);
        const page = await this.call<any>(id, 'read', [maxText, maxElements, GUARD]);
        const challenge = await this.call<string | null>(id, 'challenge');
        this.o.log('info', `browser.read: ${host_(page.url)}, ${page.elements.length} elements`);
        return { tabId: id, ...page, challenge };
      }
      case 'browser.shot': {
        const id = await this.tab(i.tabId);
        this.notBusy();
        await this.front(id);
        await sleep(250);
        const { count: redactedCount } = await this.call<{ count: number }>(id, 'redact');
        let png: Buffer;
        try {
          // Give Xvfb/compositor one frame after DOM paint before grabbing the display PNG.
          if (redactedCount > 0) await sleep(80);
          png = await this.screen();
        } finally {
          if (redactedCount > 0) await this.call(id, 'unredact').catch(() => {});
        }
        if (redactedCount > 0) this.o.log('info', `browser.shot: redacted ${redactedCount} sensitive region(s)`);
        return { tabId: id, mime: 'image/png', base64: png.toString('base64'), redactedCount };
      }
      case 'browser.open': {
        this.notBusy();
        const url = this.allowed(i.url);
        const t = await host.open(url, { active: true, timeout: LOAD_MS });
        this.own.set(t.tabId, Date.now());
        await this.front(t.tabId);
        this.o.log('info', `browser.open: ${host_(url)}`);
        return this.after(t.tabId, 'navigation');
      }
      case 'browser.go': {
        const id = await this.tab(i.tabId);
        this.notBusy();
        await host.go(id, this.allowed(i.url), LOAD_MS);
        return this.after(id, 'navigation');
      }
      case 'browser.click':
      case 'browser.press': {
        const id = await this.tab(i.tabId);
        this.notBusy();
        const p = await this.point(id, i.ref);
        if (p.guarded && cmd.t === 'browser.click')
          throw new StatusError(`"${p.name}" looks like it buys, pays, sends or deletes: only browser.press (manage) presses it`, 403, 'guarded');
        if (p.covered) this.o.log('debug', `browser: ${i.ref} is under a ${p.covered}; clicking where it shows`);
        await this.input(id, (s) => s.click(p.x, p.y));
        this.o.log('info', `${cmd.t}: ${p.tag}`);
        return this.settle(id);
      }
      case 'browser.type': {
        const id = await this.tab(i.tabId);
        this.notBusy();
        if (typeof i.text !== 'string') throw new StatusError('text is required', 400);
        const p = await this.focusRef(id, i.ref);
        if (i.clear) await this.input(id, (s) => s.keys(['ctrl+a']));
        if (i.text) await this.input(id, (s) => s.type(i.text, 35));
        if (i.enter) await this.keys(id, 'Return', 'browser.press');
        this.o.log('info', `browser.type: ${i.text.length} characters into a ${p.tag}${i.enter ? ', then Enter' : ''}`);
        return this.settle(id);
      }
      case 'browser.select': {
        const id = await this.tab(i.tabId);
        this.notBusy();
        const r = await this.call<{ chosen?: string; error?: string }>(id, 'select', [i.ref, String(i.option ?? '')]);
        if (r.error) throw new StatusError(r.error, 404);
        return this.settle(id);
      }
      case 'browser.key': {
        const id = await this.tab(i.tabId);
        this.notBusy();
        await this.keys(id, String(i.keys ?? ''), cmd.t);
        return this.settle(id);
      }
      case 'browser.scroll': {
        const id = await this.tab(i.tabId);
        this.notBusy();
        await this.front(id);
        await this.input(id, (s) => s.scroll(640, 450, i.direction === 'up' ? 'up' : 'down', 6));
        await sleep(400);
        return this.after(id);
      }
      case 'browser.close': {
        const id = await this.tab(i.tabId);
        await host.close(id);
        this.own.delete(id);
        return { closed: true };
      }
      // Internal manager-only broker ops (not listed on the public `browser` interface; apps cannot invoke directly).
      case 'browser._challenge': {
        const id = await this.tab(i.tabId);
        return this.after(id, 'probe');
      }
      case 'browser._inspectRef': {
        const id = await this.tab(i.tabId);
        this.notBusy();
        const p = await this.point(id, i.ref);
        const info = await this.info(id);
        return { tabId: id, url: info.url, title: info.title, name: p.name, tag: p.tag, guarded: p.guarded, x: p.x, y: p.y };
      }
      case 'browser._pressVerified': {
        const id = await this.tab(i.tabId);
        this.notBusy();
        const info = await this.info(id);
        if (typeof i.expectedUrl === 'string' && info.url !== i.expectedUrl) {
          throw new StatusError('page URL changed since screenshot approval; press aborted', 409, 'changed');
        }
        const p = await this.point(id, i.ref);
        if (typeof i.expectedName === 'string' && p.name !== i.expectedName) {
          throw new StatusError(`button label changed ("${p.name}" vs "${i.expectedName}"); press aborted`, 409, 'changed');
        }
        await this.input(id, (s) => s.click(p.x, p.y));
        this.o.log('info', `browser._pressVerified: ${p.tag}`);
        return this.settle(id);
      }
      case 'browser._typeCard': {
        const id = await this.tab(i.tabId);
        this.notBusy();
        const info = await this.info(id);
        if (typeof i.expectedUrl === 'string' && info.url !== i.expectedUrl) {
          throw new StatusError('page URL changed since card-fill approval; fill aborted', 409, 'changed');
        }
        const pan = typeof i.pan === 'string' ? i.pan : '';
        const exp = typeof i.exp === 'string' ? i.exp : '';
        const cvv = typeof i.cvv === 'string' ? i.cvv : '';
        if (!pan || !exp || !cvv) throw new StatusError('card fields are incomplete', 400);
        const filled: ('pan' | 'exp' | 'cvv')[] = [];
        if (typeof i.panRef === 'string') {
          const pp = await this.point(id, i.panRef);
          await this.input(id, async (s) => {
            await s.click(pp.x, pp.y);
            await sleep(150);
            await s.keys(['ctrl+a']);
            await s.type(pan, 35);
          });
          filled.push('pan');
          if (typeof i.expRef === 'string') {
            const ep = await this.point(id, i.expRef);
            await this.input(id, async (s) => {
              await s.click(ep.x, ep.y);
              await sleep(150);
              await s.keys(['ctrl+a']);
              await s.type(exp, 35);
            });
          } else {
            await this.input(id, async (s) => {
              await s.keys(['Tab']);
              await sleep(120);
              await s.type(exp, 35);
            });
          }
          filled.push('exp');
          if (typeof i.cvvRef === 'string') {
            const cp = await this.point(id, i.cvvRef);
            await this.input(id, async (s) => {
              await s.click(cp.x, cp.y);
              await sleep(150);
              await s.keys(['ctrl+a']);
              await s.type(cvv, 35);
            });
          } else {
            await this.input(id, async (s) => {
              await s.keys(['Tab']);
              await sleep(120);
              await s.type(cvv, 35);
            });
          }
          filled.push('cvv');
        } else {
          if (typeof i.focusRef === 'string') {
            const fp = await this.point(id, i.focusRef);
            await this.input(id, async (s) => {
              await s.click(fp.x, fp.y);
              await sleep(150);
            });
          } else if (i.focusFrame === true) {
            await this.front(id);
            const fp = await this.call<{ x?: number; y?: number; error?: string }>(id, 'paymentFramePoint');
            if (fp.error || typeof fp.x !== 'number' || typeof fp.y !== 'number') {
              throw new StatusError(fp.error ?? 'no visible payment iframe found', 404);
            }
            await this.input(id, async (s) => {
              await s.click(fp.x!, fp.y!);
              await sleep(150);
            });
          }
          await this.input(id, async (s) => {
            await s.type(pan, 35);
            await sleep(100);
            await s.keys(['Tab']);
            await sleep(120);
            await s.type(exp, 35);
            await sleep(100);
            await s.keys(['Tab']);
            await sleep(120);
            await s.type(cvv, 35);
          });
          filled.push('pan', 'exp', 'cvv');
        }
        // Never log PAN, expiry, CVV, or field lengths.
        this.o.log('info', `browser._typeCard: filled ${filled.length} card fields`);
        const after = await this.after(id);
        return { ...after, filled };
      }
      case 'browser._typeSecret': {
        const id = await this.tab(i.tabId);
        this.notBusy();
        const info = await this.info(id);
        if (typeof i.expectedUrl === 'string' && info.url !== i.expectedUrl) {
          throw new StatusError('page URL changed since approval; fill aborted', 409, 'changed');
        }
        const value = typeof i.value === 'string' ? i.value : '';
        if (!value || value.length > 64 || !/^[\x20-\x7e]+$/.test(value)) {
          throw new StatusError('secret value must be 1 to 64 printable ASCII characters', 400);
        }
        const target = typeof i.ref === 'string' ? await this.point(id, i.ref) : null;
        if (target?.guarded) {
          throw new StatusError(`"${target.name || target.tag}" is guarded; refusing to click it`, 403, 'guarded');
        }
        const submit = typeof i.submitRef === 'string' ? await this.point(id, i.submitRef) : null;
        if (submit?.guarded) {
          throw new StatusError(`"${submit.name || submit.tag}" is guarded; use browser.confirmPress`, 403, 'guarded');
        }
        if (target && typeof i.ref === 'string') {
          await this.focusRef(id, i.ref, target);
        }
        await this.input(id, async (s) => {
          if (i.clear) {
            await s.keys(['ctrl+a', 'BackSpace']);
            await sleep(80);
          }
          await s.type(value, 35);
          if (submit) {
            await sleep(120);
            await s.click(submit.x, submit.y);
          } else if (i.enter === true) {
            await sleep(120);
            await s.keys(['Return']);
          }
        });
        // Never log the typed secret or its length.
        this.o.log('info', 'browser._typeSecret: filled secret field');
        return submit || i.enter === true ? this.settle(id) : this.after(id);
      }
    }
    throw new StatusError(`no browser operation "${cmd.t}"`, 400);
  }

  // ---------------------------------------------------------------- parts
  /** The tab a call means: the one named, which must be ours, or our newest still open. */
  private async tab(tabId: unknown): Promise<number> {
    if (tabId !== undefined && tabId !== null) {
      if (!Number.isInteger(tabId) || !this.own.has(tabId as number)) throw new StatusError(`tab ${tabId} is not one this interface opened`, 403, 'refused');
      const ok = await this.info(tabId as number).catch(() => null);
      if (!ok) {
        this.own.delete(tabId as number);
        throw new StatusError(`tab ${tabId} is closed`, 404);
      }
      this.own.set(tabId as number, Date.now());
      return tabId as number;
    }
    for (const id of [...this.own.keys()].reverse()) {
      if (await this.info(id).catch(() => null)) {
        this.own.set(id, Date.now());
        return id;
      }
      this.own.delete(id);
    }
    throw new StatusError('no tab of this interface is open: browser.open one', 404);
  }

  private info(tabId: number) {
    return this.o.host.bridge.request<{ tabId: number; url: string; title: string; active: boolean; status: string }>({ kind: 'tab.info', tabId }, 10_000);
  }
  private front(tabId: number) {
    return this.o.host.bridge.request({ kind: 'tab.front', tabId }, 10_000);
  }
  private call<T>(tabId: number, fn: string, args: unknown[] = []): Promise<T> {
    return this.o.host.bridge.request<T>({ kind: 'page.call', tabId, fn, args }, 30_000).catch((e) => {
      throw new StatusError(`the page can't be read (${String((e as Error).message ?? e).slice(0, 160)}): is it still on the account's site?`, 409);
    });
  }

  private notBusy() {
    const why = this.o.busy?.();
    if (why) throw new StatusError(`the account's browser is busy: ${why}; try again when it is done`, 409, 'busy');
  }

  private allowed(url: unknown): string {
    if (typeof url !== 'string' || !url) throw new StatusError('url is required', 400);
    let u: URL;
    try {
      u = new URL(url);
    } catch {
      throw new StatusError(`not a URL: ${url.slice(0, 100)}`, 400);
    }
    const ext = this.o.host.sandbox?.extensionDir;
    const patterns: string[] = ext ? (JSON.parse(readFileSync(join(ext, 'manifest.json'), 'utf8')).host_permissions ?? []) : [];
    if (!patterns.map(matchPattern).some((r) => r?.test(u.href)))
      throw new StatusError(`${u.origin} is not this account's site (${patterns.join(', ') || 'none'})`, 403, 'refused');
    return u.href;
  }

  private async point(tabId: number, ref: unknown): Promise<Point> {
    if (typeof ref !== 'string' || !/^e\d+$/.test(ref)) throw new StatusError('ref is one browser.read gave (e1, e2…)', 400);
    await this.front(tabId);
    const p = await this.call<Point>(tabId, 'point', [ref, GUARD]);
    if (p.error) throw new StatusError(p.error, 404);
    await sleep(120);
    return p;
  }

  /**
   * Click a ref and verify focus actually landed on it. If a browser autofill popup or overlay intercepted the click,
   * press Escape to dismiss it and click once more; refuse to type if the target still did not receive focus.
   */
  private async focusRef(tabId: number, ref: unknown, precomputed?: Point): Promise<Point> {
    let p = precomputed ?? (await this.point(tabId, ref));
    await this.input(tabId, async (s) => {
      await s.click(p.x, p.y);
      await sleep(180);
    });
    if (await this.call<boolean>(tabId, 'isFocused', [ref])) return p;
    this.o.log('debug', `browser: ${String(ref)} did not receive focus after click; pressing Escape and retrying`);
    await this.input(tabId, async (s) => {
      await s.keys(['Escape']);
      await sleep(120);
    });
    p = await this.point(tabId, ref);
    await this.input(tabId, async (s) => {
      await s.click(p.x, p.y);
      await sleep(180);
    });
    if (await this.call<boolean>(tabId, 'isFocused', [ref])) return p;
    throw new StatusError(`could not focus ${String(ref)} (${p.name || p.tag}) before typing; another overlay or field kept focus`, 409, 'focus');
  }

  /** Keys, unless Enter or space would press a guarded button that has the focus (only browser.press may). */
  private async keys(tabId: number, keys: string, as: string) {
    const list = keys.split(/\s+/).filter(Boolean);
    if (!list.length) throw new StatusError('keys is required', 400);
    if (as !== 'browser.press' && list.some((k) => /^(Return|KP_Enter|space)$/i.test(k.split('+').pop()!))) {
      await this.front(tabId);
      const f = await this.call<{ guarded: boolean; name: string }>(tabId, 'focused', [GUARD]);
      if (f.guarded) throw new StatusError(`the focus is on "${f.name}", which looks like it buys, pays, sends or deletes: only browser.press presses it`, 403, 'guarded');
    }
    await this.input(tabId, (s) => s.keys(list, 60));
  }

  /** The account's screen, for input and pictures (screen.ts). */
  private screenOf(): ScreenInput {
    const s = this.o.host.sandbox?.screen;
    if (!s) throw new StatusError('no display', 503, 'unavailable');
    return s;
  }

  /** Real input on the account's display, with the tab in front first. */
  private async input(tabId: number, act: (s: ScreenInput) => Promise<void>) {
    const s = this.screenOf();
    await this.front(tabId);
    try {
      await act(s);
    } catch (e) {
      if (e instanceof StatusError) throw e;
      const msg = String((e as Error).message ?? e);
      throw new StatusError(msg.startsWith('input failed') || msg.startsWith('typing failed') ? msg.slice(0, 240) : `input failed: ${msg.slice(0, 200)}`, /no key|no modifier/.test(msg) ? 400 : 500);
    }
  }

  /** A PNG of the whole display, as the live view shows it (Chromium won't capture a tab for a site-only extension). */
  private async screen(): Promise<Buffer> {
    try {
      return await this.screenOf().screenshot();
    } catch (e) {
      if (e instanceof StatusError) throw e;
      throw new StatusError(String((e as Error).message ?? e).slice(0, 240), 500);
    }
  }

  /** After input: wait for a load it started, then say where the tab is. */
  private async settle(tabId: number): Promise<After> {
    const end = Date.now() + LOAD_MS;
    await sleep(SETTLE_MS);
    for (;;) {
      const t = await this.info(tabId).catch(() => null);
      if (!t) throw new StatusError('the tab closed', 404);
      if (t.status !== 'loading' || Date.now() > end) break;
      await sleep(250);
    }
    await sleep(300);
    return this.after(tabId, 'navigation');
  }

  private async after(tabId: number, mode: 'navigation' | 'probe' | 'input' = 'input'): Promise<After> {
    const inspect = async () => {
      const result = await this.call<string | null | undefined>(tabId, 'challenge');
      if (result === undefined) throw new StatusError('the page changed during inspection', 409);
      return result;
    };
    // A completed write can land outside the extension's permissions. Keep returning its tab metadata,
    // but never let a failed inspection tell waitClear that a checkpoint has cleared.
    let challenge = mode === 'probe' ? await inspect() : await inspect().catch(() => null);
    if (mode === 'navigation' && challenge === 'a security check in progress') {
      await this.o.host.bridge.request({ kind: 'tab.waitForCheck', tabId, timeout: CHECK_WAIT_MS }, CHECK_WAIT_MS + 2000);
      // Re-read both the challenge and tab metadata after a possible document replacement.
      challenge = await inspect().catch(() => 'a security check in progress');
    }
    const t = await this.info(tabId);
    if (challenge) this.o.log('warn', `browser: the page asks for ${challenge}; that is the owner's to clear in the live view`);
    return { tabId, url: t.url, title: t.title, challenge };
  }

  private async reap() {
    const now = Date.now();
    for (const [id, at] of [...this.own]) {
      if (this.o.privateTab?.() === id || now - at < IDLE_MS) continue;
      this.own.delete(id);
      await this.o.host.close(id).catch(() => {});
      this.o.log('info', 'browser: closed a tab left idle');
    }
  }
}

function clamp(v: unknown, lo: number, hi: number, dflt: number): number {
  return Number.isInteger(v) ? Math.max(lo, Math.min(hi, v as number)) : dflt;
}
function host_(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return '?';
  }
}
