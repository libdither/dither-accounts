/**
 * The live view: the account's sandboxed browser or desktop app (its VNC, carried by /api/liveview/:id), full screen,
 * to sign in or to see what the extractor sees.
 *
 * Input improvements over stock noVNC (liveview-input.ts):
 * - Remainder-preserving, calibrated wheel handler (smooth trackpad and fast flick fidelity, horizontal axis lock).
 * - Bidirectional clipboard sync: sandbox → browser via RFB `clipboard` event (auto-written when the browser allows,
 *   with a one-click Copy button fallback in the header); browser → sandbox via Extended Clipboard UTF-8 on Ctrl/Cmd+V
 *   (no 2 s wipe on normal pastes) plus an opt-in Sync toggle that mirrors local clipboard changes on focus.
 * - Menu/click stability: uses native Pointer Capture instead of noVNC's full-screen `#noVNC_mouse_capture_elem` DOM
 *   overlay, avoids re-focusing an already focused canvas on mousedown, and makes Actual Size natively scrollable
 *   instead of hijacking left-clicks with `dragViewport`.
 */
import { useEffect, useRef, useState } from 'preact/hooks';
import type { AccountInfo } from '../../../src/api-types.ts';
import { kindName, named } from '../state.ts';
import { clipPreview, domButtonsToRfbMask, shouldTypeInsteadOfPaste, supportsExtendedClipboard, WheelAccumulator } from './liveview-input.ts';

const XK = { CONTROL: 0xffe3, V: 0x76, SUPER_L: 0xffeb };
const SYNC_KEY = 'dither-lv-clipsync';

function readSavedSync(): boolean {
  try {
    return localStorage.getItem(SYNC_KEY) === '1';
  } catch {
    return false;
  }
}

export function LiveView({ account, onClose }: { account: AccountInfo; onClose: () => void }) {
  const box = useRef<HTMLDivElement>(null);
  const rfbRef = useRef<any>(null);
  const clearTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const copiedTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const lastSentClip = useRef<{ text: string; at: number } | null>(null);
  const lastRemoteClip = useRef<string | null>(null);
  const autoSyncRef = useRef<boolean>(readSavedSync());
  const [state, setState] = useState('connecting');
  const [fit, setFit] = useState(true);
  const [text, setText] = useState('');
  const [show, setShow] = useState(false);
  const [autoSync, setAutoSync] = useState<boolean>(autoSyncRef.current);
  const [remoteClip, setRemoteClip] = useState<{ text: string; copied: boolean } | null>(null);

  autoSyncRef.current = autoSync;

  useEffect(() => {
    const key = (e: KeyboardEvent) => e.key === 'Escape' && e.shiftKey && onClose();
    addEventListener('keydown', key);
    return () => removeEventListener('keydown', key);
  }, [onClose]);

  /** Push text to the sandbox clipboard (tracking it to avoid echo loops). */
  const pushClipboard = (value: string) => {
    const rfb = rfbRef.current;
    if (!rfb || !value) return;
    lastSentClip.current = { text: value, at: Date.now() };
    rfb.clipboardPasteFrom(value);
  };

  /** Put text into whichever field has focus in the sandbox (via clipboard+Ctrl+V, or keystrokes when safer/needed). */
  const sendText = (value: string, opts: { cmdHeld?: boolean; masked?: boolean } = {}) => {
    const rfb = rfbRef.current;
    if (!rfb || !value) return;
    const ext = supportsExtendedClipboard(rfb);
    if (shouldTypeInsteadOfPaste(value, { masked: opts.masked, extendedClipboard: ext })) {
      for (const ch of value) {
        const cp = ch.codePointAt(0)!;
        const sym = ch === '\n' ? 0xff0d : cp < 0x100 ? cp : 0x01000000 + cp;
        rfb.sendKey(sym, '', true);
        rfb.sendKey(sym, '', false);
      }
      return;
    }
    pushClipboard(value);
    // Extended clipboard takes one Notify -> Request -> Provide round-trip; legacy x11vnc needs a slightly wider margin.
    const delayMs = ext ? 60 : 150;
    setTimeout(() => {
      if (rfbRef.current !== rfb) return;
      if (opts.cmdHeld) rfb.sendKey(XK.SUPER_L, 'MetaLeft', false);
      rfb.sendKey(XK.CONTROL, 'ControlLeft', true);
      rfb.sendKey(XK.V, 'KeyV', true);
      rfb.sendKey(XK.V, 'KeyV', false);
      rfb.sendKey(XK.CONTROL, 'ControlLeft', false);
      rfb.focus({ preventScroll: true });
    }, delayMs);
    // Clear the sandbox clipboard only when the text came from the masked password box (never clobber normal pastes).
    if (opts.masked) {
      clearTimeout(clearTimer.current);
      clearTimer.current = setTimeout(() => {
        if (rfbRef.current === rfb) pushClipboard(' ');
      }, 2000);
    }
  };

  /** Sync the local browser clipboard into the sandbox (used on focus/enter when Auto-sync is enabled). */
  const syncLocalToSandbox = async () => {
    const rfb = rfbRef.current;
    if (!rfb || !autoSyncRef.current || !navigator.clipboard?.readText) return;
    try {
      const local = await navigator.clipboard.readText();
      if (!local) return;
      if (local === lastRemoteClip.current || local === lastSentClip.current?.text) return;
      pushClipboard(local);
    } catch {
      // Browser denied clipboard-read (unfocused or permission not granted); stay quiet.
    }
  };

  const toggleAutoSync = async () => {
    const next = !autoSync;
    setAutoSync(next);
    autoSyncRef.current = next;
    try {
      localStorage.setItem(SYNC_KEY, next ? '1' : '0');
    } catch {}
    if (next) await syncLocalToSandbox();
  };

  const copyRemoteClip = async () => {
    if (!remoteClip?.text || !navigator.clipboard?.writeText) return;
    try {
      await navigator.clipboard.writeText(remoteClip.text);
      setRemoteClip({ text: remoteClip.text, copied: true });
      clearTimeout(copiedTimer.current);
      copiedTimer.current = setTimeout(() => setRemoteClip((cur) => (cur ? { ...cur, copied: false } : null)), 2000);
    } catch {}
  };

  useEffect(() => {
    let dead = false;
    const el = box.current;
    const wheel = new WheelAccumulator();
    let cmdHeld = false;
    let pointerDownId: number | null = null;

    // noVNC swallows every key, so the browser never gets as far as pasting. Let Ctrl/Cmd+V through, and take the paste.
    const onKey = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'v') {
        cmdHeld = e.metaKey;
        e.stopPropagation();
      }
    };
    const onPaste = (e: ClipboardEvent) => {
      e.preventDefault();
      sendText(e.clipboardData?.getData('text/plain') ?? '', { cmdHeld, masked: false });
      cmdHeld = false;
    };
    // Intercept wheel before noVNC's `_handleWheel` so trackpad smooth scroll and fast flicks preserve remainders.
    const onWheel = (e: WheelEvent) => {
      const rfb = rfbRef.current;
      const canvas: HTMLCanvasElement | undefined = rfb?._canvas;
      if (!rfb || !canvas || rfb._rfbConnectionState !== 'connected' || rfb._viewOnly) return;
      e.preventDefault();
      e.stopImmediatePropagation();
      const steps = wheel.push({ deltaX: e.deltaX, deltaY: e.deltaY, deltaMode: e.deltaMode });
      if (!steps.length) return;
      const rect = canvas.getBoundingClientRect();
      const x = e.clientX - rect.left;
      const y = e.clientY - rect.top;
      const bmask = domButtonsToRfbMask(e.buttons);
      // Ensure the remote pointer is already at (x, y) before pressing the wheel bit: KasmVNC drops a wheel click when
      // the first PointerEvent moves the cursor and sets a wheel button in the same packet.
      rfb._handleMouseButton(x, y, bmask);
      for (const s of steps) {
        rfb._handleMouseButton(x, y, bmask | s.bit);
        rfb._handleMouseButton(x, y, bmask);
      }
    };
    // Focus canvas only if not already focused (avoids redundant focus churn on every click inside menus).
    const onMouseDown = () => {
      const rfb = rfbRef.current;
      if (rfb?._canvas && document.activeElement !== rfb._canvas) rfb.focus({ preventScroll: true });
    };
    // Native W3C Pointer Capture replaces noVNC's legacy `#noVNC_mouse_capture_elem` full-screen DOM overlay.
    const onPointerDown = (e: PointerEvent) => {
      const canvas: HTMLCanvasElement | undefined = rfbRef.current?._canvas;
      if (!canvas || e.target !== canvas || !canvas.setPointerCapture) return;
      try {
        canvas.setPointerCapture(e.pointerId);
        pointerDownId = e.pointerId;
      } catch {}
    };
    const onPointerUp = (e: PointerEvent) => {
      const canvas: HTMLCanvasElement | undefined = rfbRef.current?._canvas;
      if (!canvas || pointerDownId !== e.pointerId) return;
      pointerDownId = null;
      try {
        if (canvas.hasPointerCapture?.(e.pointerId)) canvas.releasePointerCapture(e.pointerId);
      } catch {}
    };
    const onFocusOrEnter = () => void syncLocalToSandbox();

    el?.addEventListener('keydown', onKey, true);
    el?.addEventListener('paste', onPaste, true);
    el?.addEventListener('wheel', onWheel, { capture: true, passive: false });
    el?.addEventListener('mousedown', onMouseDown, true);
    el?.addEventListener('pointerdown', onPointerDown, true);
    el?.addEventListener('pointerup', onPointerUp, true);
    el?.addEventListener('pointercancel', onPointerUp, true);
    el?.addEventListener('pointerenter', onFocusOrEnter);
    window.addEventListener('focus', onFocusOrEnter);

    (async () => {
      // noVNC uses top-level await; load it only when a live view is opened.
      const { default: RFB } = await import('@novnc/novnc');
      if (dead || !el) return;
      const url = `${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/api/liveview/${account.id}`;
      const rfb: any = new RFB(el, url, { wsProtocols: ['binary'] });
      rfb.scaleViewport = fit;
      rfb.clipViewport = false;
      rfb.dragViewport = false;
      rfb.resizeSession = false;
      rfb.focusOnClick = false;
      // Prevent noVNC's legacy `setCapture` polyfill from injecting a z-index:10000 overlay div on every mousedown.
      if (rfb._canvas && !rfb._canvas.setCapture) rfb._canvas.setCapture = () => {};
      rfb.addEventListener('connect', () => {
        setState('connected');
        rfb.focus({ preventScroll: true });
        void syncLocalToSandbox();
      });
      rfb.addEventListener('disconnect', (e: any) => setState(e.detail?.clean ? 'closed' : 'disconnected'));
      rfb.addEventListener('clipboard', (e: any) => {
        const incoming = typeof e.detail?.text === 'string' ? e.detail.text : '';
        if (!incoming) return;
        const sent = lastSentClip.current;
        if (sent && sent.text === incoming && Date.now() - sent.at < 3000) return;
        lastRemoteClip.current = incoming;
        if (navigator.clipboard?.writeText) {
          navigator.clipboard
            .writeText(incoming)
            .then(() => {
              setRemoteClip({ text: incoming, copied: true });
              clearTimeout(copiedTimer.current);
              copiedTimer.current = setTimeout(() => setRemoteClip((cur) => (cur && cur.text === incoming ? { text: cur.text, copied: false } : cur)), 2000);
            })
            .catch(() => {
              // Browser requires a user gesture to write clipboard: surface one-click Copy button in the bar.
              setRemoteClip({ text: incoming, copied: false });
            });
        } else {
          setRemoteClip({ text: incoming, copied: false });
        }
      });
      rfbRef.current = rfb;
    })().catch((e) => setState('error: ' + e.message));

    return () => {
      dead = true;
      wheel.reset();
      clearTimeout(clearTimer.current);
      clearTimeout(copiedTimer.current);
      el?.removeEventListener('keydown', onKey, true);
      el?.removeEventListener('paste', onPaste, true);
      el?.removeEventListener('wheel', onWheel, true);
      el?.removeEventListener('mousedown', onMouseDown, true);
      el?.removeEventListener('pointerdown', onPointerDown, true);
      el?.removeEventListener('pointerup', onPointerUp, true);
      el?.removeEventListener('pointercancel', onPointerUp, true);
      el?.removeEventListener('pointerenter', onFocusOrEnter);
      window.removeEventListener('focus', onFocusOrEnter);
      try {
        rfbRef.current?.disconnect();
      } catch {}
      rfbRef.current = null;
    };
  }, [account.id]);

  useEffect(() => {
    const rfb = rfbRef.current;
    if (!rfb) return;
    rfb.scaleViewport = fit;
    rfb.clipViewport = false;
    rfb.dragViewport = false;
  }, [fit]);

  const submit = () => {
    sendText(text, { masked: !show });
    setText('');
    setShow(false);
  };

  return (
    <div class="lv-full" role="dialog" aria-label={`Live view of ${named(account)}`} data-liveview>
      <header class="lv-bar">
        <span class="lv-title">
          <span class="lv-name">
            {named(account)} <span class="muted">{kindName.value.get(account.kind) ?? account.kind}</span>
          </span>
          <span class={`lv-state ${state}`} data-lv-state>
            {state}
          </span>
        </span>
        <form
          class="lv-paste"
          onSubmit={(e) => {
            e.preventDefault();
            submit();
          }}
          title="Click a field in the sandbox first. Ctrl+V / Cmd+V also works there directly."
        >
          <input
            type={(show ? 'text' : 'password') as 'text'}
            value={text}
            autocomplete="off"
            placeholder="Paste or type, then Send"
            aria-label="Text to paste into the sandbox"
            onInput={(e) => setText((e.target as HTMLInputElement).value)}
          />
          <button type="button" class="btn sm ghost" aria-label={show ? 'Hide text' : 'Show text'} onClick={() => setShow(!show)}>
            {show ? 'Hide' : 'Show'}
          </button>
          <button type="submit" class="btn sm" disabled={!text || state !== 'connected'}>
            Send
          </button>
        </form>
        {remoteClip && (
          <button
            type="button"
            class={`btn sm ${remoteClip.copied ? 'ghost' : ''} lv-clip-btn`}
            onClick={() => void copyRemoteClip()}
            title={`Remote clipboard: ${clipPreview(remoteClip.text, 80)}`}
            data-lv-copy
            data-lv-copied={remoteClip.copied ? '1' : '0'}
          >
            {remoteClip.copied ? 'Copied' : `Copy: ${clipPreview(remoteClip.text, 20)}`}
          </button>
        )}
        <button
          type="button"
          class={`btn sm ghost lv-clip-sync${autoSync ? ' active' : ''}`}
          aria-pressed={autoSync}
          onClick={() => void toggleAutoSync()}
          title={autoSync ? 'Clipboard auto-sync is on: local clipboard mirrors into the sandbox on focus' : 'Mirror your local clipboard into the sandbox automatically on focus (lets right-click Paste work)'}
          data-lv-clipsync
        >
          {autoSync ? 'Clipboard sync: on' : 'Clipboard sync'}
        </button>
        <button class="btn sm ghost" onClick={() => setFit(!fit)} title={fit ? 'Show at actual size with scrollbars' : 'Fit the whole screen in the window'} data-lv-fit>
          {fit ? 'Actual size' : 'Fit'}
        </button>
        <button class="btn sm" onClick={onClose} aria-label="Close live view" data-lv-close>
          Close
        </button>
      </header>
      <div class={`lv-screen${fit ? '' : ' actual'}`} ref={box} />
    </div>
  );
}
