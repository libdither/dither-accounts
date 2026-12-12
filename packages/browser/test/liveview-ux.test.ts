/**
 * End-to-end LiveView UX test: drives the real built manager web page's LiveView (packages/manager/web/src/ui/LiveView.tsx)
 * in a headless Chromium against real browser sandboxes on kasmvnc, tigervnc and wayland, through a real manager's
 * /api/liveview/:id WebSocket bridge.
 *
 * Covers:
 * - Menu stability: native <select> with human click jitter, right-click context menu followed by a second <select>,
 *   blur-sensitive JS dropdowns (no spurious window blur), Actual Size mode (natively scrollable without dragViewport
 *   click hijacking), and no `#noVNC_mouse_capture_elem` DOM overlay injection.
 * - Scroll fidelity: smooth trackpad micro-deltas (10 x 12 px = 120 px → 1 detent, not 2x overshoot) and fast flicks
 *   (300 px → 3 detents, not clamped to 1).
 * - Real Ctrl+V over a delayed link, a masked send followed by a normal paste, Shift+Insert to read the remote
 *   clipboard after the clear deadline, and a remote copy back to the viewer's browser clipboard.
 *
 * Skips when pinned Chromium or a backend's binaries are unavailable (fails instead when DITHER_TESTS_NEED_ALL=1).
 * Set DITHER_LIVEVIEW_SHOTS=<dir> to save screenshots of the LiveView UI (invented data only).
 */
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createManager, kindOf, type Manager } from '@dither-accounts/manager';
import type { DisplayBackend } from '@dither-accounts/spec/display';
import fakeManifest from '../../../extractors/fake/manifest.ts';
import { newToken } from '../../manager/src/db.ts';
import { launch, type Page } from '../../../scripts/browser.ts';
import { hasBackend, why } from '../../../test/needs.ts';
import { preparedBin } from '../src/bins.ts';
import { pickFreeDisplay } from '../src/display.ts';
import { CHROMIUM, Sandbox } from '../src/sandbox.ts';

setDefaultTimeout(120_000);

const ROOT = resolve(import.meta.dir, '../../..');
const chromium = process.env.CHROMIUM_BIN || preparedBin(CHROMIUM);
const hasChromium = why('Chromium from the pinned nixpkgs (bun scripts/prepare-bins.ts, then DITHER_BINS)', !!chromium);
const BACKENDS: DisplayBackend[] = hasChromium
  ? (['kasmvnc', 'tigervnc', 'wayland'] as const).filter((b) => why(`${b}'s display server`, hasBackend(b)))
  : [];
const SHOTS = process.env.DITHER_LIVEVIEW_SHOTS;

const PROBE_HTML = `<!doctype html>
<html><body style="margin:0;height:2600px;background:#f8fafc;font-family:sans-serif;color:#111">
  <select id="sel1" style="position:absolute;left:40px;top:40px;width:200px;height:40px;font-size:16px">
    <option value="one">One</option>
    <option value="two">Two</option>
    <option value="three">Three</option>
  </select>
  <select id="sel2" style="position:absolute;left:280px;top:40px;width:200px;height:40px;font-size:16px">
    <option value="red">Red</option>
    <option value="green">Green</option>
    <option value="blue">Blue</option>
  </select>
  <button id="mbtn" style="position:absolute;left:520px;top:40px;width:160px;height:40px;font-size:15px">Open Menu</button>
  <div id="menu" style="display:none;position:absolute;left:520px;top:86px;width:160px;background:#fff;border:1px solid #444;box-shadow:0 4px 12px rgba(0,0,0,.15)">
    <button id="mitem1" style="display:block;width:100%;height:36px;text-align:left;padding:0 10px">Action One</button>
    <button id="mitem2" style="display:block;width:100%;height:36px;text-align:left;padding:0 10px">Action Two</button>
  </div>
  <input id="field" style="position:absolute;left:40px;top:140px;width:440px;height:40px;font-size:16px" placeholder="Paste target">
  <span id="copySrc" style="position:absolute;left:40px;top:210px;font-size:16px">from-sandbox € é 😀</span>
  <div id="rclickZone" style="position:absolute;left:760px;top:40px;width:200px;height:120px;background:#e2e8f0;padding:12px">Right-click area</div>
  <script>
    const say = (o) => fetch('/report', { method: 'POST', body: JSON.stringify({ t: Math.round(performance.now()), hasFocus: document.hasFocus(), ...o }) });
    const sel1 = document.getElementById('sel1');
    const sel2 = document.getElementById('sel2');
    const mbtn = document.getElementById('mbtn');
    const menu = document.getElementById('menu');
    const field = document.getElementById('field');

    for (const el of [sel1, sel2]) {
      el.addEventListener('change', () => say({ ev: el.id + ':change', val: el.value }));
      el.addEventListener('mousedown', () => say({ ev: el.id + ':mousedown', val: el.value }));
    }
    mbtn.addEventListener('click', (e) => {
      e.stopPropagation();
      menu.style.display = 'block';
      say({ ev: 'menu:open' });
    });
    window.addEventListener('blur', () => {
      if (menu.style.display === 'block') {
        menu.style.display = 'none';
        say({ ev: 'menu:closed-by-blur' });
      }
      say({ ev: 'win:blur' });
    });
    document.addEventListener('mousedown', (e) => {
      if (menu.style.display === 'block' && !menu.contains(e.target) && e.target !== mbtn) {
        menu.style.display = 'none';
        say({ ev: 'menu:closed-outside' });
      }
    });
    document.getElementById('mitem1').addEventListener('click', () => {
      menu.style.display = 'none';
      say({ ev: 'menu:item1' });
    });
    field.addEventListener('paste', (e) => say({ ev: 'paste', text: e.clipboardData.getData('text/plain') }));
    field.addEventListener('keydown', (e) => {
      if (e.code === 'F2') {
        const r = document.createRange();
        r.selectNodeContents(document.getElementById('copySrc'));
        const s = getSelection();
        s.removeAllRanges();
        s.addRange(r);
        say({ ev: 'copied', ok: document.execCommand('copy') });
        field.focus();
      }
    });
    let wheelEvents = [];
    let wt;
    window.addEventListener('wheel', (e) => {
      wheelEvents.push(Math.round(e.deltaY));
      clearTimeout(wt);
      wt = setTimeout(() => {
        say({ ev: 'wheel-batch', count: wheelEvents.length, deltas: wheelEvents, scrollY: Math.round(window.scrollY) });
        wheelEvents = [];
      }, 250);
    });
    document.getElementById('rclickZone').addEventListener('contextmenu', () => say({ ev: 'ctx:open' }));
    // As in the other sandbox click tests, measure after Chromium has shown and sized its window.
    new PerformanceObserver((list, obs) => {
      if (!list.getEntries().some((e) => e.name === 'first-contentful-paint')) return;
      obs.disconnect();
      requestAnimationFrame(() => requestAnimationFrame(() => say({ ev: 'page', w: innerWidth, h: innerHeight })));
    }).observe({ type: 'paint', buffered: true });
  </script>
</body></html>`;

let root = '';
let dist = '';
let m: Manager | null = null;
let probeServer: ReturnType<typeof Bun.serve> | null = null;
let browser: Awaited<ReturnType<typeof launch>> | null = null;
let p: Page;
const reports: any[] = [];
const ID = 'acc-liveview-ann';

const until = async (what: string, ok: () => boolean | Promise<boolean>, ms = 15_000) => {
  const end = Date.now() + ms;
  while (!(await ok())) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await Bun.sleep(50);
  }
};

beforeAll(async () => {
  if (!BACKENDS.length) return;
  root = mkdtempSync(join(tmpdir(), 'dacc-liveview-ux-'));
  process.env.DITHER_DISPLAY_CLAIMS = join(root, 'claims');
  mkdirSync(process.env.DITHER_DISPLAY_CLAIMS, { recursive: true });
  dist = join(root, 'dist');
  const built = Bun.spawnSync(['bunx', '--bun', 'vite', 'build', '--outDir', dist, '--emptyOutDir'], {
    cwd: join(ROOT, 'packages/manager/web'),
    stdout: 'ignore',
    stderr: 'pipe',
  });
  if (built.exitCode !== 0) throw new Error(`web build failed: ${built.stderr.toString().slice(-400)}`);

  probeServer = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    async fetch(req) {
      const u = new URL(req.url);
      if (u.pathname === '/report') {
        reports.push(await req.json());
        return new Response('ok');
      }
      return new Response(PROBE_HTML, { headers: { 'content-type': 'text/html; charset=utf-8' } });
    },
  });

  const fake = kindOf(fakeManifest, join(ROOT, 'extractors/fake'));
  m = await createManager({
    openPage: true,
    dataDir: join(root, 'data'),
    port: 0,
    webDist: dist,
    kinds: new Map([['fake', fake]]),
    launch: 'child',
    startAccounts: false,
    backendCheck: () => ({ availability: 'ready', why: null }),
  });
  const accDir = join(root, 'data', 'accounts', ID);
  mkdirSync(accDir, { recursive: true, mode: 0o700 });
  m.store.run(
    'INSERT INTO account (id, kind, label, config, token, dir, enabled, created_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, 1, NULL, ?, ?)',
    ID,
    'fake',
    'Demo Browser',
    JSON.stringify({ self: { displayName: 'Ann Lee', handle: 'ann-lee' } }),
    newToken(),
    accDir,
    Date.now(),
    Date.now(),
  );

  browser = await launch({ bin: chromium! });
  p = browser.page;
  await p.send('Browser.grantPermissions', {
    origin: new URL(m.url).origin,
    permissions: ['clipboardReadWrite', 'clipboardSanitizedWrite'],
  });
  await p.size(1280, 900);
});

afterAll(async () => {
  await browser?.close();
  await m?.stop();
  probeServer?.stop(true);
  if (root) rmSync(root, { recursive: true, force: true });
});

for (const backend of BACKENDS) {
  describe(`LiveView UX on ${backend}`, () => {
    test('menus stay open on click, scrolling matches input deltas, and UTF-8 clipboard syncs both ways', async () => {
      reports.length = 0;
      // The UI must see the same backend as the real server behind this fake account's socket.
      m!.store.run("UPDATE account SET config = json_set(config, '$.displayBackend', ?) WHERE id = ?", backend, ID);
      const acc = join(root, `sb-${backend}`);
      const extSrc = join(acc, 'ext');
      mkdirSync(extSrc, { recursive: true });
      writeFileSync(join(extSrc, 'manifest.json'), JSON.stringify({ manifest_version: 3, name: 'probe', version: '1.0.0' }));
      const display = await pickFreeDisplay(undefined, [], backend);
      const sb = new Sandbox({
        accountDir: acc,
        display,
        width: 1280,
        height: 800,
        extensionSrc: extSrc,
        config: {},
        startUrl: `http://127.0.0.1:${probeServer!.port}/`,
        log: () => {},
      });

      try {
        await sb.start();
        await until('sandbox page loaded', () => reports.some((x) => x.ev === 'page'), 30_000);
        const pg = reports.find((x) => x.ev === 'page');
        const top = 800 - pg.h;
        // Advertise the sandbox's VNC socket through the manager router so the real web UI opens LiveView on it.
        m!.router.event(ID, {
          t: 'status',
          status: 'online',
          self: { displayName: 'Ann Lee', handle: 'ann-lee' },
          liveView: { vncSocket: sb.vncSocket, width: 1280, height: 800 },
          layers: [{ name: 'display', state: 'ok', note: `${backend}, live view ready` }],
        });

        // Navigate to a backend-tagged URL and wait for the new document to commit so we never click stale DOM from the
        // previous backend before Page.navigate tears it down.
        await p.send('Page.navigate', { url: `${m!.url}/?backend=${backend}` });
        await p.until(
          `location.search === '?backend=${backend}' && document.readyState === 'complete' && !!document.querySelector('[data-tab="accounts"]')`,
          10_000,
        );
        await p.eval(`document.querySelector('[data-tab="accounts"]').click()`);
        await p.until(`!!document.querySelector('[data-account="${ID}"]')`, 5_000);
        await p.eval(`document.querySelector('[data-account="${ID}"]').click()`);
        await p.until(`!!document.querySelector('[data-open-live]')`, 5_000);
        // Retain just this viewer's socket so the clipboard test can delay replies without slowing the menu checks.
        await p.eval(`(() => {
          const send = WebSocket.prototype.send;
          WebSocket.prototype.send = function(data) {
            if (this.url.includes('/api/liveview/')) {
              window.viewerSocket = this;
              WebSocket.prototype.send = send;
            }
            return send.call(this, data);
          };
          document.querySelector('[data-open-live]').click();
        })()`);
        await p.until(
          `document.querySelector('[data-lv-state]')?.textContent?.trim() === 'connected' && document.querySelector('[data-liveview] canvas')?.width === 1280`,
          15_000,
        );

        const canvasRect = async () =>
          p.eval<{ x: number; y: number; width: number; height: number }>(
            `(() => { const r = document.querySelector('[data-liveview] canvas').getBoundingClientRect(); return { x: r.x, y: r.y, width: r.width, height: r.height }; })()`,
          );
        const toViewer = async (sx: number, sy: number) => {
          const r = await canvasRect();
          return { x: r.x + (sx / 1280) * r.width, y: r.y + (sy / 800) * r.height };
        };
        const clickAt = async (sx: number, sy: number, opts: { button?: 'left' | 'right'; jitter?: number; holdMs?: number } = {}) => {
          const btn = opts.button ?? 'left';
          const mask = btn === 'left' ? 1 : 2;
          const pt = await toViewer(sx, sy);
          await p.send('Input.dispatchMouseEvent', { type: 'mouseMoved', ...pt });
          await Bun.sleep(40);
          await p.send('Input.dispatchMouseEvent', { type: 'mousePressed', ...pt, button: btn, clickCount: 1, buttons: mask });
          if (opts.jitter) {
            await Bun.sleep(25);
            await p.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: pt.x + opts.jitter, y: pt.y + opts.jitter, buttons: mask });
          }
          await Bun.sleep(opts.holdMs ?? 45);
          await p.send('Input.dispatchMouseEvent', {
            type: 'mouseReleased',
            x: pt.x + (opts.jitter ?? 0),
            y: pt.y + (opts.jitter ?? 0),
            button: btn,
            clickCount: 1,
            buttons: 0,
          });
          await Bun.sleep(250);
        };

        // The handshake can finish while the canvas is still blank. Look for text contrast inside
        // the row (away from the border), both in the first frame and in the native popup below it.
        const waitForRow = (left: number, y: number) =>
          p.until(`(() => {
            const ctx = document.querySelector('[data-liveview] canvas').getContext('2d');
            const pixels = ctx.getImageData(${left + 4}, ${top + y - 10}, 80, 20).data;
            const red = pixels.filter((_, i) => i % 4 === 0);
            return Math.max(...red) - Math.min(...red) > 100;
          })()`, 5_000);

        // 1. Native <select> with realistic 3px jitter during click → stays open and selects "Two".
        await waitForRow(40, 60);
        await clickAt(140, top + 60, { jitter: 3, holdMs: 50 });
        await waitForRow(40, 115);
        await clickAt(140, top + 115);
        await until('sel1 changed to two', () => reports.some((x) => x.ev === 'sel1:change' && x.val === 'two'), 5_000);
        // Verify noVNC's legacy full-screen DOM capture overlay was never injected.
        expect(await p.eval<boolean>(`!!document.getElementById('noVNC_mouse_capture_elem')`)).toBe(false);

        // 2. Blur-sensitive JS dropdown menu stays open (no spurious window blur) and clicks Action One.
        await clickAt(600, top + 60);
        await until('js menu opened', () => reports.some((x) => x.ev === 'menu:open'), 5_000);
        await Bun.sleep(200);
        expect(reports.some((x) => x.ev === 'menu:closed-by-blur')).toBe(false);
        await clickAt(600, top + 104);
        await until('js menu item1 clicked', () => reports.some((x) => x.ev === 'menu:item1'), 5_000);

        // 3. Right-click context menu → dismiss safely outside the menu (left side) → immediately open sel2 and pick Green.
        await clickAt(860, top + 90, { button: 'right' });
        await until('context menu opened', () => reports.some((x) => x.ev === 'ctx:open'), 5_000);
        await Bun.sleep(250);
        await clickAt(140, top + 300); // safely outside right-click menu
        await Bun.sleep(250);
        await clickAt(380, top + 60);
        await waitForRow(280, 115);
        await clickAt(380, top + 115);
        await until('sel2 changed to green', () => reports.some((x) => x.ev === 'sel2:change' && x.val === 'green'), 5_000);

        // 4. Switch to Actual Size mode: clicks must NOT be hijacked by dragViewport, and sel1 still picks "Three".
        await p.eval(`document.querySelector('[data-lv-fit]').click()`);
        await Bun.sleep(200);
        await clickAt(140, top + 60);
        await waitForRow(40, 115); // below the select, clear of the input at y=140
        await clickAt(140, top + 140);
        await until('sel1 changed to three in Actual size', () => reports.some((x) => x.ev === 'sel1:change' && x.val === 'three'), 5_000);
        await p.eval(`document.querySelector('[data-lv-fit]').click()`);
        await Bun.sleep(200);

        // 5. Scroll fidelity: prime Chromium's XInput2 scroll valuator baseline at scrollY=0 (KasmVNC exposes XI2
        //    Rel Vert Scroll, whose very first event in a Chromium process initializes the valuator baseline), then
        //    send 10 smooth 12px trackpad events (120px) → 1 detent (~100–130px, not 240px overshoot).
        const wp = await toViewer(600, top + 300);
        await p.send('Input.dispatchMouseEvent', { type: 'mouseWheel', ...wp, deltaX: 0, deltaY: -120 });
        await Bun.sleep(400);
        const batchesBefore = reports.filter((x) => x.ev === 'wheel-batch').length;
        for (let i = 0; i < 10; i++) {
          await p.send('Input.dispatchMouseEvent', { type: 'mouseWheel', ...wp, deltaX: 0, deltaY: 12 });
          await Bun.sleep(16);
        }
        await until('trackpad wheel batch', () => reports.filter((x) => x.ev === 'wheel-batch').length > batchesBefore, 5_000);
        const smoothBatch = reports.filter((x) => x.ev === 'wheel-batch')[batchesBefore];
        const smoothTotal = (smoothBatch.deltas as number[]).reduce((a, b) => a + b, 0);
        expect(smoothTotal).toBeGreaterThanOrEqual(90);
        expect(smoothTotal).toBeLessThanOrEqual(150);
        expect(smoothBatch.scrollY).toBeGreaterThanOrEqual(80);
        expect(smoothBatch.scrollY).toBeLessThanOrEqual(150);

        // Fast flick: single 300px wheel event → 3 detents (~360px total delta, even if Chromium coalesces DOM events; not clamped to 1).
        await Bun.sleep(250); // past WHEEL_IDLE_MS
        const beforeFlick = reports.filter((x) => x.ev === 'wheel-batch').length;
        await p.send('Input.dispatchMouseEvent', { type: 'mouseWheel', ...wp, deltaX: 0, deltaY: 300 });
        await until('fast flick wheel batch', () => reports.filter((x) => x.ev === 'wheel-batch').length > beforeFlick, 5_000);
        const flickBatch = reports.filter((x) => x.ev === 'wheel-batch')[beforeFlick];
        const flickTotal = (flickBatch.deltas as number[]).reduce((a, b) => a + b, 0);
        expect(flickTotal).toBeGreaterThanOrEqual(300);
        expect(flickTotal).toBeLessThanOrEqual(420);

        // Scroll back to top so the input field is in view for clipboard tests.
        await Bun.sleep(250);
        const beforeReturn = reports.length;
        await p.send('Input.dispatchMouseEvent', { type: 'mouseWheel', ...wp, deltaX: 0, deltaY: -600 });
        await until('scrolled to the top', () => reports.slice(beforeReturn).some((x) => x.ev === 'wheel-batch' && x.scrollY === 0), 5_000);

        // 6. Real keyboard paste on a link whose round trip exceeds the old 60 ms delay. Delay the
        // return path only. The server must get the new text before it acts on Ctrl+V.
        await clickAt(200, top + 160);
        await p.eval(`(() => {
          const socket = window.viewerSocket;
          const receive = socket.onmessage.bind(socket);
          socket.onmessage = e => setTimeout(() => receive(e), 120);
        })()`);
        const key = (key: string, code: string, windowsVirtualKeyCode: number, down: boolean, modifiers = 0) =>
          p.send('Input.dispatchKeyEvent', { type: down ? 'rawKeyDown' : 'keyUp', key, code, windowsVirtualKeyCode, modifiers });
        const expectPaste = async (text: string, send: () => Promise<void>) => {
          const start = reports.length;
          await send();
          const pasted = () => reports.slice(start).find((x) => x.ev === 'paste');
          await until('a new paste in the sandbox', () => !!pasted(), 5_000);
          expect(pasted().text).toBe(text);
        };

        // A non-ASCII masked send uses the clipboard and schedules a clear. Replacing it must cancel that clear.
        const masked = 'demo-é';
        await expectPaste(masked, async () => {
          await p.eval(`document.querySelector('.lv-paste input').focus()`);
          await p.send('Input.insertText', { text: masked });
          await p.until(`!document.querySelector('.lv-paste [type=submit]').disabled`);
          const pt = await p.eval(`(() => {
            const r = document.querySelector('.lv-paste [type=submit]').getBoundingClientRect();
            return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
          })()`);
          await p.send('Input.dispatchMouseEvent', { type: 'mousePressed', ...pt, button: 'left', buttons: 1, clickCount: 1 });
          await p.send('Input.dispatchMouseEvent', { type: 'mouseReleased', ...pt, button: 'left', buttons: 0, clickCount: 1 });
          await p.until(`document.querySelector('.lv-paste input').value === ''`);
        });
        const ordinary = 'pasted-utf8 € é 😀';
        await expectPaste(ordinary, async () => {
          await p.eval(`navigator.clipboard.writeText(${JSON.stringify(ordinary)})`);
          await key('Control', 'ControlLeft', 17, true, 2);
          await key('v', 'KeyV', 86, true, 2);
          await key('v', 'KeyV', 86, false, 2);
          await key('Control', 'ControlLeft', 17, false);
        });

        // Cross the masked send's two-second clear deadline on the viewer's own timer queue.
        // Shift+Insert pastes from the sandbox itself without sending the local clipboard again.
        await p.eval('new Promise(resolve => setTimeout(resolve, 2000))');
        await expectPaste(ordinary, async () => {
          await key('Shift', 'ShiftLeft', 16, true, 8);
          await key('Insert', 'Insert', 45, true, 8);
          await key('Insert', 'Insert', 45, false, 8);
          await key('Shift', 'ShiftLeft', 16, false);
        });

        // F2 copies inside the sandbox. Verify the actual local clipboard as well as the fallback button.
        await key('F2', 'F2', 113, true);
        await key('F2', 'F2', 113, false);
        await until('sandbox copied text', () => reports.some((x) => x.ev === 'copied' && x.ok), 5_000);
        await p.until(`document.querySelector('[data-lv-copy]')?.title.includes('from-sandbox € é 😀')`, 5_000);
        expect(await p.eval('navigator.clipboard.readText()')).toBe('from-sandbox € é 😀');

        if (SHOTS && backend === 'kasmvnc') {
          mkdirSync(SHOTS, { recursive: true });
          await p.shot(join(SHOTS, 'liveview-after.png'));
          // Toggle clipboard sync on for a second shot showing active state too.
          await p.eval(`document.querySelector('[data-lv-clipsync]').click()`);
          await Bun.sleep(150);
          await p.shot(join(SHOTS, 'liveview-after-sync.png'));
        }

        await p.eval(`document.querySelector('[data-lv-close]').click()`);
        await p.until(`!document.querySelector('[data-liveview]')`, 5_000);
      } finally {
        m!.router.event(ID, { t: 'status', status: 'offline' });
        await sb.stop();
      }
    });
  });
}
