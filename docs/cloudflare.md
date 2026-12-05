# Cloudflare (kind `cloudflare`)

Cloudflare Dashboard and Cloudflare Zero Trust (`dash.cloudflare.com`, `one.dash.cloudflare.com`) in a sandboxed
browser on this machine. You sign in by hand in the live view (with email and password or GitHub), and apps or agents
you approve inspect and configure zones and tunnels through the [`browser` interface](browser.md) (`scripts/browse.ts`).

## Adding it

On the manager's page: **Add → Other → Cloudflare**. It opens `https://dash.cloudflare.com/` in its own Chromium.

Open its **live view** and sign in to Cloudflare. Both direct sign-in (email and password) and GitHub OAuth sign-in
work inside the sandboxed browser (`github.com` is included in the extension's host permissions so the sign-in flow
completes inside the same session).

## Status and attention

- **Starting**: `connecting` while the display, Chromium and the extension start up.
- **Needs sign-in**: `attention` (`login`, with the live view) whenever the active tab is on `/login`, `/sign-up`,
  `github.com/login`, `github.com/session` (or `/sessions/...`), or a Cloudflare challenge (`challenges.cloudflare.com`
  or `/cdn-cgi/challenge-platform/...`). Challenges and sign-in are always cleared by hand in the live view.
- **Signed in**: `online` once the active tab is on `dash.cloudflare.com` or `one.dash.cloudflare.com` outside the
  sign-in and challenge paths.

## What it may reach

The extension's `host_permissions` cover `https://dash.cloudflare.com/*`, `https://one.dash.cloudflare.com/*`,
`https://*.cloudflare.com/*`, and `https://github.com/*`. URLs outside those origins are refused by the `browser`
interface with 403.

## Sleeping

It sleeps after 30 minutes with no call, no live view open and no app browser tab open, and wakes twice a day to keep
the session warm ([supervisor.md](supervisor.md) "Sleeping"). Turn on **Stay awake** to keep it running.

## Code and tests

`extractors/cloudflare`: `src/main.ts` runs `BrowserHost` + `BrowserOps` from `extractors/statements-common`, and
`src/status.ts` classifies the active tab's URL into `app`, `signin`, `challenge`, `none` or `other`.

`extractors/cloudflare/test/browser.test.ts` unit-tests `status.ts` across Cloudflare and GitHub sign-in/challenge/dashboard
URLs, and runs the extractor end to end in a real Chromium against a local stand-in server: login attention, transition
to online after sign-in, `browser.open`/`read`/`click`/`shot`/`close`, refusal of off-site URLs, and guarded-button
protection below `manage`.
