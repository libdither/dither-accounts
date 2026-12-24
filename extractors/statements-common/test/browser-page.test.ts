import { describe, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BrowserOps } from '../src/browser-ops.ts';
import type { BrowserHost } from '../src/tabs.ts';

const BROWSER_JS = readFileSync(join(import.meta.dir, '../extension/browser.js'), 'utf8');

interface FakeStyle {
  display?: string;
  visibility?: string;
  opacity?: string;
  cursor?: string;
  pointerEvents?: string;
  overflow?: string;
  clipPath?: string;
  clip?: string;
}

class FakeEl {
  tagName: string;
  attrs: Record<string, string>;
  style: FakeStyle;
  rect: { left: number; top: number; width: number; height: number; right: number; bottom: number };
  children: FakeEl[] = [];
  parentElement: FakeEl | null = null;
  shadowRoot: { firstElementChild: FakeEl | null; querySelectorAll: (s: string) => FakeEl[]; activeElement: FakeEl | null; elementFromPoint: (x: number, y: number) => FakeEl | null } | null = null;
  innerText: string;
  value?: string;
  type?: string;
  checked?: boolean;
  disabled?: boolean;
  href?: string;
  control?: FakeEl;
  labels?: FakeEl[];
  isContentEditable = false;
  isConnected = true;

  constructor(
    tag: string,
    opts: {
      attrs?: Record<string, string>;
      style?: FakeStyle;
      rect?: { left: number; top: number; width: number; height: number };
      text?: string;
      value?: string;
      type?: string;
      checked?: boolean;
      disabled?: boolean;
      href?: string;
      control?: FakeEl;
      children?: FakeEl[];
    } = {},
  ) {
    this.tagName = tag.toUpperCase();
    this.attrs = { ...(opts.attrs ?? {}) };
    if (opts.href) this.attrs.href = opts.href;
    if (opts.type) this.attrs.type = opts.type;
    this.style = opts.style ?? {};
    const r = opts.rect ?? { left: 10, top: 10, width: 120, height: 40 };
    this.rect = { ...r, right: r.left + r.width, bottom: r.top + r.height };
    this.innerText = opts.text ?? '';
    this.value = opts.value;
    this.type = opts.type;
    this.checked = opts.checked;
    this.disabled = opts.disabled;
    this.href = opts.href;
    this.control = opts.control;
    for (const c of opts.children ?? []) this.append(c);
  }

  append(child: FakeEl) {
    child.parentElement = this;
    this.children.push(child);
    return this;
  }

  get firstElementChild(): FakeEl | null {
    return this.children[0] ?? null;
  }

  get nextElementSibling(): FakeEl | null {
    if (!this.parentElement) return null;
    const idx = this.parentElement.children.indexOf(this);
    return idx >= 0 ? (this.parentElement.children[idx + 1] ?? null) : null;
  }

  getAttribute(k: string): string | null {
    return k in this.attrs ? this.attrs[k]! : null;
  }

  hasAttribute(k: string): boolean {
    return k in this.attrs;
  }

  getBoundingClientRect() {
    return this.rect;
  }

  scrollIntoView() {}

  contains(other: FakeEl | null): boolean {
    let cur = other;
    while (cur) {
      if (cur === this) return true;
      cur = cur.parentElement;
    }
    return false;
  }

  matches(sel: string): boolean {
    return sel.split(',').some((part) => matchOne(this, part.trim()));
  }

  querySelectorAll(sel: string): FakeEl[] {
    const out: FakeEl[] = [];
    const visit = (node: FakeEl) => {
      for (const c of node.children) {
        if (sel === '*' || c.matches(sel)) out.push(c);
        visit(c);
      }
    };
    visit(this);
    return out;
  }

  querySelector(sel: string): FakeEl | null {
    return this.querySelectorAll(sel)[0] ?? null;
  }
}

function matchOne(el: FakeEl, s: string): boolean {
  const tag = el.tagName.toLowerCase();
  if (s === '*') return true;
  if (s === 'a[href]') return tag === 'a' && el.hasAttribute('href');
  if (s === 'a') return tag === 'a';
  if (s === 'button' || s === 'select' || s === 'textarea' || s === 'summary') return tag === s;
  if (s === 'input:not([type=hidden])') return tag === 'input' && (el.getAttribute('type') ?? 'text').toLowerCase() !== 'hidden';
  if (s.startsWith('[role=')) return el.getAttribute('role') === s.slice(6, -1);
  if (s === '[contenteditable=""]' || s === '[contenteditable=true]') return el.isContentEditable;
  if (s === '[onclick]') return el.hasAttribute('onclick');
  if (s === '[ng-click]') return el.hasAttribute('ng-click');
  if (s === '[tabindex]:not([tabindex="-1"])') return el.hasAttribute('tabindex') && el.getAttribute('tabindex') !== '-1';
  return false;
}

function loadBrowserPage(body: FakeEl, opts: { activeElement?: FakeEl | null } = {}) {
  const document = {
    body,
    title: 'Verify — ACME',
    activeElement: opts.activeElement ?? body,
    querySelectorAll: (sel: string) => body.querySelectorAll(sel),
    querySelector: (sel: string) => body.querySelector(sel),
    getElementById: () => null,
    elementFromPoint: () => null,
  };
  const getComputedStyle = (el: FakeEl): Required<FakeStyle> => ({
    display: el.style.display ?? 'block',
    visibility: el.style.visibility ?? 'visible',
    opacity: el.style.opacity ?? '1',
    cursor: el.style.cursor ?? (el.parentElement ? getComputedStyle(el.parentElement).cursor : 'auto'),
    pointerEvents: el.style.pointerEvents ?? 'auto',
    overflow: el.style.overflow ?? 'visible',
    clipPath: el.style.clipPath ?? 'none',
    clip: el.style.clip ?? 'auto',
  });
  let changed: (() => void) | undefined;
  class Observer {
    constructor(private callback: () => void) {}
    observe() { changed = this.callback; }
    disconnect() { changed = undefined; }
  }
  const fn = new Function(
    'MutationObserver',
    'EXTRA',
    'document',
    'getComputedStyle',
    'location',
    'innerWidth',
    'innerHeight',
    'outerWidth',
    'outerHeight',
    'screenX',
    'screenY',
    `${BROWSER_JS}\nreturn BROWSER_PAGE;`,
  );
  return {
    document,
    changed: () => changed,
    page: fn(Observer, {}, document, getComputedStyle, { href: 'https://accounts.acme.example/verify', pathname: '/verify' }, 1280, 800, 1280, 880, 0, 0),
  };
}

describe('browser checkpoints', () => {
  test('recognizes full-page checks using independent signals, not generic loading pages or help text', () => {
    const body = new FakeEl('body', { text: 'Performing security verification' });
    const { document, page } = loadBrowserPage(body);
    expect(page.challenge()).toBeNull();
    document.title = 'Just a moment…';
    expect(page.challenge()).toBe('a security check in progress');
    body.innerText = 'Loading your account';
    expect(page.challenge()).toBeNull();
    document.title = 'Account';
    body.innerText = 'Checking that you are not a robot';
    expect(page.challenge()).toBeNull();
    body.innerText = 'Performing security verification\nThis service protects against malicious bots.';
    expect(page.challenge()).toBe('a security check in progress');
    body.innerText = 'Learn about malicious bots in our help center.';
    expect(page.challenge()).toBeNull();
    document.title = 'Security Check';
    body.innerText = 'Checking that you are not a robot';
    expect(page.challenge()).toBe('a security check in progress');
  });

  test('returns interactive prompts immediately and observes a passive page only until its state changes', async () => {
    const body = new FakeEl('body', { text: 'Checking your browser' });
    const { document, page, changed } = loadBrowserPage(body);
    document.title = 'Please wait...';
    const form = page.challenge(5000);
    expect(changed()).toBeDefined();
    body.innerText = 'Sign in';
    changed()!();
    expect(await form).toBeNull();
    expect(changed()).toBeUndefined();

    body.innerText = 'Checking your browser';
    const prompt = page.challenge(5000);
    body.innerText += '\nEnter the verification code';
    changed()!();
    expect(await prompt).toBe('Enter the verification code');
    expect(changed()).toBeUndefined();
    expect(page.challenge(5000)).toBe('Enter the verification code');
    expect(changed()).toBeUndefined();
  });

  test('open reports the destination after a redirect and an unreadable probe cannot clear a checkpoint', async () => {
    const extensionDir = mkdtempSync(join(tmpdir(), 'browser-check-'));
    writeFileSync(join(extensionDir, 'manifest.json'), JSON.stringify({ host_permissions: ['https://example.com/*'] }));
    const tab = { tabId: 7, url: 'https://example.com/start', title: 'Please wait' };
    let state: string | null | undefined = 'a security check in progress';
    const host = {
      attached: true,
      sandbox: { extensionDir },
      open: async () => tab,
      bridge: {
        async request(cmd: { kind: string; tabId: number; fn?: string }) {
          expect(cmd.tabId).toBe(tab.tabId);
          if (cmd.kind === 'tab.front' || cmd.kind === 'tab.info') return { ...tab };
          if (cmd.kind === 'page.call' && cmd.fn === 'challenge') return state;
          if (cmd.kind !== 'tab.waitForCheck') throw new Error(cmd.kind);
          tab.title = 'Sign in';
          tab.url = 'https://example.com/signin';
          state = null;
        },
      },
    };
    const ops = new BrowserOps({ host: host as unknown as BrowserHost, log: () => {} });
    try {
      expect(await ops.handle({ t: 'browser.open', url: tab.url })).toEqual({
        tabId: 7, title: 'Sign in', url: 'https://example.com/signin', challenge: null,
      });
      state = undefined;
      await expect(ops.handle({ t: 'browser._challenge', tabId: 7 })!).rejects.toThrow(/changed during inspection/);
    } finally {
      ops.stop();
      rmSync(extensionDir, { recursive: true, force: true });
    }
  });

  test('only a top-frame load in the waiting tab settles a redirect, and removes the listener', async () => {
    type Load = { tabId: number; frameId: number };
    let loaded: ((event: Load) => void) | undefined;
    const onDOMContentLoaded = {
      addListener(fn: typeof loaded) { loaded = fn; },
      removeListener(fn: typeof loaded) { expect(fn).toBe(loaded); loaded = undefined; },
    };
    const extra = new Function('EXTRA', 'chrome', `${BROWSER_JS}\nreturn EXTRA;`)({}, { webNavigation: { onDOMContentLoaded } });
    extra['page.call'] = () => new Promise(() => {});
    const wait = extra['tab.waitForCheck']({ tabId: 7, timeout: 5000 });
    loaded!({ tabId: 8, frameId: 0 });
    loaded!({ tabId: 7, frameId: 3 });
    await Promise.resolve();
    expect(loaded).toBeDefined();
    loaded!({ tabId: 7, frameId: 0 });
    await wait;
    expect(loaded).toBeUndefined();
  });
});

const GUARD_SRC = '\\b(buy|pay|delete|remove|submit\\s+order)\\b';

describe('BROWSER_PAGE general-purpose clickable detection and focus checks', () => {
  test('emits pointer-cursor tile roots once without duplicating nested children, and guards destructive tiles', () => {
    const ccTile = new FakeEl('div', {
      style: { cursor: 'pointer' },
      text: 'Credit card',
      rect: { left: 100, top: 200, width: 180, height: 140 },
      children: [
        new FakeEl('div', { text: '', rect: { left: 140, top: 220, width: 48, height: 32 } }),
        new FakeEl('span', { text: 'Credit card', rect: { left: 120, top: 300, width: 140, height: 24 } }),
      ],
    });
    const docTile = new FakeEl('div', {
      style: { cursor: 'pointer' },
      text: 'Document',
      rect: { left: 300, top: 200, width: 180, height: 140 },
      children: [new FakeEl('span', { text: 'Document', rect: { left: 320, top: 300, width: 140, height: 24 } })],
    });
    const dangerTile = new FakeEl('div', {
      style: { cursor: 'pointer' },
      text: 'Delete account',
      rect: { left: 100, top: 380, width: 180, height: 48 },
    });
    // Structural / oversized container with cursor:pointer must not swallow its clickable children.
    const wrapper = new FakeEl('section', {
      style: { cursor: 'pointer' },
      text: 'Credit card Document Delete account',
      rect: { left: 0, top: 0, width: 1200, height: 700 },
      children: [ccTile, docTile, dangerTile],
    });
    const body = new FakeEl('body', { text: 'Choose method', children: [wrapper] });

    const { page } = loadBrowserPage(body);
    const res = page.read(20_000, 300, GUARD_SRC);

    expect(res.elements.map((e: any) => ({ role: e.role, name: e.name, guarded: e.guarded }))).toEqual([
      { role: 'button', name: 'Credit card', guarded: undefined },
      { role: 'button', name: 'Document', guarded: undefined },
      { role: 'button', name: 'Delete account', guarded: true },
    ]);
  });

  test('exposes visible labels for sr-only radio controls, anchors without href, and skips wrapper divs around real buttons', () => {
    const hiddenRadio = new FakeEl('input', {
      type: 'radio',
      checked: false,
      style: { overflow: 'hidden', clipPath: 'inset(50%)' },
      rect: { left: 10, top: 10, width: 1, height: 1 },
    });
    const radioLabel = new FakeEl('label', {
      text: 'Express shipping',
      control: hiddenRadio,
      rect: { left: 20, top: 20, width: 200, height: 50 },
      children: [hiddenRadio],
    });
    const spaAnchor = new FakeEl('a', {
      text: 'Switch method',
      rect: { left: 20, top: 90, width: 120, height: 24 },
    });
    const realBtn = new FakeEl('button', {
      text: 'Continue',
      rect: { left: 20, top: 140, width: 100, height: 36 },
    });
    const cardWithRealBtn = new FakeEl('div', {
      style: { cursor: 'pointer' },
      text: 'Plan card Continue',
      rect: { left: 10, top: 130, width: 300, height: 100 },
      children: [realBtn],
    });
    const body = new FakeEl('body', { children: [radioLabel, spaAnchor, cardWithRealBtn] });

    const { page } = loadBrowserPage(body);
    const res = page.read(20_000, 300, GUARD_SRC);

    expect(res.elements.map((e: any) => ({ role: e.role, name: e.name, value: e.value }))).toEqual([
      { role: 'radio', name: 'Express shipping', value: 'false' },
      { role: 'link', name: 'Switch method', value: undefined },
      { role: 'button', name: 'Continue', value: undefined },
    ]);
  });

  test('isFocused and focused detect focus on target ref, shadow DOM, and guarded clickable divs', () => {
    const input = new FakeEl('input', { type: 'password', attrs: { 'aria-label': 'Password' } });
    const dangerDiv = new FakeEl('div', { style: { cursor: 'pointer' }, attrs: { tabindex: '0' }, text: 'Delete workspace' });
    const body = new FakeEl('body', { children: [input, dangerDiv] });

    const { document, page } = loadBrowserPage(body, { activeElement: body });
    const res = page.read(20_000, 300, GUARD_SRC);
    const pwRef = res.elements.find((e: any) => e.name === 'Password').ref;

    expect(page.isFocused(pwRef)).toBe(false);
    document.activeElement = input;
    expect(page.isFocused(pwRef)).toBe(true);

    document.activeElement = dangerDiv;
    expect(page.focused(GUARD_SRC)).toEqual({ guarded: true, name: 'Delete workspace' });
  });
});
