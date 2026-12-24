
/*
 * The `browser` interface's part of the worker (docs/browser.md), appended to driver.js in every copy. It adds:
 *
 *   tab.info   a tab's whole URL, title and whether it is in front
 *   tab.front  bring a tab to the front of a focused window (real input goes to what is in front)
 *   page.call  one of the page functions below, in the tab's top frame, in this extension's isolated world
 *
 * The page functions read the page and find where an element is on the screen; they never click, type or change
 * the page themselves. The extractor does the input with real mouse and key events on the display. Refs (e1, e2…)
 * live in the isolated world (the page can't see them) until the next read or a page load.
 */
const BROWSER_PAGE = {
  /** The visible text and the interactive elements, each with a ref. */
  read: function (maxText, maxElements, guardSrc) {
    const GUARD = new RegExp(guardSrc, 'i');
    const SENSITIVE_AC = /\b(cc-number|cc-csc|cc-exp|cc-exp-month|cc-exp-year|current-password|new-password|one-time-code)\b/i;
    const SENSITIVE_HINT = /\b(card\s*number|cardnumber|cc[-_ ]?num|pan|cvv|cvc|csc|security\s*code|card\s*code|expir\w*|exp\s*date|mm\s*\/\s*yy|routing\s*number|account\s*number|ssn|social\s*security)\b/i;
    const CARD_PREFIX = /^(?:4\d{12}(?:\d{3}|\d{6})?|5[1-5]\d{14}|2(?:22[1-9]|2[3-9]\d|[3-6]\d{2}|7[01]\d|720)\d{12}|3[47]\d{13}|6(?:011|5\d{2}|4[4-9]\d)\d{12}|3(?:0[0-5]|[68]\d)\d{11}|35\d{14}|62\d{14,17})$/;
    const PAN_RE = /(?<!\d)(?:\d[ -]?){12,18}\d(?!\d)/g;
    const luhn = (d) => {
      if (!CARD_PREFIX.test(d)) return false;
      let sum = 0;
      let alt = false;
      for (let i = d.length - 1; i >= 0; i--) {
        let n = d.charCodeAt(i) - 48;
        if (alt) {
          n *= 2;
          if (n > 9) n -= 9;
        }
        sum += n;
        alt = !alt;
      }
      return sum % 10 === 0;
    };
    const hasPan = (s) => {
      if (!s || s.length < 13) return false;
      PAN_RE.lastIndex = 0;
      let m;
      while ((m = PAN_RE.exec(s)) !== null) {
        const d = m[0].replace(/\D/g, '');
        if (luhn(d)) return true;
      }
      return false;
    };
    const CVV_TEXT_RE = /\b(cvv|cvc|csc|security\s*code)(\s*[:#]?\s*)(\d{3,4})\b/gi;
    const scrubText = (s) =>
      String(s || '')
        .replace(PAN_RE, (m) => {
          const d = m.replace(/\D/g, '');
          return luhn(d) ? `••••${d.slice(-4)}` : m;
        })
        .replace(CVV_TEXT_RE, (_m, label, sep, digits) => `${label}${sep}${'•'.repeat(digits.length)}`);
    const squash = (s) => String(s || '').replace(/\s+/g, ' ').trim();
    const cut = (s, n) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);
    const isSrOnly = (r, cs) =>
      r.width <= 1 &&
      r.height <= 1 &&
      (cs.overflow === 'hidden' || cs.clipPath === 'inset(50%)' || cs.clip === 'rect(0px, 0px, 0px, 0px)');
    const shown = (el) => {
      const r = el.getBoundingClientRect();
      if (r.width < 1 || r.height < 1) return false;
      const cs = getComputedStyle(el);
      if (cs.visibility === 'hidden' || cs.display === 'none' || Number(cs.opacity) === 0) return false;
      return !isSrOnly(r, cs);
    };
    const roleOf = (el) => {
      const r = el.getAttribute('role');
      if (r) return r;
      const tag = el.tagName.toLowerCase();
      if (tag === 'a') return 'link';
      if (tag === 'button' || tag === 'summary') return 'button';
      if (tag === 'select') return 'combobox';
      if (tag === 'textarea') return 'textbox';
      if (tag === 'input') {
        const ty = (el.getAttribute('type') || 'text').toLowerCase();
        if (ty === 'checkbox' || ty === 'radio') return ty;
        if (['submit', 'button', 'reset', 'image'].includes(ty)) return 'button';
        return 'textbox';
      }
      if (el.isContentEditable) return 'textbox';
      if (tag === 'label' && el.control) return roleOf(el.control);
      return 'button';
    };
    const nameOf = (el) => {
      const by = el.getAttribute('aria-labelledby');
      const labelled = by ? by.split(/\s+/).map((id) => document.getElementById(id)?.innerText || '').join(' ') : '';
      const label = el.labels && el.labels[0] ? el.labels[0].innerText : '';
      const isField = el.tagName === 'INPUT' && !['submit', 'button', 'reset', 'image'].includes((el.type || '').toLowerCase());
      const img = el.querySelector && el.querySelector('img[alt]');
      return squash(
        el.getAttribute('aria-label') ||
          labelled ||
          label ||
          (isField ? el.placeholder || el.title || el.name : el.innerText || el.value) ||
          (img && img.alt) ||
          el.title ||
          '',
      );
    };
    const isSensitiveInput = (el, name) => {
      if (el.tagName !== 'INPUT' && el.tagName !== 'TEXTAREA') return false;
      const ty = (el.type || '').toLowerCase();
      if (ty === 'password') return true;
      if (['checkbox', 'radio', 'submit', 'button', 'reset', 'image', 'file'].includes(ty)) return false;
      const ac = el.getAttribute('autocomplete') || '';
      if (SENSITIVE_AC.test(ac)) return true;
      const hints = [name, el.name, el.id, el.placeholder, el.getAttribute('aria-label'), el.getAttribute('data-testid')].filter(Boolean).join(' ');
      if (SENSITIVE_HINT.test(hints)) return true;
      if (typeof el.value === 'string' && hasPan(el.value)) return true;
      return false;
    };
    const SEMANTIC_SEL = [
      'a[href]', 'button', 'input:not([type=hidden])', 'select', 'textarea', 'summary',
      '[role=button]', '[role=link]', '[role=checkbox]', '[role=radio]', '[role=tab]', '[role=menuitem]',
      '[role=menuitemcheckbox]', '[role=menuitemradio]', '[role=option]',
      '[role=combobox]', '[role=switch]', '[role=textbox]', '[role=treeitem]', '[contenteditable=""]', '[contenteditable=true]',
    ].join(',');
    const EXPLICIT_CLICK_SEL = '[onclick],[ng-click],[tabindex]:not([tabindex="-1"]),a';
    const SKIP_SUBTREE_TAGS = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE', 'META', 'LINK', 'HEAD']);
    const STRUCTURAL_TAGS = new Set(['HTML', 'BODY', 'MAIN', 'FORM', 'NAV', 'HEADER', 'FOOTER', 'TABLE', 'TBODY', 'THEAD', 'UL', 'OL', 'SECTION', 'ARTICLE']);
    const hasVisibleDescendant = (root, sel) => {
      const checkRoot = (r) => {
        for (const d of r.querySelectorAll(sel)) {
          if (shown(d)) return true;
        }
        return false;
      };
      if (checkRoot(root)) return true;
      for (const d of root.querySelectorAll('*')) {
        if (d.shadowRoot && checkRoot(d.shadowRoot)) return true;
      }
      return false;
    };
    const refs = new Map();
    globalThis.__browserRefs = refs;
    const elements = [];
    let elementsCut = false;
    let n = 0;
    const emit = (el, r, nameOverride) => {
      if (elements.length >= maxElements) {
        elementsCut = true;
        return false;
      }
      const ref = `e${++n}`;
      refs.set(ref, new WeakRef(el));
      const role = roleOf(el);
      const name = nameOverride !== undefined ? nameOverride : cut(nameOf(el), 120);
      const e = { ref, role, name, inView: r.bottom > 0 && r.right > 0 && r.top < innerHeight && r.left < innerWidth };
      const ctrl = el.tagName === 'LABEL' && el.control ? el.control : el;
      if (role === 'checkbox' || role === 'radio') e.value = String(ctrl.checked ?? ctrl.getAttribute('aria-checked') === 'true');
      else if (el.tagName === 'SELECT') e.value = squash(el.selectedOptions[0]?.text);
      else if (isSensitiveInput(el, name)) {
        e.value = el.value ? '(filled)' : '';
        e.sensitive = true;
      } else if (role === 'textbox' && typeof el.value === 'string') e.value = cut(scrubText(el.value), 200);
      if (el.tagName === 'A' && el.href) e.href = el.href;
      if (el.disabled || ctrl.disabled || el.getAttribute('aria-disabled') === 'true') e.disabled = true;
      if ((role === 'button' || role === 'link' || role === 'menuitem') && GUARD.test(name)) e.guarded = true;
      elements.push(e);
      return true;
    };
    const viewportArea = Math.max(1, innerWidth * innerHeight);
    const walk = (node, inInteractive, parentPointer) => {
      if (elementsCut || !node) return;
      for (let el = node.firstElementChild; el; el = el.nextElementSibling) {
        if (elementsCut) return;
        const tag = el.tagName;
        if (SKIP_SUBTREE_TAGS.has(tag)) continue;
        const cs = getComputedStyle(el);
        if (cs.display === 'none' || Number(cs.opacity) === 0) continue;
        const visible = cs.visibility !== 'hidden';
        const semantic = el.matches(SEMANTIC_SEL);
        if (semantic) {
          let emitted = false;
          if (visible) {
            const r = el.getBoundingClientRect();
            if (r.width >= 1 && r.height >= 1 && !isSrOnly(r, cs)) {
              if (!emit(el, r)) return;
              emitted = true;
            }
          }
          if (el.shadowRoot) walk(el.shadowRoot, true, true);
          walk(el, emitted || inInteractive, emitted || cs.cursor === 'pointer');
          continue;
        }
        let emitted = false;
        let nextParentPointer = parentPointer;
        if (!inInteractive && visible && cs.pointerEvents !== 'none' && el.getAttribute('aria-hidden') !== 'true') {
          const isPointerRoot = cs.cursor === 'pointer' && !parentPointer;
          const isHiddenControlLabel = tag === 'LABEL' && !!el.control && !shown(el.control);
          const tabIdx = el.getAttribute('tabindex');
          const isFocusableWidget = tabIdx !== null && tabIdx.trim() !== '' && Number(tabIdx) >= 0 && !STRUCTURAL_TAGS.has(tag);
          const hasExplicitClick =
            tag === 'A' ||
            el.hasAttribute('onclick') ||
            el.hasAttribute('ng-click') ||
            isFocusableWidget ||
            isHiddenControlLabel;
          if (isPointerRoot || hasExplicitClick) {
            const r = el.getBoundingClientRect();
            const isOversized = r.width * r.height > viewportArea * 0.55;
            const isContainer =
              STRUCTURAL_TAGS.has(tag) ||
              isOversized ||
              hasVisibleDescendant(el, SEMANTIC_SEL) ||
              (!hasExplicitClick && hasVisibleDescendant(el, EXPLICIT_CLICK_SEL));
            if (!isContainer && r.width >= 4 && r.height >= 4 && !isSrOnly(r, cs)) {
              const rawName = nameOf(el);
              if (rawName.length > 0 && rawName.length <= 300) {
                if (!emit(el, r, cut(rawName, 120))) return;
                emitted = true;
                nextParentPointer = true;
              }
            } else {
              // Container skipped: allow clickable tiles inside it to establish their own pointer root.
              nextParentPointer = false;
            }
          }
        }
        if (el.shadowRoot) walk(el.shadowRoot, emitted || inInteractive, emitted ? true : nextParentPointer);
        walk(el, emitted || inInteractive, emitted ? true : nextParentPointer);
      }
    };
    if (document.body) walk(document.body, false, false);
    const rawText = document.body ? document.body.innerText.replace(/[ \t]+/g, ' ').replace(/\n\s*\n+/g, '\n').trim() : '';
    const text = scrubText(rawText);
    return {
      url: location.href,
      title: document.title,
      text: text.slice(0, maxText),
      textCut: text.length > maxText,
      elements,
      elementsCut,
    };
  },

  /** Scroll a ref's element into the window and say where its middle is on the screen. */
  point: function (ref, guardSrc) {
    const w = globalThis.__browserRefs && globalThis.__browserRefs.get(ref);
    const el = w && w.deref();
    if (!el || !el.isConnected) return { error: `no element ${ref} on this page now: read the page again` };
    el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
    const r = el.getBoundingClientRect();
    if (r.width < 1 || r.height < 1) return { error: `${ref} is not shown` };
    const cx = Math.max(1, Math.min(innerWidth - 2, r.left + r.width / 2));
    let cy = Math.max(1, Math.min(innerHeight - 2, r.top + Math.min(r.height / 2, 20)));
    const probe = (x, y) => {
      let top = document.elementFromPoint(x, y);
      while (top && top.shadowRoot && top !== el) {
        const inner = top.shadowRoot.elementFromPoint(x, y);
        if (!inner || inner === top) break;
        top = inner;
      }
      const covered = Boolean(top && top !== el && !el.contains(top) && !top.contains(el));
      return { top, covered };
    };
    let hit = probe(cx, cy);
    if (hit.covered && r.height > 40) {
      const midY = Math.max(1, Math.min(innerHeight - 2, r.top + r.height / 2));
      const midHit = probe(cx, midY);
      if (!midHit.covered) {
        cy = midY;
        hit = midHit;
      }
    }
    // The window's frame: Chromium's toolbars above the page, a border (0 here) on each side.
    const side = (outerWidth - innerWidth) / 2;
    const above = outerHeight - innerHeight - side;
    const name = String(el.getAttribute('aria-label') || el.innerText || el.value || '').replace(/\s+/g, ' ').trim().slice(0, 120);
    return {
      x: Math.round(screenX + side + cx),
      y: Math.round(screenY + above + cy),
      guarded: new RegExp(guardSrc, 'i').test(name),
      name,
      tag: el.tagName.toLowerCase(),
      covered: hit.covered ? String(hit.top.tagName).toLowerCase() : null,
    };
  },

  /** Whether the ref's element (or its associated control / descendant) currently owns focus. */
  isFocused: function (ref) {
    const w = globalThis.__browserRefs && globalThis.__browserRefs.get(ref);
    const el = w && w.deref();
    if (!el || !el.isConnected) return false;
    let active = document.activeElement;
    while (active && active.shadowRoot && active.shadowRoot.activeElement) {
      active = active.shadowRoot.activeElement;
    }
    if (!active || active === document.body) return false;
    if (active === el || el.contains(active)) return true;
    if (el.tagName === 'LABEL' && el.control && active === el.control) return true;
    return false;
  },

  /** Whether the focused element is one only browser.press may press. */
  focused: function (guardSrc) {
    let el = document.activeElement;
    while (el && el.shadowRoot && el.shadowRoot.activeElement) {
      el = el.shadowRoot.activeElement;
    }
    if (!el || el === document.body) return { guarded: false, name: '' };
    const name = String(el.getAttribute('aria-label') || el.innerText || el.value || '').replace(/\s+/g, ' ').trim().slice(0, 120);
    const tabIdx = el.getAttribute('tabindex');
    const pressable =
      /^(BUTTON|A|SUMMARY)$/.test(el.tagName) ||
      (el.tagName === 'INPUT' && /^(submit|button|image)$/i.test(el.type)) ||
      /^(button|link|menuitem)$/.test(el.getAttribute('role') || '') ||
      (tabIdx !== null && tabIdx.trim() !== '' && Number(tabIdx) >= 0) ||
      getComputedStyle(el).cursor === 'pointer';
    return { guarded: pressable && new RegExp(guardSrc, 'i').test(name), name };
  },

  /** Pick a <select>'s option by its text or value (the one change made from the page: a native select's list is a popup outside it). */
  select: function (ref, option) {
    const w = globalThis.__browserRefs && globalThis.__browserRefs.get(ref);
    const el = w && w.deref();
    if (!el || !el.isConnected) return { error: `no element ${ref} on this page now: read the page again` };
    if (el.tagName !== 'SELECT') return { error: `${ref} is not a select: click it and click the option instead` };
    const want = String(option).trim().toLowerCase();
    const o = [...el.options].find((x) => x.value.toLowerCase() === want || x.text.trim().toLowerCase() === want) || [...el.options].find((x) => x.text.trim().toLowerCase().startsWith(want));
    if (!o) return { error: `no option "${option}": ${[...el.options].map((x) => x.text.trim()).slice(0, 30).join(', ')}` };
    el.focus();
    el.value = o.value;
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
    return { chosen: o.text.trim() };
  },

  /** Report an interactive checkpoint immediately. Only a passive interstitial can settle on its own. */
  challenge: function (waitMs = 0) {
    const pending = 'a security check in progress';
    const visible = (el, minSize) => {
      const r = el.getBoundingClientRect();
      if (r.width < minSize || r.height < minSize) return false;
      // Ignore widgets pushed far off-screen horizontally (e.g. left: -9999px invisible Turnstile/reCAPTCHA).
      if (r.right < -500 || r.left > innerWidth + 500) return false;
      for (let cur = el; cur && cur.nodeType === 1; cur = cur.parentElement) {
        const cs = getComputedStyle(cur);
        if (cs.display === 'none' || cs.visibility === 'hidden' || Number(cs.opacity) <= 0.05) return false;
      }
      return true;
    };
    const detect = () => {
      const frames = document.querySelectorAll(
        'iframe[src*="recaptcha"],iframe[src*="hcaptcha"],iframe[src*="arkoselabs"],iframe[src*="funcaptcha"],iframe[src*="challenges.cloudflare.com"]',
      );
      for (const el of frames) {
        if (el.closest && el.closest('.grecaptcha-badge')) continue;
        const src = el.getAttribute('src') || '';
        if (/[?&]size=invisible\b/i.test(src)) continue;
        if (visible(el, 20)) return 'a captcha';
      }
      for (const el of document.querySelectorAll('#captchacharacters,form[action*="validateCaptcha"]')) {
        if (visible(el, 1)) return 'a captcha';
      }
      const p = location.pathname;
      if (/validatecaptcha|\/ap\/cvf|\/checkpoint|\/challenge/i.test(p)) return 'a checkpoint';
      const t = document.body ? document.body.innerText.slice(0, 4000) : '';
      const m = t.match(/\bI am human\b|verify (that )?you('re| are) (a )?human|enter the characters you see|unusual (browser )?activity|enter (the )?(verification|security|one-time) code|we('ve| have) sent (you )?(a|an) (code|OTP)/i);
      if (m) return m[0];

      // A full-page check can have no iframe. Require independent evidence: a progress message
      // plus either a matching title, challenge markup or an explanation of the bot check.
      const text = t.replace(/\s+/g, ' ').trim();
      const status = /\b(?:performing (?:a )?security verification|checking (?:your browser|(?:that )?you are not a (?:ro)?bot)|verifying (?:your (?:browser|connection)|(?:that )?you are human))\b/i;
      const title = /^(?:just a moment|security check|checking your browser|please wait)[.!…\s]*$/i.test(document.title);
      const markup = document.querySelector('script[src*="/cdn-cgi/challenge-platform/"],form#challenge-form');
      const reason = /\b(?:malicious bots|verif(?:y|ies) (?:that )?you are not a (?:ro)?bot|review the security of your connection)\b/i;
      if ((title && markup) || (status.test(text) && (title || markup || reason.test(text)))) return pending;
      return null;
    };
    const state = detect();
    if (!waitMs || state !== pending) return state;

    // A check can turn into a form or a visible widget without loading a new document.
    return new Promise((resolve) => {
      const finish = (value) => {
        observer.disconnect();
        clearTimeout(timer);
        resolve(value);
      };
      const observer = new MutationObserver(() => {
        const next = detect();
        if (next !== pending) finish(next);
      });
      const timer = setTimeout(() => finish(pending), waitMs);
      observer.observe(document, { subtree: true, childList: true, characterData: true, attributes: true, attributeFilter: ['src', 'style', 'class', 'hidden'] });
    });
  },

  /**
   * Place opaque fixed-position redaction overlays over visible sensitive fields, payment iframes,
   * and Luhn-valid card PAN / CVV text before taking a screenshot. Never mutates page DOM or values.
   */
  redact: async function () {
    const ROOT_ID = '__redact_mask_root';
    for (const old of document.querySelectorAll(`[data-redact-mask],#${ROOT_ID}`)) old.remove();
    if (!document.documentElement) return { count: 0 };

    const SENSITIVE_AC = /\b(cc-number|cc-csc|cc-exp|cc-exp-month|cc-exp-year|current-password|new-password|one-time-code)\b/i;
    const SENSITIVE_HINT = /\b(card\s*number|cardnumber|cc[-_ ]?num|pan|cvv|cvc|csc|security\s*code|card\s*code|expir\w*|exp\s*date|mm\s*\/\s*yy|routing\s*number|account\s*number|ssn|social\s*security)\b/i;
    const PAYMENT_IFRAME =
      /(stripe\.com|stripe\.network|braintreegateway\.com|braintree-api\.com|adyen\.com|paypal\.com|checkout\.com|cybersource\.com|spreedly\.com|recurly\.com|authorize\.net|squareup\.com|squarecdn\.com|pay\.google\.com|cardinalcommerce\.com|3dsecure|zuora\.com|chargify\.com|paddle\.com|worldpay\.com|klarna\.com|affirm\.com|vgs\.io|verygoodvault\.com|evervault\.com|skyflow\.com|tokenex\.com|bluesnap\.com|fastspring\.com|chargebee\.com|__privateStripeFrame|card[-_ ]?(num|exp|cvc|cvv|input|field|element|frame)|credit[-_ ]?card|debit[-_ ]?card|payment[-_ ]?(element|frame|form|input)|secure[-_ ]?(card|field|payment|pay))/i;
    const CARD_PREFIX = /^(?:4\d{12}(?:\d{3}|\d{6})?|5[1-5]\d{14}|2(?:22[1-9]|2[3-9]\d|[3-6]\d{2}|7[01]\d|720)\d{12}|3[47]\d{13}|6(?:011|5\d{2}|4[4-9]\d)\d{12}|3(?:0[0-5]|[68]\d)\d{11}|35\d{14}|62\d{14,17})$/;
    const PAN_RE = /(?<!\d)(?:\d[ -]?){12,18}\d(?!\d)/g;
    const CVV_TEXT_RE = /\b(?:cvv|cvc|csc|security\s*code)\s*[:#]?\s*(\d{3,4})\b/gi;

    const luhn = (d) => {
      if (!CARD_PREFIX.test(d)) return false;
      let sum = 0;
      let alt = false;
      for (let i = d.length - 1; i >= 0; i--) {
        let n = d.charCodeAt(i) - 48;
        if (alt) {
          n *= 2;
          if (n > 9) n -= 9;
        }
        sum += n;
        alt = !alt;
      }
      return sum % 10 === 0;
    };
    const hasPan = (s) => {
      if (!s || s.length < 13) return false;
      PAN_RE.lastIndex = 0;
      let m;
      while ((m = PAN_RE.exec(s)) !== null) {
        if (luhn(m[0].replace(/\D/g, ''))) return true;
      }
      return false;
    };
    const inViewport = (r, minSize) => {
      if (r.width < minSize || r.height < minSize) return false;
      return r.bottom > 0 && r.right > 0 && r.top < innerHeight && r.left < innerWidth;
    };
    const visibleEl = (el, minSize) => {
      const r = el.getBoundingClientRect();
      if (!inViewport(r, minSize)) return null;
      for (let cur = el; cur && cur.nodeType === 1; cur = cur.parentElement) {
        const cs = getComputedStyle(cur);
        if (cs.display === 'none' || cs.visibility === 'hidden' || Number(cs.opacity) <= 0.05) return null;
      }
      return r;
    };
    const labelOf = (el) => {
      const by = el.getAttribute('aria-labelledby');
      const labelled = by ? by.split(/\s+/).map((id) => document.getElementById(id)?.innerText || '').join(' ') : '';
      const label = el.labels && el.labels[0] ? el.labels[0].innerText : '';
      return [el.getAttribute('aria-label'), labelled, label, el.placeholder, el.name, el.id, el.getAttribute('data-testid')].filter(Boolean).join(' ');
    };
    const isSensitiveInput = (el) => {
      const ty = (el.type || '').toLowerCase();
      if (ty === 'password') return true;
      if (['hidden', 'checkbox', 'radio', 'submit', 'button', 'reset', 'image', 'file'].includes(ty)) return false;
      if (SENSITIVE_AC.test(el.getAttribute('autocomplete') || '')) return true;
      if (SENSITIVE_HINT.test(labelOf(el))) return true;
      if (typeof el.value === 'string' && hasPan(el.value)) return true;
      return false;
    };

    const boxes = [];
    const pushRect = (r, pad) => {
      const left = Math.max(0, Math.floor(r.left - pad));
      const top = Math.max(0, Math.floor(r.top - pad));
      const right = Math.min(innerWidth, Math.ceil(r.right + pad));
      const bottom = Math.min(innerHeight, Math.ceil(r.bottom + pad));
      const width = right - left;
      const height = bottom - top;
      if (width >= 4 && height >= 4) boxes.push({ left, top, width, height });
    };

    // 1. Sensitive inputs / textareas
    for (const el of document.querySelectorAll('input,textarea')) {
      if (!isSensitiveInput(el)) continue;
      const r = visibleEl(el, 4);
      if (r) pushRect(r, 2);
    }

    // 2. Cross-origin / payment iframes
    for (const el of document.querySelectorAll('iframe')) {
      const meta = [el.getAttribute('src'), el.getAttribute('name'), el.getAttribute('title'), el.id, el.getAttribute('aria-label')].filter(Boolean).join(' ');
      if (!PAYMENT_IFRAME.test(meta)) continue;
      const r = visibleEl(el, 10);
      if (r) pushRect(r, 2);
    }

    // 3. Visible text nodes containing Luhn-valid PANs or labeled CVVs
    if (document.body) {
      const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
      let node;
      while ((node = walker.nextNode())) {
        const parent = node.parentElement;
        if (!parent || /^(SCRIPT|STYLE|NOSCRIPT|TEMPLATE)$/.test(parent.tagName)) continue;
        const val = node.nodeValue;
        if (!val || val.length < 4) continue;
        const ranges = [];
        if (val.length >= 13) {
          PAN_RE.lastIndex = 0;
          let m;
          while ((m = PAN_RE.exec(val)) !== null) {
            if (luhn(m[0].replace(/\D/g, ''))) ranges.push([m.index, m.index + m[0].length]);
          }
        }
        CVV_TEXT_RE.lastIndex = 0;
        let cm;
        while ((cm = CVV_TEXT_RE.exec(val)) !== null) {
          const digits = cm[1];
          const start = cm.index + cm[0].lastIndexOf(digits);
          ranges.push([start, start + digits.length]);
        }
        if (!ranges.length) continue;
        if (!visibleEl(parent, 1)) continue;
        for (const [s, e] of ranges) {
          const range = document.createRange();
          range.setStart(node, s);
          range.setEnd(node, e);
          for (const rect of range.getClientRects()) {
            if (inViewport(rect, 2)) pushRect(rect, 2);
          }
        }
      }
    }

    if (!boxes.length) return { count: 0 };

    const root = document.createElement('div');
    root.id = ROOT_ID;
    root.setAttribute('data-redact-mask', '1');
    root.style.cssText =
      'position:fixed !important;inset:0 !important;pointer-events:none !important;z-index:2147483647 !important;display:block !important;visibility:visible !important;opacity:1 !important;margin:0 !important;padding:0 !important;border:0 !important;background:transparent !important;transform:none !important;clip:auto !important;clip-path:none !important;';
    for (const b of boxes) {
      const mask = document.createElement('div');
      mask.setAttribute('data-redact-box', '1');
      mask.style.cssText =
        `position:fixed !important;left:${b.left}px !important;top:${b.top}px !important;width:${b.width}px !important;height:${b.height}px !important;` +
        'background:repeating-linear-gradient(135deg,#111827 0 6px,#1f2937 6px 12px) !important;border:1.5px solid #f59e0b !important;border-radius:4px !important;' +
        'box-sizing:border-box !important;display:flex !important;align-items:center !important;justify-content:center !important;overflow:hidden !important;' +
        'color:#f8fafc !important;font:700 10px/1 monospace !important;letter-spacing:0.08em !important;opacity:1 !important;visibility:visible !important;pointer-events:none !important;';
      if (b.width >= 68 && b.height >= 16) mask.textContent = 'REDACTED';
      root.appendChild(mask);
    }
    // Wait for Chromium to report this overlay's own paint. A timer or an animation
    // callback can run before the compositor presents the frame on a busy display.
    const marker = [...root.children].find((mask) => mask.textContent) || root.firstElementChild;
    if (!marker.textContent) {
      marker.textContent = '•';
      marker.style.setProperty('font-size', '1px', 'important');
    }
    marker.setAttribute('elementtiming', 'redaction');
    let observer, timer;
    try {
      const painted = await new Promise((resolve) => {
        observer = new PerformanceObserver((list) => {
          if (list.getEntries().some((entry) => entry.element === marker && entry.renderTime > 0)) resolve(true);
        });
        observer.observe({ type: 'element' });
        timer = setTimeout(() => resolve(false), 5000);
        document.documentElement.appendChild(root);
      });
      if (!painted || !marker.isConnected || document.hidden) throw new Error('redaction paint was not confirmed');
    } catch (err) {
      root.remove();
      throw err;
    } finally {
      observer?.disconnect();
      clearTimeout(timer);
    }
    return { count: boxes.length };
  },

  /** Remove any temporary screenshot redaction overlays. */
  unredact: async function () {
    const nodes = document.querySelectorAll('[data-redact-mask],#__redact_mask_root');
    for (const n of nodes) n.remove();
    if (nodes.length) {
      await Promise.race([
        new Promise((r) => requestAnimationFrame(r)),
        new Promise((r) => setTimeout(r, 150)),
      ]);
    }
    return { removed: nodes.length };
  },

  /** Screen coordinates inside the first visible payment iframe (for cross-origin Stripe/Braintree card inputs). */
  paymentFramePoint: function () {
    const PAYMENT_IFRAME =
      /(stripe\.com|stripe\.network|braintreegateway\.com|braintree-api\.com|adyen\.com|paypal\.com|checkout\.com|cybersource\.com|spreedly\.com|recurly\.com|authorize\.net|squareup\.com|squarecdn\.com|pay\.google\.com|zuora\.com|chargify\.com|paddle\.com|worldpay\.com|vgs\.io|verygoodvault\.com|evervault\.com|skyflow\.com|tokenex\.com|bluesnap\.com|fastspring\.com|chargebee\.com|__privateStripeFrame|card[-_ ]?(num|exp|cvc|cvv|input|field|element|frame)|credit[-_ ]?card|debit[-_ ]?card|payment[-_ ]?(element|frame|form|input)|secure[-_ ]?(card|field|payment|pay))/i;
    for (const el of document.querySelectorAll('iframe')) {
      const meta = [el.getAttribute('src'), el.getAttribute('name'), el.getAttribute('title'), el.id, el.getAttribute('aria-label')].filter(Boolean).join(' ');
      if (!PAYMENT_IFRAME.test(meta)) continue;
      el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
      const r = el.getBoundingClientRect();
      if (r.width < 20 || r.height < 16) continue;
      const cs = getComputedStyle(el);
      if (cs.display === 'none' || cs.visibility === 'hidden' || Number(cs.opacity) <= 0.05) continue;
      const cx = Math.max(1, Math.min(innerWidth - 2, r.left + Math.min(r.width * 0.25, 80)));
      const cy = Math.max(1, Math.min(innerHeight - 2, r.top + Math.min(r.height / 2, 24)));
      const side = (outerWidth - innerWidth) / 2;
      const above = outerHeight - innerHeight - side;
      return { x: Math.round(screenX + side + cx), y: Math.round(screenY + above + cy) };
    }
    return { error: 'no visible payment iframe found on this page' };
  },
};

EXTRA['tab.info'] = async (cmd) => {
  const t = await chrome.tabs.get(cmd.tabId);
  return { tabId: t.id, url: t.url || t.pendingUrl || '', title: t.title || '', active: !!t.active, status: t.status };
};
EXTRA['tab.front'] = async (cmd) => {
  const t = await chrome.tabs.update(cmd.tabId, { active: true });
  try {
    await chrome.windows.update(t.windowId, { focused: true });
  } catch (e) {}
  return { tabId: t.id, active: true };
};
EXTRA['page.call'] = async (cmd) => {
  const fn = BROWSER_PAGE[cmd.fn];
  if (typeof fn !== 'function') throw new Error(`no browser page function ${cmd.fn}`);
  // executeScript sends the function's source alone: each page function above stands on its own.
  const res = await chrome.scripting.executeScript({ target: { tabId: cmd.tabId, frameIds: [0] }, world: 'ISOLATED', func: fn, args: cmd.args || [] });
  return res && res[0] ? res[0].result : undefined;
};

// The original document (and its observer) can disappear on redirect. Listen before inspecting
// it and only accept the next top-level load in this tab. No clicks, reloads or script injection
// into the site's own JavaScript world.
EXTRA['tab.waitForCheck'] = async ({ tabId, timeout }) => {
  let timer, loaded;
  try {
    await new Promise((resolve) => {
      loaded = (d) => {
        if (d.tabId === tabId && d.frameId === 0) resolve();
      };
      chrome.webNavigation.onDOMContentLoaded.addListener(loaded);
      timer = setTimeout(resolve, timeout);
      EXTRA['page.call']({ tabId, fn: 'challenge', args: [timeout] })
        .then((state) => {
          if (state !== undefined) resolve();
        })
        .catch(() => {
          // Navigation can remove the frame mid-call. Its replacement or the deadline ends the wait.
        });
    });
  } finally {
    clearTimeout(timer);
    chrome.webNavigation.onDOMContentLoaded.removeListener(loaded);
  }
};
