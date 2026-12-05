/* GitHub (browser) page helpers: read the signed-in GitHub handle from GitHub's own user-login meta tag. */
self.PAGE = {
  userLogin: () => {
    const m = document.querySelector('meta[name="user-login"]');
    const v = m ? String(m.getAttribute('content') || '').trim() : '';
    return v || null;
  },
};
