import type { Manifest } from '@dither-accounts/manager/kinds';

/**
 * GitHub in a sandboxed browser (packages/browser, extension only; docs/github-web.md): you sign in once in the live
 * view so other accounts (like Cloudflare or any website) can sign in with GitHub through the sign-in relay
 * (docs/signin-relay.md), and apps or agents you approve can use GitHub through the `browser` interface.
 */
export default {
  kind: 'github-web',
  name: 'GitHub (browser)',
  interfaces: ['browser'],
  // Other accounts' "Continue with GitHub", answered in this browser (docs/signin-relay.md).
  signsIn: ['github'],
  entry: 'src/main.ts',
  screen: true,
  add: {
    blurb:
      'Runs GitHub in a sandboxed browser on this machine so other accounts (like Cloudflare or any website) can sign in with GitHub through the sign-in relay, and exposes the browser interface for web actions.',
    next: 'Open its live view and sign in to GitHub. Once signed in, the account is online and can answer "Continue with GitHub" sign-ins for other accounts.',
  },
  // Used on demand: asleep in between (docs/supervisor.md "Sleeping"), woken twice a day so the session stays warm.
  sleep: { idleMinutes: 30, keepAliveHours: 12 },
} satisfies Manifest;
