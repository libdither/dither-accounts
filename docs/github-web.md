# GitHub (browser) (kind `github-web`)

GitHub (`github.com`) in a sandboxed browser on this machine. You sign in once in its live view so other accounts here
(such as [Cloudflare](cloudflare.md) or [Any website](site.md)) can sign in with GitHub through the
[sign-in relay](signin-relay.md) without ever exposing your GitHub password or session to those sites' browsers, and
apps or agents you approve can interact with GitHub through the [`browser` interface](browser.md) (`scripts/browse.ts`).

For GitHub notifications over the REST API (no browser), see [`github`](github.md).

## Adding it

On the manager's page: **Add → Other → GitHub → Browser**. It opens `https://github.com/` in its own Chromium.

Open its **live view** and sign in to GitHub (password, 2FA, passkey or device verification as GitHub asks). Once
signed in, the extractor reads your handle from GitHub's `meta[name="user-login"]` tag, reports `self.handle`, and the
account goes `online`.

## Answering GitHub sign-ins

`github-web` declares `signsIn: ['github']`. When another account's browser clicks **Continue with GitHub** (or you
add/start it with `--sign-in-with <github-web account>`):

- The asking browser blocks `/login/oauth/authorize` and shows the chooser (or proceeds straight away when linked).
- `github-web` opens the authorize link in a temporary tab of its own, with a session block rule on the asking site's
  `redirect_uri`.
- For a linked account where the site asks only for GitHub identity (`read:user`, `user:email`, `openid`, `email`,
  `profile`, or empty scope), `github-web` waits for GitHub's Authorize button (`#js-oauth-authorize-btn` /
  `button[name="authorize"][value="1"]`) to become enabled and clicks it with real input on its display.
- If GitHub asks for a password, 2FA, device verification, sudo confirmation, or extra scopes (like `repo`), the
  account raises a `verify` attention so you can answer in its live view.
- When GitHub redirects to `redirect_uri?code=…`, the tab is stopped before loading the redirect, closed, and only the
  redirect address with the one-time code goes back to the asking browser.

## Status and attention

- **Starting**: `connecting` while the display, Chromium and the extension start up, or while checking the page's
  `user-login` meta tag.
- **Needs sign-in**: `attention` (`login`, with the live view) whenever the active tab is on `/login`, `/session`,
  `/sessions/...`, `/signup`, `/password_reset`, `/verified-device`, another host, or a signed-out `github.com` page
  with an empty `user-login` meta tag.
- **Sign-in relay prompt**: `attention` (`verify`, with the live view) when a relayed sign-in needs you to confirm or
  re-authenticate on GitHub.
- **Signed in**: `online` once the active tab is on `github.com` with a non-empty `user-login` meta tag.

## What it may reach

The extension's `host_permissions` cover `https://github.com/*` only. URLs outside `github.com` are refused by the
`browser` interface with 403.

## Sleeping

It sleeps after 30 minutes with no call, no live view open, no active sign-in relay, and no app browser tab open, and
wakes twice a day to keep the session warm ([supervisor.md](supervisor.md) "Sleeping"). Incoming `signin.authorize`
relays wake it automatically. Turn on **Stay awake** to keep it running.

## Code and tests

`extractors/github-web`: `src/main.ts` runs `BrowserHost`, `BrowserOps` (from `extractors/statements-common`), and
`SignInAnswerer` (from `packages/browser`), and `src/status.ts` classifies the active tab's URL and signed-in state.

`extractors/github-web/test/signin.test.ts` unit-tests `status.ts` and manifest/extension permissions, and runs a real
manager with a `github-web` account and a `cloudflare` account in separate Chromiums against local stand-in servers:
signed-out attention → signed-in online → linked `cloudflare` `signin.start` clicking "Continue with GitHub" with real
input → `github-web` clicking Authorize with real input → `cloudflare` receiving the redirect code without ever
contacting GitHub.
