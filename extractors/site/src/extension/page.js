/* This listener belongs to the worker. A filled tab stays private even after it navigates. */
chrome.tabs.onRemoved.addListener((tabId) => sendUp({ t: 'tab-closed', tabId }));

self.PAGE = {
  // tab.exec runs this function alone in the extension's isolated top frame. The private key and field
  // references live only in this document. A reload (even at the same URL) cannot recover them.
  login: async function (request) {
    try {
      const bytes = (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
      const encode = (s) => new TextEncoder().encode(s);
      const fields = (origin) => {
        const page = new URL(location.href);
        if (window !== top || !isSecureContext || location.protocol !== 'https:' || location.origin !== origin
          || page.username || page.password || document.visibilityState !== 'visible' || !document.hasFocus()) return null;
        const passwords = [...document.querySelectorAll('input')].filter((el) => el.type === 'password');
        const pass = passwords[0];
        const form = pass?.form;
        if (passwords.length !== 1 || !form || pass.value || pass.autocomplete.includes('new-password')) return null;
        const action = new URL(form.action);
        if (action.protocol !== 'https:' || action.origin !== origin || action.username || action.password || form.method !== 'post'
          || (form.target && form.target !== '_self') || document.querySelector('base[target]')) return null;
        const controls = [...form.elements];
        const overrides = document.querySelectorAll('[formaction],[formtarget],[formmethod]');
        if ([...overrides].some((el) => el.form === form)) return null;
        const users = controls.filter((el) => el instanceof HTMLInputElement && ['text', 'email'].includes(el.type));
        const user = users[0];
        if (users.length !== 1 || user.autocomplete.includes('one-time-code')
          || !(user.type === 'email' || /user|email|login|identifier/i.test([user.name, user.id, user.autocomplete].join(' ')))) return null;
        for (const el of [user, pass]) {
          if (!form.contains(el) || el.matches(':disabled') || el.readOnly || el.closest('[inert]') || !el.getClientRects().length
            || getComputedStyle(el).visibility !== 'visible') return null;
          for (let parent = el; parent; parent = parent.parentElement) {
            if (Number(getComputedStyle(parent).opacity) <= 0.05) return null;
          }
        }
        return { user, pass, form, action: action.href, url: location.href };
      };
      const { id } = request;
      if (request.origin) {
        const { origin, expires } = request;
        const target = fields(origin);
        if (!target || Date.now() >= expires) return null;
        const keys = await crypto.subtle.generateKey({
          name: 'RSA-OAEP', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256',
        }, false, ['encrypt', 'decrypt']);
        const state = { id, origin, expires, target, key: keys.privateKey };
        globalThis.pendingLogin = state;
        const forget = () => {
          if (globalThis.pendingLogin === state) delete globalThis.pendingLogin;
          state.key = null;
        };
        addEventListener('pagehide', forget, { once: true });
        setTimeout(forget, Math.max(0, expires - Date.now()));
        return btoa(String.fromCharCode(...new Uint8Array(await crypto.subtle.exportKey('spki', keys.publicKey))));
      }
      const state = globalThis.pendingLogin;
      if (!state || state.id !== id) return false;
      delete globalThis.pendingLogin;
      const { origin, expires, target, key } = state;
      const unchanged = () => {
        const now = fields(origin);
        return !!state.key && Date.now() < expires && now && Object.keys(target).every((k) => target[k] === now[k]);
      };
      if (!unchanged()) return false;
      const raw = await crypto.subtle.decrypt({ name: 'RSA-OAEP', label: encode(id) }, key, bytes(request.wrapped));
      const aes = await crypto.subtle.importKey('raw', raw, 'AES-GCM', false, ['decrypt']);
      const data = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: bytes(request.iv), additionalData: encode(id) }, aes, bytes(request.ciphertext));
      const { username, password } = JSON.parse(new TextDecoder().decode(data));
      const { user, pass } = target;
      if (!unchanged() || !username || !password || (user.value && user.value !== username)) return false;
      const fill = (el, value) => {
        el.value = value;
        el.dispatchEvent(new Event('input', { bubbles: true }));
        el.dispatchEvent(new Event('change', { bubbles: true }));
      };
      if (!user.value) fill(user, username);
      // The site's username handler may have synchronously replaced the form or revealed the password.
      if (!unchanged() || user.value !== username) return false;
      fill(pass, password);
      return true;
    } catch {
      return false;
    }
  },
};
