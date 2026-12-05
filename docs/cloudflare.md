# Cloudflare (kind `cloudflare`)

Cloudflare Dashboard and Cloudflare Zero Trust (`dash.cloudflare.com`, `one.dash.cloudflare.com`) in a sandboxed
browser on this machine. You sign in by hand in the live view (with email and password or GitHub), and apps or agents
you approve inspect and configure zones and tunnels through the [`browser` interface](browser.md) (`scripts/browse.ts`).

## Adding it

On the manager's page: **Add → Other → Cloudflare**. It opens `https://dash.cloudflare.com/` in its own Chromium.

Sign in either:

- **With a GitHub account already here** ([github-web.md](github-web.md), [signin-relay.md](signin-relay.md)): pick it
  under **Sign in with** in the add form (or `cli.ts add cloudflare --sign-in-with <github-web id>` /
  `cli.ts sign-in <cloudflare id> --with <github-web id>`), or click **Continue with GitHub** in the live view and pick
  it in the chooser. GitHub's cookies and password stay inside `github-web`'s browser; only the one-time redirect code
  moves back to Cloudflare.
- **Directly in the live view**: sign in with email and password, or choose "Sign in to GitHub in this browser instead"
  from the chooser.

## Status and attention

- **Starting**: `connecting` while the display, Chromium and the extension start up.
- **Needs sign-in**: `attention` (`login`, with the live view) whenever the active tab is on `/login`, `/sign-up`,
  `github.com/login`, `github.com/session` (or `/sessions/...`), or a Cloudflare challenge (`challenges.cloudflare.com`
  or `/cdn-cgi/challenge-platform/...`). Challenges are always cleared by hand in the live view.
- **Signed in**: `online` once the active tab is on `dash.cloudflare.com` or `one.dash.cloudflare.com` outside the
  sign-in and challenge paths.

## What it may reach

The extension's `host_permissions` cover `https://dash.cloudflare.com/*`, `https://one.dash.cloudflare.com/*`, and
`https://*.cloudflare.com/*` (strictly Cloudflare; `github.com` is not in `host_permissions` because GitHub OAuth
sign-in is relayed through `github-web` via `declarativeNetRequest`). URLs outside those origins are refused by the
`browser` interface with 403.

## Sleeping

It sleeps after 30 minutes with no call, no live view open, no active sign-in relay, and no app browser tab open, and
wakes twice a day to keep the session warm ([supervisor.md](supervisor.md) "Sleeping"). Turn on **Stay awake** to keep
it running.

## Code and tests

`extractors/cloudflare`: `src/main.ts` runs `BrowserHost`, `BrowserOps` (from `extractors/statements-common`), and
`SignInAsker` (from `packages/browser`), and `src/status.ts` classifies the active tab's URL into `app`, `signin`,
`challenge`, `none` or `other`.

`extractors/cloudflare/test/browser.test.ts` unit-tests `status.ts` across Cloudflare and GitHub sign-in/challenge/dashboard
URLs, and runs the extractor end to end in a real Chromium against a local stand-in server: login attention, transition
to online after sign-in, `browser.open`/`read`/`click`/`shot`/`close`, refusal of off-site URLs, and guarded-button
protection below `manage`. End-to-end GitHub sign-in relay (`cloudflare` + `github-web`) is tested in
`extractors/github-web/test/signin.test.ts`.
